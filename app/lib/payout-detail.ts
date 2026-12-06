// Filters and row shapes for the payout detail screen. Pure, so the contract's
// rules (nonsense filters give an empty table, amounts are decimal strings,
// `source` is null when the line has no resolved counterpart) are tested
// without a database.

import type { MatchState } from "./match";
import { formatMoney } from "./money";

export const LINE_PAGE_SIZE = 50;

export const MATCH_STATES: ReadonlyArray<MatchState> = ["matched", "partial", "unmatched"];

export interface LineFilters {
  readonly matchState: string | null;
  readonly page: number;
}

export function parseLineFilters(params: URLSearchParams): LineFilters {
  return {
    matchState: params.get("matchState") || null,
    page: Math.max(1, Number.parseInt(params.get("page") ?? "", 10) || 1),
  };
}

/** The table's where clause. A match state that cannot exist returns no rows. */
export function lineWhere(shop: string, payoutId: string, filters: LineFilters) {
  const { matchState } = filters;

  if (matchState !== null && !(MATCH_STATES as ReadonlyArray<string>).includes(matchState)) {
    return { shop, payoutId, id: { in: [] as string[] } };
  }

  return { shop, payoutId, ...(matchState ? { matchState } : {}) };
}

/**
 * Shopify's own breakdown, for the reported column beside the computed one.
 * A figure Shopify left out of the summary is null rather than zero, so the
 * screen never shows a reported value nobody reported.
 */
export function reportedBreakdown(summaryJson: string, netMinor: bigint, currency: string) {
  let summary: Record<string, unknown> = {};

  try {
    const parsed: unknown = JSON.parse(summaryJson);
    if (parsed && typeof parsed === "object") summary = parsed as Record<string, unknown>;
  } catch {
    // An unreadable summary reports nothing; the net still comes from the payout row.
  }

  const minorOf = (key: string): bigint | null => {
    const value = summary[key];
    return typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : null;
  };
  const money = (minor: bigint | null) => (minor === null ? null : formatMoney(minor, currency));
  const fees = ["chargesFee", "refundsFee", "adjustmentsFee"]
    .map(minorOf)
    .filter((value): value is bigint => value !== null);

  return {
    gross: money(minorOf("chargesGross")),
    fees: money(fees.length ? fees.reduce((sum, value) => sum + value, 0n) : null),
    refunds: money(minorOf("refundsGross")),
    adjustments: money(minorOf("adjustmentsGross")),
    net: money(netMinor),
  };
}

/** The Shopify Admin page for an order GID, as an App Bridge admin link. */
export function orderAdminUrl(orderGid: string): string | null {
  const match = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(orderGid);
  return match ? `shopify://admin/orders/${match[1]}` : null;
}

export interface LineRow {
  readonly id: string;
  readonly type: string;
  readonly currency: string;
  readonly transactionDate: Date;
  readonly amountMinor: bigint;
  readonly feeMinor: bigint;
  readonly netMinor: bigint;
  readonly associatedOrderGid: string | null;
  readonly matchState: string;
  readonly matchTargetType: string | null;
  readonly matchReason: string | null;
}

/** The contract's balance transaction line. */
export function lineSummary(row: LineRow, orderNames: ReadonlyMap<string, string>) {
  const money = (minor: bigint) => formatMoney(minor, row.currency);
  let source = null;

  if (row.matchTargetType === "adjustment") {
    source = { kind: "adjustment", label: row.type };
  } else if (row.matchTargetType && row.associatedOrderGid) {
    source = {
      kind: row.matchTargetType,
      orderName: orderNames.get(row.associatedOrderGid) ?? null,
      orderGid: row.associatedOrderGid,
    };
  }

  return {
    id: row.id,
    type: row.type,
    transactionDate: row.transactionDate.toISOString(),
    amount: money(row.amountMinor),
    fee: money(row.feeMinor),
    net: money(row.netMinor),
    currency: row.currency,
    source,
    matchState: row.matchState,
    matchReason: row.matchReason,
  };
}
