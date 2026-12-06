-- Fictitious data in the schema as it was before 20261205000100_order_operations (production on 2026-12-04).
-- Used only by scripts/check-migrations.sh against a throwaway database.
INSERT INTO "Company" ("id", "name") VALUES ('00000000-0000-4000-8000-000000000001', 'Empresa de verificação');
INSERT INTO "MarketplaceAccount" ("id", "companyId", "marketplace", "externalId", "label", "status", "lastFullSyncAt")
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'MERCADO_LIVRE', 'check-seller', 'Conta de verificação', 'CONNECTED', '2026-12-01T00:00:00Z');
INSERT INTO "Order" ("id", "accountId", "externalId", "status", "grossAmount", "orderedAt", "updatedAt", "snapshot") VALUES
  ('00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'known-freight', 'paid', 120.45, '2026-11-20T12:00:00Z', NOW(), '{"id":"known-freight","shipping":20.45,"shippingKnown":true}'),
  ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000002', 'legacy-freight', 'paid', 50, '2026-11-20T12:00:00Z', NOW(), '{"id":"legacy-freight","shipping":0}'),
  ('00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000002', 'unknown-freight', 'paid', NULL, '2026-11-20T12:00:00Z', NOW(), '{"id":"unknown-freight","shipping":0,"shippingKnown":false}'),
  ('00000000-0000-4000-8000-000000000013', '00000000-0000-4000-8000-000000000002', 'text-freight', 'paid', NULL, '2026-11-20T12:00:00Z', NOW(), '{"id":"text-freight","shipping":"12.5"}'),
  ('00000000-0000-4000-8000-000000000014', '00000000-0000-4000-8000-000000000002', 'no-snapshot', 'paid', NULL, '2026-11-20T12:00:00Z', NOW(), NULL);
INSERT INTO "OrderItem" ("id", "orderId", "title", "quantity", "unitPrice") VALUES
  ('00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000010', 'Produto', 1, 100);
