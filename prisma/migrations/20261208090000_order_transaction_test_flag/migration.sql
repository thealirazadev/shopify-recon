-- Shopify Payments test-mode transactions never settle into a payout, so the
-- aging rule flagged every one of them as missing_from_payout. The sync now
-- stores the transaction's `test` flag and the rule skips flagged rows.
ALTER TABLE "OrderTransaction" ADD COLUMN "test" BOOLEAN NOT NULL DEFAULT false;

-- Rows already mirrored were stored without the flag. Dropping the orders
-- watermark makes the next sync page through the orders again and write the
-- flag onto them; upserts make the refetch safe, and nothing else changes.
DELETE FROM "SyncCursor" WHERE "resource" = 'orders';
