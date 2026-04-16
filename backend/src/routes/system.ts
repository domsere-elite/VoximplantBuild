import { Router, Response } from 'express';
import { prisma } from '../lib/prisma';
import { authenticate, requireRole, AuthRequest } from '../middleware/auth';

export const systemRouter = Router();
systemRouter.use(authenticate);

// DNC management
systemRouter.get('/dnc', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const page = parseInt(req.query.page as string) || 1;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);

  const [entries, total] = await Promise.all([
    prisma.dNCEntry.findMany({
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.dNCEntry.count(),
  ]);

  res.json({ entries, total, page, limit });
});

systemRouter.post('/dnc', requireRole('supervisor', 'admin'), async (req: AuthRequest, res: Response) => {
  const { phone, reason } = req.body;
  if (!phone) {
    res.status(400).json({ error: 'Phone number is required' });
    return;
  }

  const entry = await prisma.dNCEntry.upsert({
    where: { phone },
    update: { reason, addedById: req.user!.id },
    create: { phone, reason, addedById: req.user!.id },
  });

  res.status(201).json({ entry });
});

systemRouter.delete('/dnc/:phone', requireRole('admin'), async (req: AuthRequest, res: Response) => {
  await prisma.dNCEntry.delete({ where: { phone: req.params.phone } });
  res.json({ success: true });
});

// Disposition codes
systemRouter.get('/dispositions', async (_req: AuthRequest, res: Response) => {
  const codes = await prisma.dispositionCode.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: 'asc' },
  });
  res.json({ codes });
});

systemRouter.post('/dispositions', requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const { code, label, category, requiresCallback } = req.body;
  const disposition = await prisma.dispositionCode.create({
    data: { code, label, category, requiresCallback: requiresCallback || false },
  });
  res.status(201).json({ disposition });
});

// Phone number management
systemRouter.get('/phone-numbers', requireRole('supervisor', 'admin'), async (_req: AuthRequest, res: Response) => {
  const numbers = await prisma.phoneNumber.findMany({
    orderBy: { createdAt: 'desc' },
  });
  res.json({ numbers });
});

// System settings
systemRouter.get('/settings', requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  const settings = await prisma.systemSetting.findMany();
  const settingsMap = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  res.json({ settings: settingsMap });
});

systemRouter.put('/settings', requireRole('admin'), async (req: AuthRequest, res: Response) => {
  const updates = req.body;

  for (const [key, value] of Object.entries(updates)) {
    await prisma.systemSetting.upsert({
      where: { key },
      update: { value: String(value) },
      create: { key, value: String(value) },
    });
  }

  res.json({ success: true });
});
