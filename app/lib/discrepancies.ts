// Turns one detection pass into the writes the discrepancy queue needs. The
// queue is keyed by (type, subjectType, subjectId), so a pass is compared to
// the stored rows by that key alone:
//
// - detected and absent: a new open row;
// - detected and open: lastSeenAt and the detail are refreshed;
// - detected and auto_resolved: the condition came back, so the row reopens;
// - detected and resolved: the detail is refreshed but the operator's
//   resolution stands, because a manual resolution is never reopened;
// - stored, open, and not detected: closed as auto_resolved.
//
// Pure: no Prisma, no clock. The recon pass hands in the stored rows, the
// anomalies it found, and the time of the pass.

import type { Anomaly } from "./anomalies";

export type DiscrepancyStatus = "open" | "resolved" | "auto_resolved";

/** The stored columns the plan reads. */
export interface StoredDiscrepancy {
  readonly id: string;
  readonly type: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly status: string;
  readonly detailJson: string;
}

export interface DiscrepancyCreate {
  readonly type: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly detailJson: string;
}

export interface DiscrepancyUpdate {
  readonly id: string;
  readonly data: {
    readonly detailJson: string;
    readonly lastSeenAt: Date;
    readonly status?: DiscrepancyStatus;
    readonly resolvedAt?: Date | null;
  };
}

export interface DiscrepancyPlan {
  readonly create: DiscrepancyCreate[];
  readonly update: DiscrepancyUpdate[];
  /** Ids of open rows whose condition no longer reproduces. */
  readonly autoResolve: string[];
}

export function discrepancyKey(row: {
  type: string;
  subjectType: string;
  subjectId: string;
}): string {
  return `${row.type}\u0000${row.subjectType}\u0000${row.subjectId}`;
}

/**
 * Detail is stored with sorted keys so the same anomaly always serializes to
 * the same string, whatever order a rule happened to build it in.
 */
export function detailJsonOf(detail: Record<string, string>): string {
  const sorted: Record<string, string> = {};

  for (const key of Object.keys(detail).sort()) {
    sorted[key] = detail[key];
  }

  return JSON.stringify(sorted);
}

export function planDiscrepancies(
  stored: ReadonlyArray<StoredDiscrepancy>,
  detected: ReadonlyArray<Anomaly>,
  now: Date,
): DiscrepancyPlan {
  const byKey = new Map(stored.map((row) => [discrepancyKey(row), row]));
  const seen = new Set<string>();
  const create: DiscrepancyCreate[] = [];
  const update: DiscrepancyUpdate[] = [];

  for (const anomaly of detected) {
    const key = discrepancyKey(anomaly);

    // Two rules never share a type, so a repeat key is the same finding
    // reported twice; the first one wins and the rest are ignored.
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);

    const detailJson = detailJsonOf(anomaly.detail);
    const existing = byKey.get(key);

    if (!existing) {
      create.push({
        type: anomaly.type,
        subjectType: anomaly.subjectType,
        subjectId: anomaly.subjectId,
        detailJson,
      });
      continue;
    }

    if (existing.status === "auto_resolved") {
      update.push({
        id: existing.id,
        data: { detailJson, lastSeenAt: now, status: "open", resolvedAt: null },
      });
      continue;
    }

    update.push({ id: existing.id, data: { detailJson, lastSeenAt: now } });
  }

  const autoResolve = stored
    .filter((row) => row.status === "open" && !seen.has(discrepancyKey(row)))
    .map((row) => row.id);

  return { create, update, autoResolve };
}
