-- Balance transactions used to be requested with a `payout_id:` search filter,
-- which the Admin API does not define (the field is `payments_transfer_id`).
-- Clearing the completeness stamp makes the next sync refetch every payout's
-- set with the corrected filter; that refetch re-attributes each line to its
-- real payout and drops what does not belong. No column changes.
UPDATE "Payout" SET "transactionsSyncedAt" = NULL;
