ALTER TABLE "Order"
ADD COLUMN "source" TEXT NOT NULL DEFAULT 'CUSTOMER',
ADD COLUMN "subscriptionWeekStart" TIMESTAMP(3);

ALTER TABLE "StandingOrder"
ADD COLUMN "lastSkippedWeekStart" TIMESTAMP(3);

CREATE UNIQUE INDEX "Order_userId_subscriptionWeekStart_key"
ON "Order"("userId", "subscriptionWeekStart");
