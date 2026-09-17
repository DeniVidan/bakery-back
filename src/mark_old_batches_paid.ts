import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Fetching batches from database...');
  const batches = await prisma.batch.findMany({
    orderBy: { date: 'desc' },
    include: { orders: true }
  });

  console.log(`Total batches found: ${batches.length}`);

  if (batches.length === 0) {
    console.log('No batches found. Checking all orders directly...');
    const orders = await prisma.order.findMany({
      orderBy: { createdAt: 'desc' }
    });
    console.log(`Total orders found: ${orders.length}`);
    if (orders.length > 3) {
      const olderOrders = orders.slice(3);
      const olderOrderIds = olderOrders.map(o => o.id);
      const res = await prisma.order.updateMany({
        where: { id: { in: olderOrderIds } },
        data: { isPaid: true, paymentMethod: 'Cash' }
      });
      console.log(`Marked ${res.count} older orders as PAID.`);
    } else {
      console.log('3 or fewer orders exist, keeping current status.');
    }
    return;
  }

  const recent3Batches = batches.slice(0, 3);
  const olderBatches = batches.slice(3);

  console.log('Most recent 3 batches (kept active/unpaid):');
  recent3Batches.forEach(b => {
    console.log(` - Batch ID ${b.id.slice(0, 8)} (${new Date(b.date).toISOString().slice(0, 10)}) - ${b.orders.length} orders`);
  });

  console.log(`Older batches count: ${olderBatches.length}`);

  const recentBatchIds = new Set(recent3Batches.map(b => b.id));
  const olderBatchIds = olderBatches.map(b => b.id);

  let totalUpdated = 0;
  if (olderBatchIds.length > 0) {
    const res = await prisma.order.updateMany({
      where: { batchId: { in: olderBatchIds } },
      data: { isPaid: true, paymentMethod: 'Cash' }
    });
    totalUpdated += res.count;
    console.log(`Marked ${res.count} orders in older batches as PAID.`);
  }

  if (recent3Batches.length >= 3) {
    const cutoffDate = recent3Batches[2].date;
    console.log(`Cutoff date (3rd newest batch date): ${new Date(cutoffDate).toISOString()}`);

    const resUnbatched = await prisma.order.updateMany({
      where: {
        createdAt: { lt: cutoffDate },
        OR: [
          { batchId: null },
          { batchId: { notIn: Array.from(recentBatchIds) } }
        ]
      },
      data: { isPaid: true, paymentMethod: 'Cash' }
    });
    totalUpdated += resUnbatched.count;
    console.log(`Marked ${resUnbatched.count} unbatched/older orders prior to cutoff date as PAID.`);
  }

  console.log(`\n🎉 DONE! Total orders marked as paid: ${totalUpdated}`);
}

main()
  .catch((e) => {
    console.error('Error running mark_old_batches_paid script:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
