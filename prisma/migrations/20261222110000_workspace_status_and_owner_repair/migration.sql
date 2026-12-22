-- Reversible workspace/account suspension.
ALTER TABLE "Bakery" ADD COLUMN "suspendedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "suspendedAt" TIMESTAMP(3);

-- Existing data remains in the default workspace. The reserved account becomes
-- the only platform owner whenever it exists.
UPDATE "User"
SET "isPlatformOwner" = false
WHERE LOWER("email") <> 'admin@bakery.com';

UPDATE "User"
SET "isPlatformOwner" = true,
    "role" = 'ADMIN',
    "status" = 'APPROVED',
    "suspendedAt" = NULL,
    "bakeryId" = 'default-bakery'
WHERE LOWER("email") = 'admin@bakery.com';

UPDATE "Bakery"
SET "ownerId" = NULL
WHERE "id" <> 'default-bakery'
  AND "ownerId" = (SELECT "id" FROM "User" WHERE LOWER("email") = 'admin@bakery.com' LIMIT 1);

UPDATE "Bakery"
SET "ownerId" = (SELECT "id" FROM "User" WHERE LOWER("email") = 'admin@bakery.com' LIMIT 1)
WHERE "id" = 'default-bakery'
  AND EXISTS (SELECT 1 FROM "User" WHERE LOWER("email") = 'admin@bakery.com');
