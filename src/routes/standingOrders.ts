import { Router, Response } from 'express';
import prisma from '../prisma';
import { authenticateToken, requireApproved, requireAdmin, AuthenticatedRequest } from '../middleware/auth';
import { findOrCreateBatchForSlot } from './orders';

const router = Router();

// Helper to normalize any date to the starting Monday of that week
const getMondayOfDate = (date: Date = new Date()) => {
  const day = date.getDay();
  const diff = date.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(date.setDate(diff));
  monday.setHours(0, 0, 0, 0);
  return monday;
};

// 1. Get standing orders (Admin sees all, Customer sees only their own)
router.get('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    let standingOrders;
    if (req.user.role === 'ADMIN') {
      standingOrders = await prisma.standingOrder.findMany({
        include: {
          user: { select: { id: true, name: true, email: true, phone: true } },
          productVariant: {
            include: { product: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
    } else {
      standingOrders = await prisma.standingOrder.findMany({
        where: { userId: req.user.id },
        include: {
          productVariant: {
            include: { product: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    return res.json({ standingOrders });
  } catch (error) {
    console.error('Error fetching standing orders:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 2. Subscribe to / Create a standing order (Approved Customers and Admins)
router.post('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { userId, productVariantId, quantity, pickupSlot, active, nextOrderSkipped, items } = req.body;

  // For Admins, require explicit target customer userId
  let targetUserId = req.user.id;
  if (req.user.role === 'ADMIN') {
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Target customer (userId) is required when assigning a subscription.' });
    }
    targetUserId = userId;
  }

  if (!pickupSlot || typeof pickupSlot !== 'string') {
    return res.status(400).json({ error: 'pickupSlot is required' });
  }

  // Handle multi-item array payload
  const itemList: Array<{ productVariantId: string; quantity: number }> = [];
  if (Array.isArray(items) && items.length > 0) {
    items.forEach((it: any) => {
      if (it.productVariantId && typeof it.quantity === 'number' && it.quantity > 0) {
        itemList.push({ productVariantId: it.productVariantId, quantity: it.quantity });
      }
    });
  } else if (productVariantId && typeof quantity === 'number' && quantity > 0) {
    itemList.push({ productVariantId, quantity });
  }

  if (itemList.length === 0) {
    return res.status(400).json({ error: 'At least one valid product variant and quantity are required.' });
  }

  try {
    const createdOrUpdated = [];

    for (const item of itemList) {
      const variant = await prisma.productVariant.findUnique({
        where: { id: item.productVariantId },
      });

      if (!variant) continue;

      const existing = await prisma.standingOrder.findFirst({
        where: {
          userId: targetUserId,
          productVariantId: item.productVariantId,
        },
      });

      if (existing) {
        const updated = await prisma.standingOrder.update({
          where: { id: existing.id },
          data: {
            quantity: item.quantity,
            pickupSlot,
            active: typeof active === 'boolean' ? active : true,
            nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : false,
          },
          include: {
            user: { select: { id: true, name: true, email: true, phone: true } },
            productVariant: { include: { product: true } },
          },
        });
        createdOrUpdated.push(updated);
      } else {
        const newStandingOrder = await prisma.standingOrder.create({
          data: {
            userId: targetUserId,
            productVariantId: item.productVariantId,
            quantity: item.quantity,
            pickupSlot,
            active: typeof active === 'boolean' ? active : true,
            nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : false,
          },
          include: {
            user: { select: { id: true, name: true, email: true, phone: true } },
            productVariant: { include: { product: true } },
          },
        });
        createdOrUpdated.push(newStandingOrder);
      }
    }

    // Auto-generate or sync an active order for this target batch date immediately
    try {
      const batchId = await findOrCreateBatchForSlot(pickupSlot);
      if (batchId) {
        const existingOrder = await prisma.order.findFirst({
          where: {
            userId: targetUserId,
            batchId: batchId,
          }
        });

        if (!existingOrder) {
          await prisma.order.create({
            data: {
              userId: targetUserId,
              pickupSlot,
              batchId,
              status: 'CONFIRMED',
              items: {
                create: itemList.map(it => ({
                  productVariantId: it.productVariantId,
                  quantity: it.quantity
                }))
              }
            }
          });
        }
      }
    } catch (orderErr) {
      console.error('Error auto-linking order to batch:', orderErr);
    }

    return res.status(201).json({
      message: 'Standing order subscription processed successfully',
      standingOrders: createdOrUpdated,
      standingOrder: createdOrUpdated[0] || null,
    });
  } catch (error) {
    console.error('Error creating standing order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3. Update subscription status or parameters
router.put('/:id', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;
  const { quantity, pickupSlot, active, nextOrderSkipped } = req.body;

  try {
    const sub = await prisma.standingOrder.findUnique({ where: { id } });
    if (!sub) return res.status(404).json({ error: 'Standing order not found' });

    // Validate ownership
    if (req.user.role !== 'ADMIN' && sub.userId !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const updated = await prisma.standingOrder.update({
      where: { id },
      data: {
        quantity: typeof quantity === 'number' && quantity > 0 ? quantity : undefined,
        pickupSlot: pickupSlot || undefined,
        active: typeof active === 'boolean' ? active : undefined,
        nextOrderSkipped: typeof nextOrderSkipped === 'boolean' ? nextOrderSkipped : undefined,
      },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        productVariant: { include: { product: true } },
      },
    });

    // If pickup slot was changed, update any existing PENDING order for this week for the user
    if (pickupSlot && pickupSlot !== sub.pickupSlot) {
      const targetMonday = getMondayOfDate(new Date());
      const nextMonday = new Date(targetMonday);
      nextMonday.setDate(targetMonday.getDate() + 7);

      const pendingOrder = await prisma.order.findFirst({
        where: {
          userId: sub.userId,
          status: 'PENDING',
          createdAt: {
            gte: targetMonday,
            lt: nextMonday,
          },
        },
      });

      if (pendingOrder) {
        let newBatchId: string | null = await findOrCreateBatchForSlot(pickupSlot);
        if (newBatchId) {
          const assoc = await prisma.batch.findUnique({ where: { id: newBatchId } });
          if (assoc && assoc.status === 'LOCKED') newBatchId = null;
        }
        await prisma.order.update({
          where: { id: pendingOrder.id },
          data: {
            pickupSlot,
            batchId: newBatchId,
          },
        });
      }
    }

    return res.json({ message: 'Standing order updated successfully', standingOrder: updated });
  } catch (error) {
    console.error('Error updating standing order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 4. Cancel/Delete standing order
router.delete('/:id', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;

  try {
    const sub = await prisma.standingOrder.findUnique({ where: { id } });
    if (!sub) return res.status(404).json({ error: 'Standing order not found' });

    // Validate ownership
    if (req.user.role !== 'ADMIN' && sub.userId !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await prisma.standingOrder.delete({ where: { id } });
    return res.json({ message: 'Standing order subscription cancelled successfully' });
  } catch (error) {
    console.error('Error deleting standing order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export async function runSubscriptionOrderGeneration(): Promise<number> {
  const targetMonday = getMondayOfDate(new Date());

  // Fetch this week's active menu
  const menu = await prisma.weeklyMenu.findUnique({
    where: { weekStartDate: targetMonday },
    include: {
      products: {
        select: { productId: true },
      },
    },
  });

  if (!menu || menu.products.length === 0) {
    console.log('Subscription generator: No menu has been published for this week.');
    return 0;
  }

  const activeProductIds = menu.products.map((p) => p.productId);

  // Fetch all active standing orders
  const activeSubs = await prisma.standingOrder.findMany({
    where: { active: true },
    include: {
      productVariant: true,
    },
  });

  // Filter standing orders where product is on menu AND nextOrderSkipped is false
  const eligibleSubs = activeSubs.filter((sub) =>
    activeProductIds.includes(sub.productVariant.productId) && !sub.nextOrderSkipped
  );

  // Reset nextOrderSkipped flag for all standing orders where it was true so skip applies only once
  await prisma.standingOrder.updateMany({
    where: { active: true, nextOrderSkipped: true },
    data: { nextOrderSkipped: false },
  });

  if (eligibleSubs.length === 0) {
    console.log('Subscription generator: No active non-skipped standing orders matched the current weekly menu products.');
    return 0;
  }

  // Group subscriptions by userId AND pickupSlot
  const subsByUserAndSlot: Record<string, typeof eligibleSubs> = {};
  eligibleSubs.forEach((sub) => {
    const key = `${sub.userId}___${sub.pickupSlot || 'DEFAULT'}`;
    if (!subsByUserAndSlot[key]) {
      subsByUserAndSlot[key] = [];
    }
    subsByUserAndSlot[key].push(sub);
  });

  let generatedCount = 0;

  // For each (user + pickupSlot) group, create a PENDING order containing their subscribed items
  for (const [groupKey, userSubs] of Object.entries(subsByUserAndSlot)) {
    const [userId, slot] = groupKey.split('___');
    const actualSlot = slot === 'DEFAULT' ? userSubs[0].pickupSlot : slot;

    // Avoid generating duplicate orders if the user already has a pending order for this slot this week
    const nextMonday = new Date(targetMonday);
    nextMonday.setDate(targetMonday.getDate() + 7);

    const existingPending = await prisma.order.findFirst({
      where: {
        userId,
        pickupSlot: actualSlot,
        status: 'PENDING',
        createdAt: {
          gte: targetMonday,
          lt: nextMonday,
        },
      },
    });

    if (existingPending) {
      // Skip group to prevent duplicates
      continue;
    }

    let batchId = actualSlot ? await findOrCreateBatchForSlot(actualSlot) : null;
    if (batchId) {
      const associatedBatch = await prisma.batch.findUnique({ where: { id: batchId } });
      if (associatedBatch && associatedBatch.status === 'LOCKED') {
        batchId = null;
      }
    }

    await prisma.order.create({
      data: {
        userId,
        status: 'PENDING',
        pickupSlot: actualSlot,
        batchId: batchId,
        items: {
          create: userSubs.map((sub) => ({
            productVariantId: sub.productVariantId,
            quantity: sub.quantity,
          })),
        },
      },
    });

    generatedCount++;
  }

  return generatedCount;
}

// 5. Generate Weekly Orders from Subscriptions (Admin only)
router.post('/generate-orders', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const generatedCount = await runSubscriptionOrderGeneration();

    return res.json({
      message: `Successfully processed subscriptions and generated orders for ${generatedCount} customer(s).`,
      count: generatedCount,
    });
  } catch (error) {
    console.error('Error generating weekly subscription orders:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
