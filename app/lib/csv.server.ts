// Journal CSV for accountants: one balanced row set per payout. Pure, so the
// sign conventions, the balance assertion and the injection guard are tested
// without a database. The routes build the whole file before answering, so a
// set that fails the assertion is never half sent.

import { isShopDate } from "./dates";
import { formatMoney } from "./money";

export const CSV_HEADER = [
  "payout_date",
  "payout_reference",
  "account",
  "description",
  "debit",
  "credit",
  "currency",
] as const;

export const MAX_EXPORT_DAYS = 366;

const NO_ROWS_STATUSES: ReadonlyArray<string> = ["failed", "canceled"];

export interface JournalPayout {
  readonly id: string;
  readonly payoutDate: string;
  readonly status: string;
  readonly currency: string;
  readonly netMinor: bigint;
  readonly computedGrossMinor: bigint | null;
  readonly computedFeesMinor: bigint | null;
  readonly computedRefundsMinor: bigint | null;
  readonly computedAdjustmentsMinor: bigint | null;
  readonly varianceMinor: bigint | null;
}

export class UnbalancedJournalError extends Error {
  constructor(
    readonly payoutId: string,
    readonly differenceMinor: bigint,
  ) {
    super(`Journal for payout ${payoutId} is off by ${differenceMinor} minor units`);
    this.name = "UnbalancedJournalError";
  }
}

/**
 * `PO-<payoutDate>-<n>` for every payout, where n counts payouts on the same
 * date in the order given. Pass every payout on the dates involved, pending
 * ones included, so a payout keeps its reference whichever export it is in.
 */
export function payoutReferences(
  payouts: ReadonlyArray<Pick<JournalPayout, "id" | "payoutDate">>,
): Map<string, string> {
  const perDate = new Map<string, number>();
  const references = new Map<string, string>();

  for (const payout of payouts) {
    const sequence = (perDate.get(payout.payoutDate) ?? 0) + 1;
    perDate.set(payout.payoutDate, sequence);
    references.set(payout.id, `PO-${payout.payoutDate}-${sequence}`);
  }

  return references;
}

/**
 * The payout's journal rows, without the header. Each entry is signed as a
 * credit: positive credits, negative debits. The deposit is the amount Shopify
 * reported, and any variance goes to its own account rather than into another
 * line, so the bank row matches the bank statement and the difference stays in
 * sight. With the variance booked, the set balances unless a line's net is not
 * its amount minus its fee, and then it throws.
 */
export function journalRows(payout: JournalPayout, reference: string): string[][] {
  if (NO_ROWS_STATUSES.includes(payout.status)) return [];

  const {
    computedGrossMinor: gross,
    computedFeesMinor: fees,
    computedRefundsMinor: refunds,
    computedAdjustmentsMinor: adjustments,
    varianceMinor: variance,
  } = payout;

  if (
    gross === null ||
    fees === null ||
    refunds === null ||
    adjustments === null ||
    variance === null
  ) {
    throw new Error(`Payout ${payout.id} has no computed totals`);
  }

  const entries: ReadonlyArray<readonly [string, string, bigint]> = [
    ["Shopify Clearing", "Gross sales", gross],
    ["Payment Processing Fees", "Shopify Payments fees", -fees],
    ["Refunds", "Customer refunds", refunds],
    ["Shopify Adjustments", "Adjustments, disputes and reserves", adjustments],
    ["Reconciliation Variance", "Unexplained payout difference", -variance],
    ["Bank", "Payout deposit", -payout.netMinor],
  ];
  const difference = entries.reduce((sum, [, , credit]) => sum + credit, 0n);

  if (difference !== 0n) throw new UnbalancedJournalError(payout.id, difference);

  return entries
    .filter(([, , credit]) => credit !== 0n)
    .map(([account, description, credit]) => {
      const amount = formatMoney(credit < 0n ? -credit : credit, payout.currency);

      return [
        payout.payoutDate,
        reference,
        account,
        description,
        credit < 0n ? amount : "",
        credit > 0n ? amount : "",
        payout.currency,
      ];
    });
}

/** A cell a spreadsheet could read as a formula gets a leading quote. */
function cell(value: string): string {
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

export function toCsv(rows: ReadonlyArray<ReadonlyArray<string>>, trailer?: string): string {
  const lines = [CSV_HEADER, ...rows].map((row) => row.map(cell).join(","));
  if (trailer) lines.push(trailer);
  return `${lines.join("\r\n")}\r\n`;
}

export function skippedTrailer(pending: number): string | undefined {
  return pending > 0 ? `# skipped ${pending} pending payouts` : undefined;
}

export type ExportRange =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly message: string };

/** Validates the range export's query: both dates, in order, at most a year and a day apart. */
export function parseExportRange(params: URLSearchParams): ExportRange {
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";

  if (!isShopDate(from) || !isShopDate(to)) {
    return { ok: false, message: "Choose a From and a To date." };
  }
  if (from > to) {
    return { ok: false, message: "The From date must not be after the To date." };
  }

  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

  if (days >= MAX_EXPORT_DAYS) {
    return { ok: false, message: `Export at most ${MAX_EXPORT_DAYS} days at a time.` };
  }

  return { ok: true, from, to };
}

/** Attachment headers; the shop domain holds only characters safe in a filename. */
export function csvHeaders(filename: string): HeadersInit {
  return {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
  };
}
