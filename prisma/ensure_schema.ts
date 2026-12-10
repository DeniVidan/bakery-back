import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Checking database table counts & columns...');
  
  // 1. Ensure priceOverride exists
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "priceOverride" DOUBLE PRECISION;
  `);

  // 2. Ensure nextOrderSkipped exists on StandingOrder
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "StandingOrder" ADD COLUMN IF NOT EXISTS "nextOrderSkipped" BOOLEAN DEFAULT false;
  `);

  // 3. Ensure isPaid and paymentMethod exist on Order
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "isPaid" BOOLEAN DEFAULT false;
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT;
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Recipe" ADD COLUMN IF NOT EXISTS "components" JSONB;
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'CUSTOMER';
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "subscriptionWeekStart" TIMESTAMP(3);
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "StandingOrder" ADD COLUMN IF NOT EXISTS "lastSkippedWeekStart" TIMESTAMP(3);
  `);
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "Order_userId_subscriptionWeekStart_key"
    ON "Order"("userId", "subscriptionWeekStart");
  `);

  // 2. Test model queries
  const userCount = await prisma.user.count();
  const productCount = await prisma.product.count();
  const orderCount = await prisma.order.count();
  const orderItemCount = await prisma.orderItem.count();
  const batchCount = await prisma.batch.count();
  const settingCount = await prisma.setting.count();

  console.log('--- DATABASE STATUS ---');
  console.log(`Users: ${userCount}`);
  console.log(`Products: ${productCount}`);
  console.log(`Orders: ${orderCount}`);
  console.log(`OrderItems: ${orderItemCount}`);
  console.log(`Batches: ${batchCount}`);
  console.log(`Settings: ${settingCount}`);
  console.log('-----------------------');

  // Test fetching sample order to ensure no missing column errors
  const sampleOrder = await prisma.order.findFirst({
    include: {
      items: {
        include: {
          productVariant: {
            include: {
              product: true
            }
          }
        }
      },
      user: true
    }
  });

  console.log('Sample Order query successful:', sampleOrder ? `ID: ${sampleOrder.id}, Items: ${sampleOrder.items.length}` : 'No orders found');
}

main()
  .catch((err) => {
    console.error('Error verifying database:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
