import { prisma } from '../lib/prisma';
import { config } from '../config';
import { logger } from '../lib/logger';
import { voximplantClient } from './voximplant-client';
import { complianceService } from './compliance';
import { io } from '../index';

/**
 * PredictiveWorker manages outbound call pacing for predictive and progressive campaigns.
 *
 * Key improvement over EliteDial: compliance checks (DNC + TCPA + Reg F) are all
 * enforced before every dial attempt, and the worker uses Voximplant's scenario
 * system rather than managing call state directly.
 */
class PredictiveWorker {
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private lastError: string | null = null;

  start(): void {
    if (this.running) return;
    this.running = true;
    logger.info(`Predictive worker starting (poll interval: ${config.dialer.pollIntervalMs}ms)`);

    this.intervalId = setInterval(() => {
      this.runCycle().catch((err) => {
        this.lastError = err.message;
        logger.error('Predictive worker cycle error:', err);
      });
    }, config.dialer.pollIntervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    logger.info('Predictive worker stopped');
  }

  async runCycle(): Promise<void> {
    const activeCampaigns = await prisma.campaign.findMany({
      where: {
        status: 'active',
        dialMode: { in: ['progressive', 'predictive', 'ai'] },
      },
    });

    if (activeCampaigns.length === 0) return;

    for (const campaign of activeCampaigns) {
      try {
        await this.processCampaign(campaign);
      } catch (err) {
        logger.error(`Error processing campaign ${campaign.id}:`, err);
      }
    }
  }

  private async processCampaign(campaign: any): Promise<void> {
    const capacity = await this.computeDispatchCapacity(campaign);
    if (capacity <= 0) return;

    // Reserve contacts up to capacity
    const contacts = await prisma.campaignContact.findMany({
      where: {
        campaignId: campaign.id,
        status: 'pending',
        nextAttemptAfter: { lte: new Date() },
      },
      take: capacity,
      orderBy: [{ priority: 'desc' }, { nextAttemptAfter: 'asc' }],
    });

    let dialed = 0;
    for (const contact of contacts) {
      // Run compliance checks before every dial
      const compliance = await complianceService.runAllChecks(
        contact.phone,
        contact.id,
        contact.timezone || campaign.timezone
      );

      if (!compliance.allowed) {
        const reason = compliance.failures[0]?.reason || 'compliance_blocked';
        await prisma.campaignAttempt.create({
          data: {
            campaignId: campaign.id,
            contactId: contact.id,
            outcome: reason.includes('DNC') ? 'dnc_blocked'
              : reason.includes('TCPA') ? 'tcpa_blocked'
              : 'regf_blocked',
          },
        });

        // Skip but don't burn the contact — they may be dialable later (TCPA window)
        if (reason.includes('TCPA')) {
          // Retry after 1 hour (window may open)
          await prisma.campaignContact.update({
            where: { id: contact.id },
            data: { nextAttemptAfter: new Date(Date.now() + 3600 * 1000) },
          });
        } else {
          await prisma.campaignContact.update({
            where: { id: contact.id },
            data: { status: 'skipped' },
          });
        }
        continue;
      }

      // Mark as dialing
      await prisma.campaignContact.update({
        where: { id: contact.id },
        data: {
          status: 'dialing',
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
        },
      });

      // Create call record
      const call = await prisma.call.create({
        data: {
          direction: 'outbound',
          status: 'initiated',
          callMode: campaign.dialMode === 'ai' ? 'ai' : 'agent',
          fromNumber: campaign.fixedCallerId || config.voximplant.defaultCallerId,
          toNumber: contact.phone,
          campaignId: campaign.id,
          contactId: contact.id,
        },
      });

      // Track Reg F
      await complianceService.recordRegFAttempt(contact.id, call.id);

      // Start the VoxEngine scenario
      const scenarioName = campaign.dialMode === 'ai' ? 'outbound_ai' : 'outbound_agent';
      try {
        await voximplantClient.startScenario({
          ruleId: scenarioName,
          scriptCustomData: JSON.stringify({
            callId: call.id,
            phone: contact.phone,
            mode: campaign.dialMode,
            campaignId: campaign.id,
            contactId: contact.id,
            aiPrompt: campaign.aiAgentPrompt,
            aiVoice: campaign.aiVoice,
            amdEnabled: config.amd.enabled,
            contactName: [contact.firstName, contact.lastName].filter(Boolean).join(' '),
            debtAmount: contact.debtAmount,
            accountNumber: contact.accountNumber,
          }),
        });

        dialed++;
      } catch (err) {
        logger.error(`Failed to start scenario for contact ${contact.id}:`, err);

        await prisma.call.update({
          where: { id: call.id },
          data: { status: 'failed' },
        });

        // Retry logic
        if (contact.attempts < campaign.maxAttemptsPerLead) {
          await prisma.campaignContact.update({
            where: { id: contact.id },
            data: {
              status: 'pending',
              nextAttemptAfter: new Date(Date.now() + campaign.retryDelaySeconds * 1000),
            },
          });
        } else {
          await prisma.campaignContact.update({
            where: { id: contact.id },
            data: { status: 'failed' },
          });
        }
      }
    }

    if (dialed > 0) {
      io.to('supervisors').emit('dialer:cycle', {
        campaignId: campaign.id,
        dialed,
        capacity,
      });
    }
  }

  private async computeDispatchCapacity(campaign: any): Promise<number> {
    const availableAgents = campaign.dialMode === 'ai'
      ? campaign.maxConcurrentCalls // AI doesn't need agents
      : await prisma.user.count({
          where: {
            role: { in: ['agent', 'supervisor', 'admin'] },
            status: 'available',
            isActive: true,
          },
        });

    const activeCalls = await prisma.call.count({
      where: {
        campaignId: campaign.id,
        status: { in: ['initiated', 'ringing', 'in_progress'] },
      },
    });

    const maxConcurrent = campaign.maxConcurrentCalls;
    const slotsAvailable = maxConcurrent - activeCalls;

    if (campaign.dialMode === 'predictive') {
      // Predictive: dial at a ratio to available agents
      const targetCalls = Math.ceil(availableAgents * campaign.dialRatio);
      return Math.min(targetCalls - activeCalls, slotsAvailable);
    }

    // Progressive/AI: one-to-one with available capacity
    return Math.max(0, Math.min(availableAgents - activeCalls, slotsAvailable));
  }

  getStatus() {
    return {
      running: this.running,
      lastError: this.lastError,
      pollIntervalMs: config.dialer.pollIntervalMs,
    };
  }
}

export const predictiveWorker = new PredictiveWorker();
