import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma, { runWithoutBakery } from '../prisma';
import { authenticateToken, requirePlatformOwner, AuthenticatedRequest } from '../middleware/auth';

const router = Router();
const DEFAULT_BAKERY_ID = 'default-bakery';
const PLATFORM_EMAIL = 'admin@bakery.com';

const publicBakery = {
  id: true, name: true, code: true, ownerId: true, suspendedAt: true, createdAt: true,
  owner: { select: { id: true, name: true, email: true, role: true, status: true, suspendedAt: true } },
  users: { select: { id: true, name: true, email: true, role: true, status: true, suspendedAt: true }, orderBy: { createdAt: 'asc' as const } },
  _count: { select: { users: true, products: true, orders: true } },
};

router.get('/', authenticateToken, requirePlatformOwner, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const bakeries = await runWithoutBakery(() => prisma.bakery.findMany({
      select: publicBakery,
      orderBy: { createdAt: 'asc' },
    }));
    return res.json({ bakeries });
  } catch (error) {
    console.error('Error listing bakery workspaces:', error);
    return res.status(500).json({ error: 'Unable to list bakery workspaces' });
  }
});

router.post('/', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { name, ownerName, email, password } = req.body;
  if (![name, ownerName, email, password].every(value => typeof value === 'string' && value.trim())) {
    return res.status(400).json({ error: 'Bakery name, owner name, email and temporary password are required' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Temporary password must contain at least 8 characters' });

  const normalizedEmail = email.trim().toLowerCase();
  if (normalizedEmail === PLATFORM_EMAIL) return res.status(409).json({ error: 'The platform owner email is reserved' });
  try {
    const result = await runWithoutBakery(async () => {
      const duplicate = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (duplicate) return null;
      return prisma.$transaction(async tx => {
        const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bakery';
        let code = slug;
        let suffix = 2;
        while (await tx.bakery.findUnique({ where: { code } })) code = `${slug}-${suffix++}`;
        const bakery = await tx.bakery.create({ data: { name: name.trim(), code } });
        const owner = await tx.user.create({
          data: {
            bakeryId: bakery.id,
            name: ownerName.trim(),
            email: normalizedEmail,
            password: await bcrypt.hash(password, 10),
            role: 'ADMIN',
            status: 'APPROVED',
          },
        });
        return tx.bakery.update({
          where: { id: bakery.id },
          data: { ownerId: owner.id },
          select: publicBakery,
        });
      });
    });
    if (!result) return res.status(409).json({ error: 'That email is already assigned to another account' });
    return res.status(201).json({ message: 'Bakery workspace and administrator created', bakery: result, admin: result.owner });
  } catch (error) {
    console.error('Error provisioning bakery:', error);
    return res.status(500).json({ error: 'Unable to provision bakery workspace' });
  }
});

// Reassigning an owner is reversible: the previous owner is suspended, while all
// workspace data remains intact. The default workspace is permanently pinned.
router.post('/:id/owner', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { ownerName, email, password } = req.body;
  if (id === DEFAULT_BAKERY_ID) return res.status(403).json({ error: 'The default bakery owner cannot be replaced' });
  if (![ownerName, email, password].every(value => typeof value === 'string' && value.trim()) || password.length < 8) {
    return res.status(400).json({ error: 'Owner name, email and password (at least 8 characters) are required' });
  }
  try {
    const bakery = await runWithoutBakery(async () => prisma.$transaction(async tx => {
      const current = await tx.bakery.findUnique({ where: { id }, include: { owner: true } });
      if (!current) return null;
      const normalizedEmail = email.trim().toLowerCase();
      if (normalizedEmail === PLATFORM_EMAIL) throw new Error('reserved-email');
      const duplicate = await tx.user.findUnique({ where: { email: normalizedEmail } });
      if (duplicate) throw new Error('duplicate-email');
      if (current.owner) await tx.user.update({ where: { id: current.owner.id }, data: { suspendedAt: new Date(), status: 'REJECTED' } });
      const owner = await tx.user.create({
        data: {
          bakeryId: id, name: ownerName.trim(), email: normalizedEmail,
          password: await bcrypt.hash(password, 10), role: 'ADMIN', status: 'APPROVED',
        },
      });
      return tx.bakery.update({ where: { id }, data: { ownerId: owner.id }, select: publicBakery });
    }));
    if (!bakery) return res.status(404).json({ error: 'Bakery workspace not found' });
    return res.json({ message: 'Workspace owner replaced; previous owner was suspended', bakery });
  } catch (error: any) {
    if (error.message === 'duplicate-email') return res.status(409).json({ error: 'That email is already assigned' });
    if (error.message === 'reserved-email') return res.status(409).json({ error: 'The platform owner email is reserved' });
    console.error('Error replacing owner:', error);
    return res.status(500).json({ error: 'Unable to replace workspace owner' });
  }
});

router.put('/:id/status', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { suspended } = req.body;
  if (id === DEFAULT_BAKERY_ID) return res.status(403).json({ error: 'The default bakery cannot be suspended' });
  if (typeof suspended !== 'boolean') return res.status(400).json({ error: 'suspended must be boolean' });
  try {
    const bakery = await runWithoutBakery(async () => prisma.$transaction(async tx => {
      const current = await tx.bakery.findUnique({ where: { id } });
      if (!current) return null;
      return tx.bakery.update({
        where: { id },
        data: { suspendedAt: suspended ? new Date() : null },
        select: publicBakery,
      });
    }));
    if (!bakery) return res.status(404).json({ error: 'Bakery workspace not found' });
    return res.json({ message: suspended ? 'Workspace suspended (data retained)' : 'Workspace reactivated', bakery });
  } catch (error) {
    console.error('Error changing bakery status:', error);
    return res.status(500).json({ error: 'Unable to update workspace status' });
  }
});

router.put('/:id/owner/status', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { suspended } = req.body;
  if (typeof suspended !== 'boolean') return res.status(400).json({ error: 'suspended must be boolean' });
  try {
    const result = await runWithoutBakery(async () => prisma.$transaction(async tx => {
      const bakery = await tx.bakery.findUnique({ where: { id }, include: { owner: true } });
      if (!bakery?.owner) return null;
      if (bakery.owner.email.toLowerCase() === PLATFORM_EMAIL || id === DEFAULT_BAKERY_ID) {
        throw new Error('protected-owner');
      }
      await tx.user.update({
        where: { id: bakery.owner.id },
        data: { suspendedAt: suspended ? new Date() : null, status: suspended ? 'REJECTED' : 'APPROVED' },
      });
      return tx.bakery.findUnique({ where: { id }, select: publicBakery });
    }));
    if (!result) return res.status(404).json({ error: 'Workspace owner not found' });
    return res.json({ message: suspended ? 'Owner suspended (data retained)' : 'Owner reactivated', bakery: result });
  } catch (error: any) {
    if (error.message === 'protected-owner') return res.status(403).json({ error: 'The platform/default owner cannot be suspended' });
    console.error('Error changing owner status:', error);
    return res.status(500).json({ error: 'Unable to update owner status' });
  }
});

router.put('/:id/accounts/:userId/status', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { id, userId } = req.params;
  const { suspended } = req.body;
  if (typeof suspended !== 'boolean') return res.status(400).json({ error: 'suspended must be boolean' });
  try {
    const result = await runWithoutBakery(async () => {
      const account = await prisma.user.findUnique({ where: { id: userId } });
      if (!account || account.bakeryId !== id) return null;
      if (account.role !== 'ADMIN') throw new Error('not-owner');
      if (account.email.toLowerCase() === PLATFORM_EMAIL || id === DEFAULT_BAKERY_ID) throw new Error('protected-owner');
      await prisma.user.update({
        where: { id: userId },
        data: { suspendedAt: suspended ? new Date() : null, status: suspended ? 'REJECTED' : 'APPROVED' },
      });
      return prisma.bakery.findUnique({ where: { id }, select: publicBakery });
    });
    if (!result) return res.status(404).json({ error: 'Administrator account not found in this workspace' });
    return res.json({ message: suspended ? 'Owner account suspended (data retained)' : 'Owner account reactivated', bakery: result });
  } catch (error: any) {
    if (error.message === 'not-owner') return res.status(400).json({ error: 'Only owner/admin accounts can be managed here' });
    if (error.message === 'protected-owner') return res.status(403).json({ error: 'The platform/default owner cannot be suspended' });
    console.error('Error changing owner account:', error);
    return res.status(500).json({ error: 'Unable to update owner account status' });
  }
});

router.delete('/:id', authenticateToken, requirePlatformOwner, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { confirmPermanent, confirmationText } = req.body;
  if (id === DEFAULT_BAKERY_ID) return res.status(403).json({ error: 'The default bakery cannot be deleted' });
  if (confirmPermanent !== true || confirmationText !== 'DELETE') {
    return res.status(400).json({ error: 'Permanent deletion requires confirmPermanent=true and confirmationText="DELETE"' });
  }
  try {
    const bakery = await runWithoutBakery(() => prisma.bakery.findUnique({ where: { id } }));
    if (!bakery) return res.status(404).json({ error: 'Bakery workspace not found' });
    await runWithoutBakery(() => prisma.bakery.delete({ where: { id } }));
    return res.json({ message: 'Workspace and all of its data permanently deleted' });
  } catch (error) {
    console.error('Error permanently deleting bakery:', error);
    return res.status(500).json({ error: 'Unable to permanently delete workspace' });
  }
});

export default router;
