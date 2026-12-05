-- Carrier/provider name and the marketplace's freight co-participation as returned by the provider. NULL means unknown.
ALTER TABLE "Order"
  ADD COLUMN "carrier" TEXT,
  ADD COLUMN "marketplaceShippingShare" DECIMAL(18,2);

-- Filled only by the marketplaces: schedule a full reconciliation on the next run.
UPDATE "MarketplaceAccount" SET "lastFullSyncAt" = NULL;
