-- The aging rule pages old Shopify Payments transactions by id and asks which
-- of them any payout line names as its source. Without these indexes every
-- page re-read the shop's whole candidate range and every balance
-- transaction, so the pass grew with the square of the order history.

-- CreateIndex
CREATE INDEX "BalanceTransaction_shop_sourceOrderTransactionId_idx" ON "BalanceTransaction"("shop", "sourceOrderTransactionId");

-- CreateIndex
CREATE INDEX "OrderTransaction_shop_gateway_id_idx" ON "OrderTransaction"("shop", "gateway", "id");
