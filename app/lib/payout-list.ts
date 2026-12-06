// Filters and row shape for the payout list. Pure, so the contract's rules
// (nonsense filters give an empty list, amounts are decimal strings, computed
// values are null while a payout is pending) are tested without a database.

import { isShopDate } from "./dates";
import { formatMoney } from "./money";

export const PAYOUT_PAGE_SIZE = 50;

export const RECON_STATUSES = ["pending", "reconciled", "variance"] as const;

export interface PayoutFilters {
  readonly reconStatus: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly page: number;
}

export function parsePayoutFilters(params: URLSearchParams): PayoutFilters {
  return {
    reconStatus: params.get("reconStatus") || null,
    from: params.get("from") || null,
    to: params.get("to") || null,
    page: Math.max(1, Number.parseInt(params.get("page") ?? "", 10) || 1),
  };
}

/** The list's where clause. A filter value that cannot match anything returns no rows. */
export function payoutWhere(shop: string, filters: PayoutFilters) {
  const { reconStatus, from, to } = filters;
  const nonsense =
    (reconStatus !== null && !(RECON_STATUSES as ReadonlyArray<string>).includes(reconStatus)) ||
    (from !== null && !isShopDate(from)) ||
    (to !== null && !isShopDate(to));

  if (nonsense) return { shop, id: { in: [] as string[] } };

  return {
    shop,
    ...(reconStatus ? { reconStatus } : {}),
    ...(from || to
      ? { payoutDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
      : {}),
  };
}

export interface PayoutRow {
  readonly id: string;
  readonly payoutDate: string;
  readonly status: string;
  readonly reconStatus: string;
  readonly currency: string;
  readonly netMinor: bigint;
  readonly computedGrossMinor: bigint | null;
  readonly computedFeesMinor: bigint | null;
  readonly computedRefundsMinor: bigint | null;
  readonly computedAdjustmentsMinor: bigint | null;
  readonly computedNetMinor: bigint | null;
  readonly varianceMinor: bigint | null;
  readonly transactionsSyncedAt: Date | null;
}

/** The contract's payout summary. */
export function payoutSummary(row: PayoutRow) {
  const money = (minor: bigint) => formatMoney(minor, row.currency);
  const computed =
    row.reconStatus === "pending" ||
    row.computedGrossMinor === null ||
    row.computedFeesMinor === null ||
    row.computedRefundsMinor === null ||
    row.computedAdjustmentsMinor === null ||
    row.computedNetMinor === null
      ? null
      : {
          gross: money(row.computedGrossMinor),
          fees: money(row.computedFeesMinor),
          refunds: money(row.computedRefundsMinor),
          adjustments: money(row.computedAdjustmentsMinor),
          net: money(row.computedNetMinor),
        };

  return {
    id: row.id,
    payoutDate: row.payoutDate,
    status: row.status,
    reconStatus: row.reconStatus,
    currency: row.currency,
    net: money(row.netMinor),
    computed,
    variance: computed && row.varianceMinor !== null ? money(row.varianceMinor) : null,
    transactionsSyncedAt: row.transactionsSyncedAt?.toISOString() ?? null,
  };
}
