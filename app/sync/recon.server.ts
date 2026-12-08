import type { BalanceTransaction, Payout } from "@prisma/client";

import db from "~/db.server";
import type { Anomaly, ReconSettings } from "~/lib/anomalies";
import { agingAnomalies, payoutAnomalies } from "~/lib/anomalies";
import { isUnchanged } from "~/lib/diff";
import { planDiscrepancies } from "~/lib/discrepancies";
import { logger } from "~/lib/logger.server";
import type {
  CounterpartRefund,
  CounterpartTransaction,
  MatchReason,
  MatchResult,
  MatchSources,
  MatchState,
} from "~/lib/match";
import { matchTransaction } from "~/lib/match";
import type { RollupResult } from "~/lib/rollup";
import { rollupPayout } from "~/lib/rollup";

// The reconciliation pass that runs after every successful sync. It reads the
// mirror, runs the pure stages (match, rollup, detection) over it, and writes
// back only what changed:
//
// 1. every balance transaction's match columns, recomputed from scratch;
// 2. every payout's rollup columns and reconStatus;
// 3. the discrepancy queue, upserted on (shop, type, subjectType, subjectId),
//    with stale open rows auto-resolved and manual resolutions left alone.
//
// Derived columns are compared before they are written, so a pass over an
// unchanged mirror leaves every Payout and BalanceTransaction row untouched,
// updatedAt included. The pass holds no lock of its own: it runs inside a
// claimed sync run, which is already the only writer for the shop.
//
// Writes commit in transactions of at most RECON_WRITE_CHUNK rows. Every value
// written is re-derived from the mirror on each pass, so a pass interrupted
// between two chunks loses nothing: the next one writes what is still out of
// date. One transaction per batch would grow with the shop, and the first pass
// over a large mirror, where every line changes, would outlive Prisma's
// transaction timeout and fail the same way on every run.

/** Payouts processed per batch. */
export const RECON_PAYOUT_BATCH = 100;

/** Most rows written in one transaction. */
export const RECON_WRITE_CHUNK = 200;

/** Upper bound on an `in` list, kept well under SQLite's bound-parameter limit. */
const IN_CHUNK = 500;

/** Order transactions scanned per batch by the aging rule. */
const AGING_BATCH = 500;

export interface ReconOptions {
  readonly runId?: string;
  readonly now?: Date;
  readonly heartbeat?: () => Promise<void>;
}

export interface ReconSummary {
  payouts: number;
  reconciled: number;
  variance: number;
  pending: number;
  linesUpdated: number;
  payoutsUpdated: number;
  discrepanciesOpened: number;
  discrepanciesRefreshed: number;
  discrepanciesAutoResolved: number;
}

function newSummary(): ReconSummary {
  return {
    payouts: 0,
    reconciled: 0,
    variance: 0,
    pending: 0,
    linesUpdated: 0,
    payoutsUpdated: 0,
    discrepanciesOpened: 0,
    discrepanciesRefreshed: 0,
    discrepanciesAutoResolved: 0,
  };
}

function chunks<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const out: T[][] = [];

  for (let start = 0; start < items.length; start += size) {
    out.push(items.slice(start, start + size));
  }

  return out;
}

/**
 * The local rows the matcher may link this batch of lines to, always scoped to
 * the shop so a line can never resolve to another shop's order.
 */
async function loadMatchSources(
  shop: string,
  lines: ReadonlyArray<BalanceTransaction>,
): Promise<MatchSources> {
  const gids = [
    ...new Set(
      lines
        .map((line) => line.sourceOrderTransactionId)
        .filter((gid): gid is string => Boolean(gid)),
    ),
  ];
  const orderTransactionsByGid = new Map<string, CounterpartTransaction>();

  for (const chunk of chunks(gids, IN_CHUNK)) {
    const rows = await db.orderTransaction.findMany({
      where: { shop, shopifyGid: { in: chunk } },
      select: {
        id: true,
        shopifyGid: true,
        orderId: true,
        kind: true,
        currency: true,
        amountMinor: true,
      },
    });

    for (const row of rows) {
      orderTransactionsByGid.set(row.shopifyGid, row);
    }
  }

  const orderIds = [
    ...new Set([...orderTransactionsByGid.values()].map((transaction) => transaction.orderId)),
  ];
  const refundsByOrderId = new Map<string, CounterpartRefund[]>();

  for (const chunk of chunks(orderIds, IN_CHUNK)) {
    const rows = await db.refund.findMany({
      where: { shop, orderId: { in: chunk } },
      select: { id: true, orderId: true, currency: true, amountMinor: true },
      orderBy: { id: "asc" },
    });

    for (const row of rows) {
      const list = refundsByOrderId.get(row.orderId) ?? [];

      list.push(row);
      refundsByOrderId.set(row.orderId, list);
    }
  }

  return { orderTransactionsByGid, refundsByOrderId };
}

interface MatchedLine extends BalanceTransaction {
  readonly matchState: MatchState;
  readonly matchReason: MatchReason | null;
}

function matchColumns(result: MatchResult) {
  return {
    matchState: result.matchState,
    matchTargetType: result.matchTargetType,
    matchTargetId: result.matchTargetId,
    matchReason: result.matchReason,
  };
}

/**
 * The rollup columns for a payout. reconciledAt records when the payout first
 * reached `reconciled` and is kept while it stays there; leaving that state
 * clears it, so the column always describes the current status.
 */
function rollupColumns(result: RollupResult, payout: Payout, now: Date) {
  const totals = result.totals;
  let reconciledAt: Date | null = null;

  if (result.reconStatus === "reconciled") {
    reconciledAt = payout.reconStatus === "reconciled" ? (payout.reconciledAt ?? now) : now;
  }

  return {
    computedGrossMinor: totals?.computedGrossMinor ?? null,
    computedFeesMinor: totals?.computedFeesMinor ?? null,
    computedRefundsMinor: totals?.computedRefundsMinor ?? null,
    computedAdjustmentsMinor: totals?.computedAdjustmentsMinor ?? null,
    computedNetMinor: totals?.computedNetMinor ?? null,
    varianceMinor: totals?.varianceMinor ?? null,
    reconStatus: result.reconStatus,
    reconciledAt,
  };
}

interface BatchWrites {
  lines: { id: string; data: ReturnType<typeof matchColumns> }[];
  payouts: { id: string; data: ReturnType<typeof rollupColumns> }[];
}

/** Match, roll up and detect for one batch of payouts; returns the next cursor. */
async function reconcilePayoutBatch(
  shop: string,
  settings: ReconSettings,
  after: string | null,
  now: Date,
  anomalies: Anomaly[],
  summary: ReconSummary,
): Promise<string | null> {
  const payouts = await db.payout.findMany({
    where: { shop, ...(after ? { id: { gt: after } } : {}) },
    orderBy: { id: "asc" },
    take: RECON_PAYOUT_BATCH,
  });

  if (payouts.length === 0) {
    return null;
  }

  const lines: BalanceTransaction[] = [];

  for (const chunk of chunks(
    payouts.map((payout) => payout.id),
    IN_CHUNK,
  )) {
    lines.push(
      ...(await db.balanceTransaction.findMany({
        where: { shop, payoutId: { in: chunk } },
        orderBy: { id: "asc" },
      })),
    );
  }

  const sources = await loadMatchSources(shop, lines);
  const linesByPayout = new Map<string, MatchedLine[]>();
  const writes: BatchWrites = { lines: [], payouts: [] };

  for (const line of lines) {
    const columns = matchColumns(matchTransaction(line, sources));

    if (!isUnchanged(line, columns)) {
      writes.lines.push({ id: line.id, data: columns });
    }

    const list = linesByPayout.get(line.payoutId) ?? [];

    list.push({ ...line, ...columns });
    linesByPayout.set(line.payoutId, list);
  }

  for (const payout of payouts) {
    const payoutLines = linesByPayout.get(payout.id) ?? [];
    const result = rollupPayout(payout, payoutLines);
    const columns = rollupColumns(result, payout, now);

    if (!isUnchanged(payout, columns)) {
      writes.payouts.push({ id: payout.id, data: columns });
    }

    summary.payouts += 1;
    summary[result.reconStatus] += 1;

    anomalies.push(
      ...payoutAnomalies(
        {
          id: payout.id,
          status: payout.status,
          currency: payout.currency,
          netMinor: payout.netMinor,
          reconStatus: columns.reconStatus,
          computedNetMinor: columns.computedNetMinor,
          varianceMinor: columns.varianceMinor,
        },
        payoutLines,
        settings,
      ),
    );
  }

  // Lines first, so a payout's new status is never committed ahead of the
  // match states it was computed from.
  for (const chunk of chunks(writes.lines, RECON_WRITE_CHUNK)) {
    await db.$transaction(
      chunk.map((write) =>
        db.balanceTransaction.update({ where: { id: write.id }, data: write.data }),
      ),
    );
  }

  for (const chunk of chunks(writes.payouts, RECON_WRITE_CHUNK)) {
    await db.$transaction(
      chunk.map((write) => db.payout.update({ where: { id: write.id }, data: write.data })),
    );
  }

  summary.linesUpdated += writes.lines.length;
  summary.payoutsUpdated += writes.payouts.length;

  return payouts[payouts.length - 1].id;
}

/**
 * The aging rule's input: captured Shopify Payments money older than the
 * window, each flagged with whether any balance transaction names it as its
 * source. Paged by id so a long order history is never loaded at once.
 */
async function detectAging(
  shop: string,
  settings: ReconSettings,
  now: Date,
  anomalies: Anomaly[],
): Promise<void> {
  const cutoff = new Date(now.getTime() - settings.agingWindowDays * 86_400_000);
  let after: string | null = null;

  for (;;) {
    const candidates: {
      id: string;
      shopifyGid: string;
      kind: string;
      status: string;
      gateway: string;
      currency: string;
      amountMinor: bigint;
      processedAt: Date;
      test: boolean;
    }[] = await db.orderTransaction.findMany({
      where: {
        shop,
        gateway: "shopify_payments",
        status: "success",
        test: false,
        kind: { in: ["sale", "capture"] },
        processedAt: { lt: cutoff },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: "asc" },
      take: AGING_BATCH,
      select: {
        id: true,
        shopifyGid: true,
        kind: true,
        status: true,
        gateway: true,
        currency: true,
        amountMinor: true,
        processedAt: true,
        test: true,
      },
    });

    if (candidates.length === 0) {
      return;
    }

    const referenced = await db.balanceTransaction.findMany({
      where: {
        shop,
        sourceOrderTransactionId: { in: candidates.map((candidate) => candidate.shopifyGid) },
      },
      select: { sourceOrderTransactionId: true },
      distinct: ["sourceOrderTransactionId"],
    });
    const referencedGids = new Set(referenced.map((row) => row.sourceOrderTransactionId));

    anomalies.push(
      ...agingAnomalies(
        candidates.map((candidate) => ({
          ...candidate,
          referenced: referencedGids.has(candidate.shopifyGid),
        })),
        settings,
        now,
      ),
    );

    after = candidates[candidates.length - 1].id;
  }
}

/** Applies one detection pass to the stored queue. */
async function applyDiscrepancies(
  shop: string,
  anomalies: ReadonlyArray<Anomaly>,
  now: Date,
  summary: ReconSummary,
): Promise<void> {
  const stored = await db.discrepancy.findMany({
    where: { shop },
    select: {
      id: true,
      type: true,
      subjectType: true,
      subjectId: true,
      status: true,
      detailJson: true,
    },
  });
  const plan = planDiscrepancies(stored, anomalies, now);

  // A pass cut short between chunks converges on the next one: the plan is
  // re-derived from the stored rows, and the unique key turns a create that
  // already landed into an update.
  for (const chunk of chunks(plan.create, RECON_WRITE_CHUNK)) {
    await db.$transaction(
      chunk.map((row) =>
        db.discrepancy.create({
          data: { shop, ...row, status: "open", firstSeenAt: now, lastSeenAt: now },
        }),
      ),
    );
  }

  for (const chunk of chunks(plan.update, RECON_WRITE_CHUNK)) {
    await db.$transaction(
      chunk.map((row) => db.discrepancy.update({ where: { id: row.id }, data: row.data })),
    );
  }

  for (const chunk of chunks(plan.autoResolve, IN_CHUNK)) {
    await db.discrepancy.updateMany({
      where: { shop, id: { in: chunk }, status: "open" },
      data: { status: "auto_resolved", resolvedAt: now },
    });
  }

  summary.discrepanciesOpened = plan.create.length;
  summary.discrepanciesRefreshed = plan.update.length;
  summary.discrepanciesAutoResolved = plan.autoResolve.length;
}

/**
 * Runs the full reconciliation pass for one shop and returns what it did.
 * Throws when the shop has no settings row or the database fails; the sync run
 * records that as its failure and the next run repeats the pass from scratch.
 */
export async function reconcileShop(
  shop: string,
  options: ReconOptions = {},
): Promise<ReconSummary> {
  const now = options.now ?? new Date();
  const settings = await db.shop.findUniqueOrThrow({
    where: { shop },
    select: {
      feePercentBps: true,
      feeFixedMinor: true,
      feeToleranceBps: true,
      agingWindowDays: true,
    },
  });
  const summary = newSummary();
  const anomalies: Anomaly[] = [];
  let after: string | null = null;

  for (;;) {
    after = await reconcilePayoutBatch(shop, settings, after, now, anomalies, summary);

    if (!after) {
      break;
    }

    await options.heartbeat?.();
  }

  await detectAging(shop, settings, now, anomalies);
  await applyDiscrepancies(shop, anomalies, now, summary);

  logger.info("recon.completed", { shop, runId: options.runId, ...summary });

  return summary;
}
