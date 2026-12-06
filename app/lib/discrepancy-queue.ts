// The operator's side of the discrepancy queue: which actions exist, which
// statuses each may start from, and how a stored row is shown. The recon pass
// owns detection (discrepancies.ts); this module owns what a person may change.
//
// Pure: no Prisma, no clock.

import type { DiscrepancyType } from "./anomalies";
import type { DiscrepancyStatus } from "./discrepancies";
import { formatMoney } from "./money";

export const DISCREPANCY_TYPES: ReadonlyArray<DiscrepancyType> = [
  "payout_variance",
  "unmatched_transaction",
  "missing_from_payout",
  "fee_anomaly",
  "net_mismatch",
  "currency_mismatch",
];

export const DISCREPANCY_STATUSES: ReadonlyArray<DiscrepancyStatus> = [
  "open",
  "resolved",
  "auto_resolved",
];

export const NOTE_MAX_LENGTH = 1000;

export type QueueIntent = "resolve" | "reopen" | "annotate";

export interface QueueAction {
  readonly intent: QueueIntent;
  readonly discrepancyId: string;
  /** undefined leaves the stored note alone; null clears it. */
  readonly note: string | null | undefined;
}

export type ParsedQueueAction = { ok: true; action: QueueAction } | { ok: false; message: string };

export function parseQueueAction(get: (name: string) => unknown): ParsedQueueAction {
  const intent = get("intent");
  const discrepancyId = get("discrepancyId");
  const rawNote = get("note");

  if (intent !== "resolve" && intent !== "reopen" && intent !== "annotate") {
    return { ok: false, message: "Unknown action." };
  }

  if (typeof discrepancyId !== "string" || discrepancyId === "") {
    return { ok: false, message: "Choose a discrepancy." };
  }

  const note = typeof rawNote === "string" ? rawNote.trim() : "";

  if (note.length > NOTE_MAX_LENGTH) {
    return { ok: false, message: `Note must be ${NOTE_MAX_LENGTH} characters or fewer.` };
  }

  let noteChange: string | null | undefined;
  if (intent === "annotate") noteChange = note || null;
  else if (intent === "resolve" && note) noteChange = note;

  return { ok: true, action: { intent, discrepancyId, note: noteChange } };
}

export interface QueueUpdate {
  /** Statuses the row must be in for the action to apply; null means any. */
  readonly from: ReadonlyArray<DiscrepancyStatus> | null;
  readonly data: {
    readonly status?: DiscrepancyStatus;
    readonly resolvedAt?: Date | null;
    readonly note?: string | null;
  };
}

/**
 * The guarded write for an action. Applying it as one conditional update is
 * what makes a double submit or a stale screen a CONFLICT instead of a second
 * transition.
 */
export function planQueueUpdate(action: QueueAction, now: Date): QueueUpdate {
  const note = action.note === undefined ? {} : { note: action.note };

  switch (action.intent) {
    case "resolve":
      return {
        from: ["open", "auto_resolved"],
        data: { status: "resolved", resolvedAt: now, ...note },
      };
    case "reopen":
      return { from: ["resolved", "auto_resolved"], data: { status: "open", resolvedAt: null } };
    case "annotate":
      return { from: null, data: note };
  }
}

export const CONFLICT_MESSAGES: Record<QueueIntent, string> = {
  resolve: "This discrepancy is already resolved.",
  reopen: "This discrepancy is already open.",
  annotate: "This discrepancy changed. Reload and try again.",
};

export interface SubjectContext {
  readonly payoutDate?: string;
  readonly orderName?: string;
  readonly lineType?: string;
  readonly transactionKind?: string;
}

/** "#1042 charge", "Payout 2026-07-24", or a fallback when the row is gone. */
export function subjectLabel(subjectType: string, context: SubjectContext | undefined): string {
  if (subjectType === "payout") {
    return context?.payoutDate ? `Payout ${context.payoutDate}` : "Payout";
  }

  const what = context?.lineType ?? context?.transactionKind ?? "transaction";

  if (context?.orderName) return `${context.orderName} ${what}`;
  if (context?.payoutDate) return `${what} in payout ${context.payoutDate}`;
  return what;
}

/** Turns "expectedFeeMinor" into "Expected fee". */
function labelOf(key: string): string {
  const words = key
    .replace(/Minor$/, "")
    .replace(/([A-Z])/g, " $1")
    .toLowerCase();

  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The expected-versus-actual values behind a summary, ready to list. Minor
 * units are formatted in the line's currency when the detail names one.
 */
export function detailRows(
  detail: Readonly<Record<string, string>>,
  shopCurrency: string,
): { label: string; value: string }[] {
  const currency = detail.lineCurrency ?? shopCurrency;

  return Object.entries(detail)
    .filter(([key]) => key !== "summary")
    .map(([key, value]) => {
      if (!key.endsWith("Minor") || !/^-?\d+$/.test(value)) return { label: labelOf(key), value };

      try {
        return {
          label: labelOf(key),
          value: `${formatMoney(BigInt(value), currency)} ${currency}`,
        };
      } catch {
        return { label: labelOf(key), value };
      }
    });
}
