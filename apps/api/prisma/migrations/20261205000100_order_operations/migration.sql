-- Operational order fields for shipping, fees and products. All nullable: absence means unknown, never zero.
ALTER TABLE "Order"
  ADD COLUMN "marketplaceStatus" TEXT,
  ADD COLUMN "shipmentId" TEXT,
  ADD COLUMN "shipmentStatus" TEXT,
  ADD COLUMN "shipmentSubstatus" TEXT,
  ADD COLUMN "logisticType" TEXT,
  ADD COLUMN "shipBy" TIMESTAMP(3),
  ADD COLUMN "shippedAt" TIMESTAMP(3),
  ADD COLUMN "buyerShipping" DECIMAL(18,2),
  ADD COLUMN "sellerShippingCost" DECIMAL(18,2),
  ADD COLUMN "marketplaceFee" DECIMAL(18,2);
ALTER TABLE "OrderItem"
  ADD COLUMN "listingId" TEXT,
  ADD COLUMN "saleFee" DECIMAL(18,2);
CREATE INDEX "Order_accountId_status_idx" ON "Order"("accountId", "status");
CREATE INDEX "Order_accountId_shipBy_idx" ON "Order"("accountId", "shipBy");

-- Buyer freight already known in stored snapshots; unknown freight stays NULL.
UPDATE "Order"
SET "buyerShipping" = ("snapshot"->>'shipping')::numeric
WHERE jsonb_typeof("snapshot"->'shipping') = 'number'
  AND COALESCE("snapshot"->>'shippingKnown', 'true') <> 'false';

-- The remaining fields come only from the marketplaces: schedule a full reconciliation on the next run.
UPDATE "MarketplaceAccount" SET "lastFullSyncAt" = NULL;
