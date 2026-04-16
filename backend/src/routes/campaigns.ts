import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, requireRole, AuthRequest } from '../middleware/auth';
import { normalizePhone } from '../utils/phone';

export const campaignRouter = Router();
campaignRouter.use(authenticate);

const createCampaignSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  dialMode: z.enum(['manual', 'preview', 'progressive', 'predictive', 'ai']),
  timezone: z.string().default('America/Chicago'),
  maxConcurrentCalls: z.number().int().min(1).max(100).default(10),
  dialRatio: z.number().min(1).max(5).default(1.2),
  maxAttemptsPerLead: z.number().int().min(1).max(20).default(3),
  retryDelaySeconds: z.number().int().min(60).default(3600),
  aiAgentPrompt: z.string().optional(),
  aiVoice: z.string().optional(),
  callerIdStrategy: z.enum(['fixed', 'rotation', 'proximity']).default('fixed'),
  fixedCallerId: z.string().optional(),
});

// List campaigns
campaignRouter.get('/', requireRole('supervisor', 'admin'), async (_req: AuthRequest, res: Response) => {
  const campaigns = await prisma.campaign.findMany({
    include: {
      _count: {
        select: {
          contacts: true,
          attempts: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ campaigns });
});

// Create campaign
campaignRouter.post('/', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  try {
    const data = createCampaignSchema.parse(req.body);

    const campaign = await prisma.campaign.create({
      data: {
        ...data,
        createdById: req.user!.id,
      },
    });

    res.status(201).json({ campaign });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation error', details: err.errors });
      return;
    }
    throw err;
  }
});

// Get campaign by ID
campaignRouter.get('/:id', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const campaign = await prisma.campaign.findUnique({
    where: { id: req.params.id },
    include: {
      lists: true,
      _count: {
        select: { contacts: true, attempts: true },
      },
    },
  });

  if (!campaign) {
    res.status(404).json({ error: 'Campaign not found' });
    return;
  }
  res.json({ campaign });
});

// Update campaign
campaignRouter.patch('/:id', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const campaign = await prisma.campaign.update({
    where: { id: req.params.id },
    data: req.body,
  });
  res.json({ campaign });
});

// Start campaign
campaignRouter.post('/:id/start', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const campaign = await prisma.campaign.findUnique({ where: { id: req.params.id } });
  if (!campaign) {
    res.status(404).json({ error: 'Campaign not found' });
    return;
  }

  // Check that campaign has contacts
  const contactCount = await prisma.campaignContact.count({
    where: { campaignId: campaign.id, status: 'pending' },
  });
  if (contactCount === 0) {
    res.status(400).json({ error: 'Campaign has no pending contacts' });
    return;
  }

  const updated = await prisma.campaign.update({
    where: { id: campaign.id },
    data: { status: 'active', startedAt: new Date() },
  });

  res.json({ campaign: updated });
});

// Pause campaign
campaignRouter.post('/:id/pause', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const updated = await prisma.campaign.update({
    where: { id: req.params.id },
    data: { status: 'paused' },
  });
  res.json({ campaign: updated });
});

// Stop campaign
campaignRouter.post('/:id/stop', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const updated = await prisma.campaign.update({
    where: { id: req.params.id },
    data: { status: 'completed', completedAt: new Date() },
  });
  res.json({ campaign: updated });
});

// Import contacts into campaign
campaignRouter.post('/:id/import', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const { listName, contacts } = req.body;

  if (!Array.isArray(contacts) || contacts.length === 0) {
    res.status(400).json({ error: 'contacts must be a non-empty array' });
    return;
  }

  const campaign = await prisma.campaign.findUnique({ where: { id: req.params.id } });
  if (!campaign) {
    res.status(404).json({ error: 'Campaign not found' });
    return;
  }

  // Create the contact list
  const list = await prisma.campaignList.create({
    data: {
      name: listName || `Import ${new Date().toISOString()}`,
      campaignId: campaign.id,
    },
  });

  // Load DNC list for deduplication
  const dncNumbers = new Set(
    (await prisma.dNCEntry.findMany({ select: { phone: true } })).map((d) => d.phone)
  );

  let imported = 0;
  let skippedDnc = 0;
  let skippedDuplicate = 0;

  for (const contact of contacts) {
    const phone = normalizePhone(contact.phone);
    if (!phone) continue;

    if (dncNumbers.has(phone)) {
      skippedDnc++;
      continue;
    }

    // Check duplicate within campaign
    const exists = await prisma.campaignContact.findFirst({
      where: { campaignId: campaign.id, phone },
    });
    if (exists) {
      skippedDuplicate++;
      continue;
    }

    await prisma.campaignContact.create({
      data: {
        campaignId: campaign.id,
        listId: list.id,
        phone,
        firstName: contact.firstName || null,
        lastName: contact.lastName || null,
        accountNumber: contact.accountNumber || null,
        debtAmount: contact.debtAmount ? parseFloat(contact.debtAmount) : null,
        timezone: contact.timezone || null,
        metadata: contact.metadata || {},
      },
    });
    imported++;
  }

  await prisma.campaignList.update({
    where: { id: list.id },
    data: { totalContacts: imported },
  });

  res.status(201).json({
    list: { id: list.id, name: list.name },
    imported,
    skippedDnc,
    skippedDuplicate,
    total: contacts.length,
  });
});

// Get campaign contacts (paginated)
campaignRouter.get('/:id/contacts', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  const status = req.query.status as string | undefined;

  const where: any = { campaignId: req.params.id };
  if (status) where.status = status;

  const [contacts, total] = await Promise.all([
    prisma.campaignContact.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.campaignContact.count({ where }),
  ]);

  res.json({ contacts, total, page, limit });
});

// Get next contact for dialing (agent-facing)
campaignRouter.get('/active/next-contact', async (req: AuthRequest, res: Response) => {
  const agentId = req.user!.id;

  // Find active campaigns
  const activeCampaigns = await prisma.campaign.findMany({
    where: { status: 'active' },
  });

  if (activeCampaigns.length === 0) {
    res.json({ contact: null, message: 'No active campaigns' });
    return;
  }

  // Reserve next available contact
  for (const campaign of activeCampaigns) {
    const contact = await prisma.campaignContact.findFirst({
      where: {
        campaignId: campaign.id,
        status: 'pending',
        nextAttemptAfter: { lte: new Date() },
      },
      orderBy: { priority: 'desc' },
    });

    if (contact) {
      const reserved = await prisma.campaignContact.update({
        where: { id: contact.id },
        data: { status: 'reserved', reservedById: agentId, reservedAt: new Date() },
      });
      res.json({ contact: reserved, campaign });
      return;
    }
  }

  res.json({ contact: null, message: 'No contacts available' });
});

// Dialer status
campaignRouter.get('/dialer/status', requireRole('supervisor', 'admin'), async (_req: AuthRequest, res: Response) => {
  const activeCampaigns = await prisma.campaign.findMany({
    where: { status: 'active' },
    include: {
      _count: {
        select: { contacts: true, attempts: true },
      },
    },
  });

  const availableAgents = await prisma.user.count({
    where: {
      role: { in: ['agent', 'supervisor', 'admin'] },
      status: 'available',
      isActive: true,
    },
  });

  const activeCalls = await prisma.call.count({
    where: { status: { in: ['initiated', 'ringing', 'in_progress'] } },
  });

  res.json({
    activeCampaigns,
    availableAgents,
    activeCalls,
  });
});
