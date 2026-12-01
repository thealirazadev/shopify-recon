import { describe, expect, it } from "vitest";

import type { Anomaly } from "./anomalies";
import type { StoredDiscrepancy } from "./discrepancies";
import { detailJsonOf, planDiscrepancies } from "./discrepancies";

const NOW = new Date("2026-08-02T03:00:00Z");

function anomaly(subjectId: string, detail: Record<string, string> = { summary: "x" }): Anomaly {
  return { type: "payout_variance", subjectType: "payout", subjectId, detail };
}

function stored(id: string, subjectId: string, status: string): StoredDiscrepancy {
  return {
    id,
    type: "payout_variance",
    subjectType: "payout",
    subjectId,
    status,
    detailJson: "{}",
  };
}

describe("planDiscrepancies", () => {
  it("creates a row for a finding with no stored counterpart", () => {
    const plan = planDiscrepancies([], [anomaly("p1", { beta: "2", alpha: "1" })], NOW);

    expect(plan.create).toEqual([
      {
        type: "payout_variance",
        subjectType: "payout",
        subjectId: "p1",
        detailJson: '{"alpha":"1","beta":"2"}',
      },
    ]);
    expect(plan.update).toEqual([]);
    expect(plan.autoResolve).toEqual([]);
  });

  it("refreshes an open row that still reproduces", () => {
    const plan = planDiscrepancies([stored("d1", "p1", "open")], [anomaly("p1")], NOW);

    expect(plan.create).toEqual([]);
    expect(plan.update).toEqual([
      { id: "d1", data: { detailJson: '{"summary":"x"}', lastSeenAt: NOW } },
    ]);
    expect(plan.autoResolve).toEqual([]);
  });

  it("reopens an auto-resolved row whose condition came back", () => {
    const plan = planDiscrepancies([stored("d1", "p1", "auto_resolved")], [anomaly("p1")], NOW);

    expect(plan.update).toEqual([
      {
        id: "d1",
        data: { detailJson: '{"summary":"x"}', lastSeenAt: NOW, status: "open", resolvedAt: null },
      },
    ]);
  });

  it("keeps a manual resolution while still recording the sighting", () => {
    const plan = planDiscrepancies([stored("d1", "p1", "resolved")], [anomaly("p1")], NOW);

    expect(plan.update).toEqual([
      { id: "d1", data: { detailJson: '{"summary":"x"}', lastSeenAt: NOW } },
    ]);
    expect(plan.autoResolve).toEqual([]);
  });

  it("auto-resolves only open rows that stopped reproducing", () => {
    const plan = planDiscrepancies(
      [
        stored("d1", "p1", "open"),
        stored("d2", "p2", "resolved"),
        stored("d3", "p3", "auto_resolved"),
      ],
      [],
      NOW,
    );

    expect(plan.autoResolve).toEqual(["d1"]);
    expect(plan.create).toEqual([]);
    expect(plan.update).toEqual([]);
  });

  it("keys on type and subject together", () => {
    const fee: Anomaly = {
      type: "fee_anomaly",
      subjectType: "balance_transaction",
      subjectId: "p1",
      detail: {},
    };
    const plan = planDiscrepancies([stored("d1", "p1", "open")], [fee], NOW);

    expect(plan.create).toHaveLength(1);
    expect(plan.autoResolve).toEqual(["d1"]);
  });

  it("collapses a finding reported twice into one write", () => {
    const plan = planDiscrepancies([], [anomaly("p1"), anomaly("p1")], NOW);

    expect(plan.create).toHaveLength(1);
  });

  it("is deterministic in detail key order", () => {
    expect(detailJsonOf({ zulu: "1", alpha: "2" })).toBe(detailJsonOf({ alpha: "2", zulu: "1" }));
  });
});
