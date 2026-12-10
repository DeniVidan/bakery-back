ALTER TABLE "Order"
ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'CUSTOMER',
ADD COLUMN IF NOT EXISTS "subscriptionWeekStart" TIMESTAMP(3);

ALTER TABLE "StandingOrder"
ADD COLUMN IF NOT EXISTS "lastSkippedWeekStart" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Order_userId_subscriptionWeekStart_key"
ON "Order"("userId", "subscriptionWeekStart");
