-- Expected state after applying every migration over upgrade-seed.sql. Any difference aborts with an error.
DO $$
DECLARE
  shipping RECORD;
BEGIN
  FOR shipping IN SELECT * FROM (VALUES
    ('known-freight', 20.45::numeric), ('legacy-freight', 0::numeric), ('unknown-freight', NULL), ('text-freight', NULL), ('no-snapshot', NULL)
  ) AS expected(external_id, value) LOOP
    IF (SELECT "buyerShipping" FROM "Order" WHERE "externalId" = shipping.external_id) IS DISTINCT FROM shipping.value THEN
      RAISE EXCEPTION 'buyerShipping de % diferente de %', shipping.external_id, shipping.value;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "Order" WHERE "shipBy" IS NOT NULL OR "shippedAt" IS NOT NULL OR "marketplaceFee" IS NOT NULL OR "carrier" IS NOT NULL OR "marketplaceShippingShare" IS NOT NULL OR "logisticType" IS NOT NULL) THEN
    RAISE EXCEPTION 'Campos operacionais sem origem no marketplace foram preenchidos';
  END IF;
  IF (SELECT "grossAmount" FROM "Order" WHERE "externalId" = 'known-freight') <> 120.45 OR (SELECT count(*) FROM "Order") <> 5 OR (SELECT count(*) FROM "OrderItem") <> 1 THEN
    RAISE EXCEPTION 'Pedidos ou itens existentes foram alterados';
  END IF;
  IF EXISTS (SELECT 1 FROM "OrderItem" WHERE "listingId" IS NOT NULL OR "saleFee" IS NOT NULL OR "externalSku" IS NOT NULL) THEN
    RAISE EXCEPTION 'Itens existentes receberam valores sem origem';
  END IF;
  IF EXISTS (SELECT 1 FROM "MarketplaceAccount" WHERE "lastFullSyncAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Reconciliação completa não foi agendada';
  END IF;
END $$;
