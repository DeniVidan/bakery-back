import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Checking database table counts & columns...');

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Bakery" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "code" TEXT NOT NULL,
      "ownerId" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Bakery_code_key" ON "Bakery"("code");`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Bakery_ownerId_key" ON "Bakery"("ownerId");`);
  await prisma.$executeRawUnsafe(`
    INSERT INTO "Bakery" ("id", "name", "code")
    VALUES ('default-bakery', 'La Petite Farine', 'default')
    ON CONFLICT ("id") DO NOTHING;
  `);
  for (const table of ['User', 'Product', 'WeeklyMenu', 'Order', 'Batch', 'StandingOrder', 'Setting']) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;`);
    await prisma.$executeRawUnsafe(`UPDATE "${table}" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;`);
  }
  await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isPlatformOwner" BOOLEAN NOT NULL DEFAULT false;`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "suspendedAt" TIMESTAMP(3);`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Bakery" ADD COLUMN IF NOT EXISTS "suspendedAt" TIMESTAMP(3);`);
  await prisma.$executeRawUnsafe(`
    UPDATE "User" SET "isPlatformOwner" = false
    WHERE LOWER("email") <> 'admin@bakery.com';
  `);
  await prisma.$executeRawUnsafe(`
    UPDATE "User"
    SET "isPlatformOwner" = true, "role" = 'ADMIN', "status" = 'APPROVED',
        "suspendedAt" = NULL, "bakeryId" = 'default-bakery'
    WHERE LOWER("email") = 'admin@bakery.com';
  `);
  await prisma.$executeRawUnsafe(`
    UPDATE "User" SET "isPlatformOwner" = true
    WHERE LOWER("email") = (SELECT LOWER("email") FROM "User" WHERE "role" = 'ADMIN' ORDER BY "createdAt", "id" LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM "User" WHERE LOWER("email") = 'admin@bakery.com')
      AND NOT EXISTS (SELECT 1 FROM "User" WHERE "isPlatformOwner" = true);
  `);
  await prisma.$executeRawUnsafe(`
    UPDATE "Bakery" SET "ownerId" = NULL
    WHERE "id" <> 'default-bakery'
      AND "ownerId" = (SELECT "id" FROM "User" WHERE LOWER("email") = 'admin@bakery.com' LIMIT 1);
  `);
  await prisma.$executeRawUnsafe(`
    UPDATE "Bakery" SET "ownerId" = (
      SELECT "id" FROM "User"
      WHERE LOWER("email") = 'admin@bakery.com'
      LIMIT 1
    )
    WHERE "id" = 'default-bakery'
      AND EXISTS (SELECT 1 FROM "User" WHERE LOWER("email") = 'admin@bakery.com');
  `);
  await prisma.$executeRawUnsafe(`
    UPDATE "Bakery" SET "ownerId" = (SELECT "id" FROM "User" WHERE "isPlatformOwner" = true LIMIT 1)
    WHERE "id" = 'default-bakery' AND "ownerId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "User" WHERE LOWER("email") = 'admin@bakery.com');
  `);
  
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
