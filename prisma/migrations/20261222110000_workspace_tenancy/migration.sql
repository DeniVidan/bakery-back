-- Additive, data-preserving workspace tenancy migration.
BEGIN;

CREATE TABLE IF NOT EXISTS "Bakery" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "ownerId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "Bakery_code_key" ON "Bakery"("code");
CREATE UNIQUE INDEX IF NOT EXISTS "Bakery_ownerId_key" ON "Bakery"("ownerId");

INSERT INTO "Bakery" ("id", "name", "code")
VALUES ('default-bakery', 'La Petite Farine', 'default')
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isPlatformOwner" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "WeeklyMenu" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "Batch" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "StandingOrder" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;
ALTER TABLE "Setting" ADD COLUMN IF NOT EXISTS "bakeryId" TEXT;

UPDATE "User" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "Product" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "WeeklyMenu" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "Order" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "Batch" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "StandingOrder" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;
UPDATE "Setting" SET "bakeryId" = 'default-bakery' WHERE "bakeryId" IS NULL;

UPDATE "User"
SET "isPlatformOwner" = true
WHERE "id" = (SELECT "id" FROM "User" WHERE "role" = 'ADMIN' ORDER BY "createdAt", "id" LIMIT 1)
AND NOT EXISTS (SELECT 1 FROM "User" WHERE "isPlatformOwner" = true);
UPDATE "Bakery"
SET "ownerId" = (SELECT "id" FROM "User" WHERE "isPlatformOwner" = true LIMIT 1)
WHERE "id" = 'default-bakery' AND "ownerId" IS NULL;

ALTER TABLE "User" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "Product" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "WeeklyMenu" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "Order" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "Batch" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "StandingOrder" ALTER COLUMN "bakeryId" SET NOT NULL;
ALTER TABLE "Setting" ALTER COLUMN "bakeryId" SET NOT NULL;

-- Settings gain an internal ID so the same setting key is valid per bakery.
ALTER TABLE "Setting" ADD COLUMN IF NOT EXISTS "id" TEXT;
UPDATE "Setting" SET "id" = md5(random()::text || clock_timestamp()::text || "key") WHERE "id" IS NULL;
ALTER TABLE "Setting" ALTER COLUMN "id" SET NOT NULL;
ALTER TABLE "Setting" DROP CONSTRAINT IF EXISTS "Setting_pkey";
ALTER TABLE "Setting" ADD CONSTRAINT "Setting_pkey" PRIMARY KEY ("id");

ALTER TABLE "WeeklyMenu" DROP CONSTRAINT IF EXISTS "WeeklyMenu_weekStartDate_key";
DROP INDEX IF EXISTS "WeeklyMenu_weekStartDate_key";
DROP INDEX IF EXISTS "Order_userId_subscriptionWeekStart_key";
DROP INDEX IF EXISTS "Setting_bakeryId_key_key";
CREATE UNIQUE INDEX "Setting_bakeryId_key_key" ON "Setting"("bakeryId", "key");
CREATE UNIQUE INDEX "WeeklyMenu_bakeryId_weekStartDate_key" ON "WeeklyMenu"("bakeryId", "weekStartDate");
CREATE UNIQUE INDEX "Order_bakeryId_userId_subscriptionWeekStart_key" ON "Order"("bakeryId", "userId", "subscriptionWeekStart");

DO $$
DECLARE table_name text; constraint_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['User','Product','WeeklyMenu','Order','Batch','StandingOrder','Setting']
  LOOP
    constraint_name := table_name || '_bakeryId_fkey';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = constraint_name) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("bakeryId") REFERENCES "Bakery"("id") ON DELETE CASCADE ON UPDATE CASCADE', table_name, constraint_name);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Bakery_ownerId_fkey') THEN
    ALTER TABLE "Bakery" ADD CONSTRAINT "Bakery_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
