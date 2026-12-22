import { Router, Response } from 'express';
import prisma, { settingWhere } from '../prisma';
import { authenticateToken, requireApproved, requireAdmin, AuthenticatedRequest } from '../middleware/auth';
import { dateForPickupSlot, getCustomerAvailability, getMondayOfDate, localIsoDate } from '../schedule';

const router = Router();

// 1. Get orders (Admin sees all, Customer sees only their own)
router.get('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    // Read-side catch-up keeps weekly subscriptions moving in cron-less deployments.
    const { ensureSubscriptionOrdersGenerated } = await import('./standingOrders');
    await ensureSubscriptionOrdersGenerated();
    let orders;
    if (req.user.role === 'ADMIN') {
      orders = await prisma.order.findMany({
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true },
          },
          items: {
            include: {
              productVariant: {
                include: {
                  product: true,
                },
              },
            },
          },
          batch: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    } else {
      orders = await prisma.order.findMany({
        where: { userId: req.user.id },
        include: {
          items: {
            include: {
              productVariant: {
                include: {
                  product: true,
                },
              },
            },
          },
          batch: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    return res.json({ orders });
  } catch (error) {
    console.error('Error fetching orders:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/availability', authenticateToken, requireApproved, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await getCustomerAvailability());
  } catch (error) {
    console.error('Error fetching baking availability:', error);
    return res.status(500).json({ error: 'Unable to calculate the next baking date.' });
  }
});

export function getUpcomingIsoDateForDayName(inputStr: string): string {
  if (!inputStr) return new Date().toISOString().split('T')[0];

  const isoMatch = inputStr.match(/\b\d{4}-\d{2}-\d{2}\b/);
  if (isoMatch) return isoMatch[0];

  // Extract cleaned first word (letters only)
  const firstWord = inputStr.trim().split(' ')[0].replace(/[^a-zA-Zà-žČčĆćŠšĐđŽž]/g, '').toLowerCase();
  
  const daysMap: Record<string, number> = {
    // English
    sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
    sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
    // Serbian / Bosnian / Croatian
    nedjelja: 0, nedelja: 0, ned: 0,
    ponedjeljak: 1, ponedeljak: 1, pon: 1,
    utorak: 2, uto: 2,
    srijeda: 3, sreda: 3, sri: 3,
    cetvrtak: 4, četvrtak: 4, cet: 4,
    petak: 5, pet: 5,
    subota: 6, sub: 6,
    // Italian
    domenica: 0, lunedi: 1, lunedì: 1, martedi: 2, martedì: 2, mercoledi: 3, mercoledì: 3, giovedi: 4, giovedì: 4, venerdi: 5, venerdì: 5, sabato: 6
  };

  const targetDay = daysMap[firstWord];
  if (targetDay === undefined) return inputStr;

  const today = new Date();
  const currentDay = today.getDay();
  let diff = targetDay - currentDay;

  // If targetDay has already passed this week (diff < 0), schedule for next week (+7 days)
  if (diff < 0) {
    diff += 7;
  } else if (diff === 0) {
    // If target day is TODAY, but today is already midday/evening (or morning bake is past),
    // schedule for NEXT week (+7 days)
    if (today.getHours() >= 10) {
      diff = 7;
    }
  }

  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + diff);

  const year = targetDate.getFullYear();
  const month = String(targetDate.getMonth() + 1).padStart(2, '0');
  const day = String(targetDate.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Helper to find or automatically create an open draft production batch for a given pickup date
export async function findOrCreateBatchForSlot(pickupSlot: string): Promise<string> {
  const pickupDate = await dateForPickupSlot(pickupSlot);
  if (!pickupDate) throw new Error('This pickup date is not enabled in the bakery schedule.');
  const targetIsoDate = localIsoDate(pickupDate);
  const allBatches = await prisma.batch.findMany();
  
  let matchingBatch = allBatches.find(b => {
    const bDateStr = b.date.toISOString().split('T')[0];
    return bDateStr === targetIsoDate;
  });

  if (matchingBatch && (matchingBatch.status !== 'DRAFT' || matchingBatch.ordersClosed)) {
    throw new Error('This baking date is closed, locked, or already in production.');
  }

  if (matchingBatch && matchingBatch.status !== 'LOCKED') {
    return matchingBatch.id;
  }

  const dateParts = targetIsoDate.split('-');
  let batchDate = new Date();
  if (dateParts.length === 3) {
    const year = parseInt(dateParts[0], 10);
    const month = parseInt(dateParts[1], 10);
    const day = parseInt(dateParts[2], 10);
    // MIDDAY to avoid any standard timezone shifts on frontend/backend roundtripping
    batchDate = new Date(year, month - 1, day, 12, 0, 0, 0);
  }

  const newBatch = await prisma.batch.create({
    data: {
      date: batchDate,
      status: 'DRAFT',
    },
  });

  return newBatch.id;
}

// 2. Submit a new order (Approved Customers only)
// Body structure: { items: [ { productVariantId: "uuid", quantity: 2 }, ... ] }
router.post('/', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { items, pickupSlot, internalCustomer, status } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Order must contain at least one item' });
  }

  // Validate item values
  for (const item of items) {
    if (!item.productVariantId || typeof item.quantity !== 'number' || item.quantity <= 0) {
      return res.status(400).json({ error: 'Invalid variant ID or quantity' });
    }
  }

  try {
    const ownVariants = await prisma.productVariant.findMany({
      where: {
        id: { in: items.map((item: any) => item.productVariantId) },
        product: { bakeryId: req.user!.bakeryId },
      },
      select: { id: true },
    });
    if (ownVariants.length !== new Set(items.map((item: any) => item.productVariantId)).size) {
      return res.status(400).json({ error: 'One or more products do not belong to this bakery' });
    }
    let selectedAvailability: Awaited<ReturnType<typeof getCustomerAvailability>> | null = null;
    if (req.user.role !== 'ADMIN' && pickupSlot) {
      selectedAvailability = await getCustomerAvailability();
      if (!selectedAvailability.slots.some(slot => slot.date === pickupSlot)) {
        return res.status(400).json({
          error: selectedAvailability.mode === 'OPEN_SLOTS'
            ? 'Please choose one of the currently opened pickup dates.'
            : 'The requested date is no longer the next schedulable baking.',
          availability: selectedAvailability,
        });
      }
    }

    // Lead-time cut-off validation for non-admin customers
    if (req.user.role !== 'ADMIN' && pickupSlot) {
      const leadTimeSetting = await prisma.setting.findUnique({
        where: settingWhere('leadTimeHours')
      });
      const leadTimeHours = leadTimeSetting ? parseInt(leadTimeSetting.value, 10) : 72;

      const bakeTimeSetting = await prisma.setting.findUnique({
        where: settingWhere('bakeTimeOfDay')
      });
      const bakeTimeStr = bakeTimeSetting ? bakeTimeSetting.value : '06:00';
      let startHours = 6;
      let startMinutes = 0;
      if (bakeTimeStr.includes(':')) {
        const parts = bakeTimeStr.split(':');
        startHours = parseInt(parts[0], 10) || 6;
        startMinutes = parseInt(parts[1], 10) || 0;
      }
      
      const dateParts = pickupSlot.split('-');
      if (dateParts.length === 3) {
        const year = parseInt(dateParts[0], 10);
        const month = parseInt(dateParts[1], 10);
        const day = parseInt(dateParts[2], 10);
        
        const bakeStart = new Date(year, month - 1, day, startHours, startMinutes, 0, 0);
        const deadline = new Date(bakeStart.getTime() - leadTimeHours * 60 * 60 * 1000);
        
        if (new Date() >= deadline) {
          return res.status(400).json({ 
            error: 'The ordering deadline for this baking day has passed.' 
          });
        }
      }
    }

    let targetUserId = req.user.id;

    if (internalCustomer && req.user.role === 'ADMIN') {
      const { name, phone, email } = internalCustomer;
      if (!name) {
        return res.status(400).json({ error: 'Internal customer name is required' });
      }

      // Search for existing guest/customer user
      let customerUser = null;

      // 1. Search by email if provided
      if (email) {
        customerUser = await prisma.user.findUnique({
          where: { email }
        });
      }

      // 2. Search by phone if provided and not found by email
      if (!customerUser && phone) {
        customerUser = await prisma.user.findFirst({
          where: { phone }
        });
      }

      // 2.5 Search by name case-insensitively if not found by email or phone
      if (!customerUser && name) {
        customerUser = await prisma.user.findFirst({
          where: { name: { equals: name, mode: 'insensitive' } }
        });
      }

      // 3. Create if not exists
      if (!customerUser) {
        const safeEmail = email || `internal_${Date.now()}_${Math.floor(Math.random() * 1000)}@internal.bakery.com`;
        customerUser = await prisma.user.create({
          data: {
            name,
            email: safeEmail,
            phone: phone || null,
            role: 'CUSTOMER',
            status: 'APPROVED',
            password: null // Passwordless internal guest profile
          }
        });
      } else {
        // Update phone if provided but missing
        if (phone && !customerUser.phone) {
          customerUser = await prisma.user.update({
            where: { id: customerUser.id },
            data: { phone }
          });
        }
        // Update email if provided but missing (and not the auto-generated internal email)
        if (email && (!customerUser.email || customerUser.email.endsWith('@internal.bakery.com'))) {
          customerUser = await prisma.user.update({
            where: { id: customerUser.id },
            data: { email }
          });
        }
      }

      targetUserId = customerUser.id;
    }

    // Default to 'CONFIRMED' for admin-created internal orders, 'PENDING' for normal clients
    const defaultStatus = req.user.role === 'ADMIN' ? 'CONFIRMED' : 'PENDING';
    const finalStatus = (status && ['PENDING', 'CONFIRMED', 'IN_PRODUCTION', 'BAKED', 'COMPLETED'].includes(status)) ? status : defaultStatus;

    // Calculate total coupons applied in the incoming request
    let totalCouponsApplied = 0;
    items.forEach((item: any) => {
      if (item.couponApplied && typeof item.couponApplied === 'number') {
        totalCouponsApplied += item.couponApplied;
      }
    });

    if (totalCouponsApplied > 0) {
      // 1. Fetch completed orders to see total earned
      const completedOrders = await prisma.order.findMany({
        where: { userId: targetUserId, status: 'COMPLETED' },
        include: { items: true }
      });

      let totalItemsBought = 0;
      completedOrders.forEach(order => {
        order.items.forEach(item => {
          totalItemsBought += item.quantity;
        });
      });

      const freeEarned = Math.floor(totalItemsBought / 10);

      // 2. Fetch already redeemed count from settings
      const redemptionKey = `loyalty_redeemed:${targetUserId}`;
      const redemptionSetting = await prisma.setting.findUnique({
        where: settingWhere(redemptionKey)
      });
      const currentRedeemed = redemptionSetting ? parseInt(redemptionSetting.value, 10) : 0;
      const freeRemaining = Math.max(0, freeEarned - currentRedeemed);

      if (totalCouponsApplied > freeRemaining) {
        return res.status(400).json({ 
          error: `Insufficient loyalty free loaf coupons available. You applied ${totalCouponsApplied} coupon(s), but only have ${freeRemaining} available.` 
        });
      }

      // 3. Deduct coupons by incrementing the redeemed setting key
      const nextRedeemed = currentRedeemed + totalCouponsApplied;
      await prisma.setting.upsert({
        where: settingWhere(redemptionKey),
        update: { value: String(nextRedeemed) },
        create: { key: redemptionKey, value: String(nextRedeemed) }
      });
    }

    let batchId: string | null = null;
    let autoFinalStatus = finalStatus;
    if (pickupSlot) {
      batchId = await findOrCreateBatchForSlot(pickupSlot);
      const associatedBatch = await prisma.batch.findUnique({ where: { id: batchId } });
      if (associatedBatch) {
        if (associatedBatch.ordersClosed && req.user.role !== 'ADMIN') {
          return res.status(400).json({ error: 'This baking date is fully booked. Ordering has been closed.' });
        }
        if (associatedBatch.status === 'LOCKED') {
          return res.status(400).json({ error: 'This baking day is locked and in production. No new orders can be added.' });
        }
      }
    }

    const newOrder = await prisma.order.create({
      data: {
        userId: targetUserId,
        status: autoFinalStatus,
        source: req.user.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
        pickupSlot: pickupSlot || null,
        batchId: batchId,
        items: {
          create: items.map((item: any) => ({
            productVariantId: item.productVariantId,
            quantity: item.quantity,
            couponApplied: item.couponApplied || 0,
            priceOverride: item.priceOverride !== undefined && item.priceOverride !== null && item.priceOverride !== "" ? parseFloat(item.priceOverride) : null,
          })),
        },
      },
      include: {
        items: {
          include: {
            productVariant: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    return res.status(201).json({ message: 'Order submitted successfully', order: newOrder });
  } catch (error) {
    console.error('Error submitting order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3. Update order status (Admin only with State Machine Transition Validation)
router.put('/:id/status', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!status || !['PENDING', 'CONFIRMED', 'IN_PRODUCTION', 'BAKED', 'COMPLETED'].includes(status)) {
    return res.status(400).json({ error: 'Valid status is required' });
  }

  try {
    const existingOrder = await prisma.order.findUnique({
      where: { id },
      include: { batch: true }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // 1. Immutable batch lock safeguard (Admins can bypass)
    if (existingOrder.batch && existingOrder.batch.status !== 'DRAFT' && req.user?.role !== 'ADMIN') {
      return res.status(400).json({ error: 'Cannot modify the status of an order belonging to an active production batch.' });
    }

    const updatedOrder = await prisma.order.update({
      where: { id },
      data: { status },
      include: {
        user: { select: { name: true, email: true } },
        items: {
          include: {
            productVariant: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    return res.json({ message: `Order status updated to ${status}`, order: updatedOrder });
  } catch (error) {
    console.error('Error updating order status:', error);
    return res.status(500).json({ error: 'Internal server error or order not found' });
  }
});

// 3.1 Bulk update order payment status (Admin only)
router.put('/bulk-payment', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { orderIds, isPaid, paymentMethod } = req.body;

  if (!Array.isArray(orderIds) || orderIds.length === 0 || typeof isPaid !== 'boolean') {
    return res.status(400).json({ error: 'orderIds array and boolean isPaid are required' });
  }

  try {
    await (prisma.order as any).updateMany({
      where: { id: { in: orderIds } },
      data: {
        isPaid,
        paymentMethod: paymentMethod || (isPaid ? 'Cash' : null),
      },
    });

    return res.json({
      message: `Successfully updated payment status to ${isPaid ? 'Paid' : 'Unpaid'} for ${orderIds.length} order(s).`,
      updatedCount: orderIds.length,
    });
  } catch (error) {
    console.error('Error bulk updating payment status:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3.2 Mark entire production batch as paid (Admin only)
// 3.1 Bulk orders payment status toggle (Admin only)
router.put('/bulk-payment', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { orderIds, isPaid, paymentMethod } = req.body;

  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    return res.status(400).json({ error: 'Order IDs array is required' });
  }

  const targetIsPaid = typeof isPaid === 'boolean' ? isPaid : true;

  try {
    const updated = await (prisma.order as any).updateMany({
      where: { id: { in: orderIds } },
      data: {
        isPaid: targetIsPaid,
        paymentMethod: paymentMethod || (targetIsPaid ? 'Cash' : null),
      },
    });

    return res.json({
      message: `Successfully marked ${updated.count} order(s) as ${targetIsPaid ? 'Paid' : 'Unpaid'}.`,
      updatedCount: updated.count,
    });
  } catch (error) {
    console.error('Error in bulk payment update:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/batch/:batchId/payment', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { batchId } = req.params;
  const { isPaid, paymentMethod, orderIds } = req.body;

  const targetIsPaid = typeof isPaid === 'boolean' ? isPaid : true;

  try {
    const batch = await prisma.batch.findUnique({
      where: { id: batchId },
      include: { orders: { select: { id: true } } }
    });

    const orderIdsFromBatch = (batch && (batch as any).orders) ? (batch as any).orders.map((o: any) => o.id) : [];
    const clientProvidedIds = Array.isArray(orderIds) ? orderIds : [];
    const allTargetOrderIds = Array.from(new Set([...orderIdsFromBatch, ...clientProvidedIds]));

    const whereCondition: any = {
      OR: [
        { batchId: batchId }
      ]
    };

    if (allTargetOrderIds.length > 0) {
      whereCondition.OR.push({ id: { in: allTargetOrderIds } });
    }

    const updated = await (prisma.order as any).updateMany({
      where: whereCondition,
      data: {
        isPaid: targetIsPaid,
        paymentMethod: paymentMethod || (targetIsPaid ? 'Cash' : null),
      },
    });

    return res.json({
      message: `Successfully marked all ${updated.count} order(s) in batch as ${targetIsPaid ? 'Paid' : 'Unpaid'}.`,
      updatedCount: updated.count,
    });
  } catch (error) {
    console.error('Error updating batch payment:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3.2 Single order payment status toggle (Admin only)
router.put('/:id/payment', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { isPaid, paymentMethod } = req.body;

  if (typeof isPaid !== 'boolean') {
    return res.status(400).json({ error: 'Boolean isPaid is required' });
  }

  try {
    const updatedOrder = await (prisma.order as any).update({
      where: { id },
      data: {
        isPaid,
        paymentMethod: paymentMethod !== undefined ? paymentMethod : (isPaid ? 'Cash' : null),
      },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        items: {
          include: {
            productVariant: {
              include: { product: true },
            },
          },
        },
      },
    });

    return res.json({
      message: `Order payment status updated to ${isPaid ? 'Paid' : 'Unpaid'}`,
      order: updatedOrder,
    });
  } catch (error) {
    console.error('Error updating payment status:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 3.5 Update order details (Admin only, e.g. for changing pickupSlot/baking date)
router.put('/:id', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { pickupSlot, status, batchId, items } = req.body;

  try {
    const existingOrder = await prisma.order.findUnique({
      where: { id },
      include: { batch: true }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Process order item price override or quantity updates if provided
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item.id) {
          const itemUpdateData: any = {};
          if (item.priceOverride !== undefined) {
            if (item.priceOverride === null || item.priceOverride === '') {
              itemUpdateData.priceOverride = null;
            } else {
              const val = typeof item.priceOverride === 'string' ? parseFloat(item.priceOverride) : item.priceOverride;
              itemUpdateData.priceOverride = isNaN(val) ? null : val;
            }
          }
          if (item.quantity !== undefined) {
            const qty = typeof item.quantity === 'string' ? parseInt(item.quantity) : item.quantity;
            itemUpdateData.quantity = isNaN(qty) || qty <= 0 ? 1 : qty;
          }
          await prisma.orderItem.update({
            where: { id: item.id, orderId: id },
            data: itemUpdateData
          });
        }
      }
    }

    // Immutable batch lock safeguard for existing batch (Admins can bypass)
    if (existingOrder.batch && existingOrder.batch.status === 'LOCKED' && req.user?.role !== 'ADMIN') {
      return res.status(400).json({ error: 'Cannot modify details of an order belonging to a locked production batch.' });
    }

    const updateData: any = {};
    if (pickupSlot !== undefined) {
      updateData.pickupSlot = pickupSlot;
      
      if (pickupSlot) {
        const newBatchId = await findOrCreateBatchForSlot(pickupSlot);
        updateData.batchId = newBatchId;
        
        const matchingBatch = await prisma.batch.findUnique({ where: { id: newBatchId } });
        if (matchingBatch) {
          // If the matching target batch is locked, block moving to it (Admins can bypass)
          if (matchingBatch.status === 'LOCKED' && req.user?.role !== 'ADMIN') {
            return res.status(400).json({ error: 'Cannot move an order to a locked production batch.' });
          }
          // Default status scaling
          if (existingOrder.status === 'IN_PRODUCTION' && status === undefined) {
            updateData.status = 'CONFIRMED';
          }
        }
      } else {
        updateData.batchId = null; // Unbatch if pickupSlot is cleared
        if (existingOrder.status === 'IN_PRODUCTION' && status === undefined) {
          updateData.status = 'CONFIRMED';
        }
      }
    }

    if (batchId !== undefined) {
      updateData.batchId = batchId;
      if (batchId) {
        const targetBatch = await prisma.batch.findUnique({ where: { id: batchId } });
        if (targetBatch && targetBatch.status === 'LOCKED' && req.user?.role !== 'ADMIN') {
          return res.status(400).json({ error: 'Cannot move an order to a locked production batch.' });
        }
      }
      if (batchId === null && existingOrder.status === 'IN_PRODUCTION' && status === undefined) {
        updateData.status = 'CONFIRMED';
      }
    }

    if (status !== undefined) {
      if (['PENDING', 'CONFIRMED', 'IN_PRODUCTION', 'BAKED', 'COMPLETED'].includes(status)) {
        updateData.status = status;
      } else {
        return res.status(400).json({ error: 'Invalid status value' });
      }
    }

    const updatedOrder = await prisma.order.update({
      where: { id },
      data: updateData,
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        items: {
          include: {
            productVariant: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    const oldBatchId = existingOrder.batchId;
    if (oldBatchId && updatedOrder.batchId !== oldBatchId) {
      const remainingCount = await prisma.order.count({
        where: { batchId: oldBatchId },
      });
      if (remainingCount === 0) {
        await prisma.batch.delete({
          where: { id: oldBatchId },
        });
      }
    }

    return res.json({ message: 'Order updated successfully', order: updatedOrder });
  } catch (error) {
    console.error('Error updating order:', error);
    return res.status(500).json({ error: 'Internal server error or order not found' });
  }
});

// 4. Cancel/Delete an order (Customer if pending, Admin can delete any)
router.delete('/:id', authenticateToken, requireApproved, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;

  try {
    const order = await prisma.order.findUnique({
      where: { id },
      include: { batch: true }
    });

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Immutable batch lock safeguard (Admins can bypass)
    if (order.batch && order.batch.status === 'LOCKED' && req.user.role !== 'ADMIN') {
      return res.status(400).json({ error: 'Cannot cancel or delete an order belonging to a locked production batch.' });
    }

    // Role-based deletion logic
    if (req.user.role !== 'ADMIN') {
      if (order.userId !== req.user.id) {
        return res.status(403).json({ error: 'Cannot cancel another user\'s order' });
      }
      if (order.status !== 'PENDING') {
        return res.status(400).json({ error: 'Only pending orders can be canceled' });
      }
    }

    const batchId = order.batchId;

    await prisma.order.delete({
      where: { id },
    });

    if (batchId) {
      const remainingCount = await prisma.order.count({
        where: { batchId },
      });
      if (remainingCount === 0) {
        await prisma.batch.delete({
          where: { id: batchId },
        });
      }
    }

    return res.json({ message: 'Order successfully canceled' });
  } catch (error) {
    console.error('Error deleting order:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/orders/:id/metadata - Fetch metadata for an order
router.get('/:id/metadata', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  try {
    const metaKey = `order_meta:${id}`;
    const setting = await prisma.setting.findUnique({
      where: settingWhere(metaKey)
    });
    return res.json(setting ? JSON.parse(setting.value) : {});
  } catch (error) {
    console.error('Error fetching order metadata:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/orders/:id/metadata - Update metadata for an order
router.post('/:id/metadata', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const metadata = req.body;
  try {
    const metaKey = `order_meta:${id}`;
    await prisma.setting.upsert({
      where: settingWhere(metaKey),
      update: { value: JSON.stringify(metadata) },
      create: { key: metaKey, value: JSON.stringify(metadata) }
    });
    return res.json({ message: 'Metadata updated successfully', metadata });
  } catch (error) {
    console.error('Error updating order metadata:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
