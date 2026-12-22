import { Router, Response } from 'express';
import prisma, { weeklyMenuWhere, runInBakery, runWithoutBakery, tenantStorage } from '../prisma';
import { authenticateToken, requireApproved, requireAdmin, AuthenticatedRequest } from '../middleware/auth';
import { findOrCreateBatchForSlot } from './orders';
import { dateForSubscriptionSlot, getMondayOfDate, localIsoDate } from '../schedule';

const router = Router();

const generationPromises = new Map<string, Promise<number>>();
export const ensureSubscriptionOrdersGenerated = () => {
  const bakeryId = tenantStorage.getStore()?.bakeryId;
  if (!bakeryId) return runSubscriptionOrderGeneration();
  if (!generationPromises.has(bakeryId)) {
    const promise = runSubscriptionOrderGeneration(bakeryId)
      .catch(error => {
        console.error('Subscription regeneration failed:', error);
        return 0;
      })
      .finally(() => { generationPromises.delete(bakeryId); });
    generationPromises.set(bakeryId, promise);
  }
  return generationPromises.get(bakeryId)!;
};

const includeSubscriptionRelations = {
  user: { select: { id: true, name: true, email: true, phone: true } },
  productVariant: { include: { product: true } },
};

async function validateSubscriptionItems(userId: string, items: Array<{ productVariantId: string; quantity: number }>) {
  if (items.length === 0) throw new Error('At least one valid product variant and quantity are required.');
  const variants = await prisma.productVariant.findMany({
    where: {
      id: { in: items.map(item => item.productVariantId) },
      product: { bakeryId: (await prisma.user.findUnique({ where: { id: userId }, select: { bakeryId: true } }))?.bakeryId },
    },
    include: { product: true },
  });
  if (variants.length !== items.length) throw new Error('One or more subscribed items no longer exist.');
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { status: true, bakeryId: true } });
  if (!user) throw new Error('The selected customer does not exist.');
  if (user.status !== 'APPROVED') throw new Error('Only approved customers can have subscriptions.');
}

router.get('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    await ensureSubscriptionOrdersGenerated();
    const standingOrders = await prisma.standingOrder.findMany({
      where: req.user.role === 'ADMIN' ? undefined : { userId: req.user.id },
      include: includeSubscriptionRelations,
      orderBy: { createdAt: 'desc' },
    });
    const standingOrdersWithSchedule = await Promise.all(standingOrders.map(async subscription => {
      const nextPickup = await dateForSubscriptionSlot(subscription.pickupSlot);
      let generationStatus = subscription.active ? 'READY' : 'PAUSED';
      if (subscription.active && !nextPickup) generationStatus = 'SCHEDULE_DISABLED';
      if (subscription.active && nextPickup) {
        const weekStart = getMondayOfDate(nextPickup);
        const menu = await prisma.weeklyMenu.findUnique({
          where: weeklyMenuWhere(weekStart),
          include: { products: true },
        });
        if (menu && !menu.products.some(item => item.productId === subscription.productVariant.productId)) {
          generationStatus = 'BLOCKED_BY_MENU';
        }
        const blockedBatch = await prisma.batch.findFirst({
          where: {
            date: nextPickup,
            OR: [{ ordersClosed: true }, { status: { not: 'DRAFT' } }],
          },
        });
        if (blockedBatch) generationStatus = 'BATCH_CLOSED';
      }
      return {
        ...subscription,
        nextPickupDate: nextPickup ? localIsoDate(nextPickup) : null,
        generationStatus,
      };
    }));
    return res.json({ standingOrders: standingOrdersWithSchedule });
  } catch (error) {
    console.error('Error fetching standing orders:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { userId, productVariantId, quantity, pickupSlot, active, nextOrderSkipped, items } = req.body;
  let targetUserId = req.user.id;
  if (req.user.role === 'ADMIN') {
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Target customer (userId) is required when assigning a subscription.' });
    }
    targetUserId = userId;
  }
  if (!pickupSlot || typeof pickupSlot !== 'string') return res.status(400).json({ error: 'pickupSlot is required' });

  const itemList: Array<{ productVariantId: string; quantity: number }> = [];
  const sourceItems = Array.isArray(items) && items.length > 0 ? items : [{ productVariantId, quantity }];
  for (const item of sourceItems) {
    if (typeof item?.productVariantId === 'string' && Number.isInteger(item.quantity) && item.quantity > 0) {
      itemList.push({ productVariantId: item.productVariantId, quantity: item.quantity });
    }
  }
  if (itemList.length === 0) return res.status(400).json({ error: 'At least one valid product variant and quantity are required.' });

  try {
    const pickupDate = await dateForSubscriptionSlot(pickupSlot);
    if (!pickupDate) {
      return res.status(400).json({ error: 'This pickup day is not currently enabled in the bakery schedule.' });
    }
    await validateSubscriptionItems(targetUserId, itemList);

    const createdOrUpdated = [];
    for (const item of itemList) {
      const row = await prisma.standingOrder.upsert({
        where: {
          // Legacy rows are not unique, so ownership is checked before update below.
          id: (await prisma.standingOrder.findFirst({
            where: { userId: targetUserId, productVariantId: item.productVariantId, pickupSlot },
            select: { id: true },
          }))?.id || '__new__',
        },
        update: {
          quantity: item.quantity,
          active: typeof active === 'boolean' ? active : true,
          nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : false,
        },
        create: {
          userId: targetUserId,
          productVariantId: item.productVariantId,
          quantity: item.quantity,
          pickupSlot,
          active: typeof active === 'boolean' ? active : true,
          nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : false,
        },
        include: includeSubscriptionRelations,
      });
      createdOrUpdated.push(row);
    }

    await ensureSubscriptionOrdersGenerated();
    return res.status(201).json({
      message: 'Weekly subscription saved. Eligible orders regenerate automatically every week.',
      standingOrders: createdOrUpdated,
      standingOrder: createdOrUpdated[0] || null,
    });
  } catch (error) {
    console.error('Error creating standing order:', error);
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Unable to save subscription.' });
  }
});

router.put('/:id', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { quantity, pickupSlot, active, nextOrderSkipped } = req.body;
  try {
    const sub = await prisma.standingOrder.findUnique({ where: { id: req.params.id } });
    if (!sub) return res.status(404).json({ error: 'Standing order not found' });
    if (req.user.role !== 'ADMIN' && sub.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    if (pickupSlot && !(await dateForSubscriptionSlot(pickupSlot))) {
      return res.status(400).json({ error: 'This pickup day is not currently enabled in the bakery schedule.' });
    }
    const updated = await prisma.standingOrder.update({
      where: { id: sub.id },
      data: {
        quantity: typeof quantity === 'number' && quantity > 0 ? quantity : undefined,
        pickupSlot: pickupSlot || undefined,
        active: typeof active === 'boolean' ? active : undefined,
        nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : undefined,
      },
      include: includeSubscriptionRelations,
    });
    await ensureSubscriptionOrdersGenerated();
    return res.json({ message: 'Standing order updated successfully', standingOrder: updated });
  } catch (error) {
    console.error('Error updating standing order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const sub = await prisma.standingOrder.findUnique({ where: { id: req.params.id } });
    if (!sub) return res.status(404).json({ error: 'Standing order not found' });
    if (req.user.role !== 'ADMIN' && sub.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    await prisma.standingOrder.delete({ where: { id: sub.id } });
    return res.json({ message: 'Weekly subscription cancelled. Existing baking orders are unchanged.' });
  } catch (error) {
    console.error('Error deleting standing order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export async function runSubscriptionOrderGeneration(requestedBakeryId?: string): Promise<number> {
  if (!requestedBakeryId) {
    const bakeryId = tenantStorage.getStore()?.bakeryId;
    if (bakeryId) requestedBakeryId = bakeryId;
    else {
      const bakeries = await runWithoutBakery(() => prisma.bakery.findMany({ select: { id: true } }));
      let total = 0;
      for (const bakery of bakeries) total += await runInBakery(bakery.id, () => runSubscriptionOrderGeneration(bakery.id));
      return total;
    }
  }
  return runInBakery(requestedBakeryId, async () => {
  const subscriptions = await prisma.standingOrder.findMany({
    where: { active: true },
    include: { productVariant: { include: { product: true } } },
    orderBy: { pickupSlot: 'asc' },
  });
  if (subscriptions.length === 0) return 0;

  const resolved = new Map<string, Date>();
  const eligible: Array<typeof subscriptions[number] & { pickupDate: Date; weekStart: Date }> = [];
  for (const sub of subscriptions) {
    if (!sub.productVariant.product.active) continue;
    const pickupDate = resolved.get(sub.pickupSlot) || await dateForSubscriptionSlot(sub.pickupSlot);
    if (!pickupDate) continue; // Schedule/menu is currently disabled for this recurring day.
    resolved.set(sub.pickupSlot, pickupDate);
    const weekStart = getMondayOfDate(pickupDate);

    const menu = await prisma.weeklyMenu.findUnique({
      where: weeklyMenuWhere(weekStart),
      include: { products: true },
    });
    // No menu means legacy/all-active subscriptions continue. A published menu is an explicit block-list.
    if (menu && !menu.products.some(product => product.productId === sub.productVariant.productId)) continue;

    if (sub.nextOrderSkipped && (!sub.lastSkippedWeekStart || sub.lastSkippedWeekStart.getTime() !== weekStart.getTime())) {
      await prisma.standingOrder.update({
        where: { id: sub.id },
        data: { nextOrderSkipped: false, lastSkippedWeekStart: weekStart },
      });
      continue;
    }
    if (!sub.nextOrderSkipped) eligible.push({ ...sub, pickupDate, weekStart });
  }
  if (eligible.length === 0) return 0;

  const groups = new Map<string, typeof eligible>();
  for (const sub of eligible) {
    const key = `${sub.userId}:${localIsoDate(sub.weekStart)}`;
    groups.set(key, [...(groups.get(key) || []), sub]);
  }

  let generatedCount = 0;
  for (const [key, group] of groups) {
    const [userId, week] = key.split(':');
    const weekStart = new Date(`${week}T00:00:00`);
    try {
      const existing = await prisma.order.findFirst({
        where: {
          userId,
          OR: [
            { subscriptionWeekStart: weekStart },
            {
              batch: { date: { gte: weekStart, lt: new Date(weekStart.getTime() + 7 * 86400000) } },
              status: { in: ['PENDING', 'CONFIRMED'] },
            },
          ],
        },
      });
      if (existing) continue;

      const earliest = group.reduce((a, b) => a.pickupDate <= b.pickupDate ? a : b);
      const pickupSlot = earliest.pickupSlot;
      const batchId = await findOrCreateBatchForSlot(pickupSlot);
      const batch = await prisma.batch.findUnique({ where: { id: batchId } });
      if (!batch || batch.ordersClosed || batch.status !== 'DRAFT') continue;

      await prisma.order.create({
        data: {
          userId,
          status: 'CONFIRMED',
          pickupSlot,
          batchId,
          source: 'SUBSCRIPTION',
          subscriptionWeekStart: weekStart,
          isPaid: false,
          items: { create: group.map(sub => ({ productVariantId: sub.productVariantId, quantity: sub.quantity })) },
        },
      });
      generatedCount += 1;
    } catch (error: any) {
      if (error?.code === 'P2002') continue; // Another process/read already materialized this week.
      if (/closed|locked|production|disabled/i.test(error?.message || '')) continue;
      console.error('Unable to materialize weekly subscription:', error);
    }
  }
  return generatedCount;
  });
}

router.post('/generate-orders', authenticateToken, requireAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const count = await ensureSubscriptionOrdersGenerated();
    return res.json({ message: `Processed subscriptions; generated ${count} new weekly order(s).`, count });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
