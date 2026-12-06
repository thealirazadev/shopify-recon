import { describe, expect, it } from "vitest";

import {
  detailRows,
  NOTE_MAX_LENGTH,
  parseQueueAction,
  planQueueUpdate,
  subjectLabel,
} from "./discrepancy-queue";

const NOW = new Date("2026-07-26T02:10:00Z");

function parse(values: Record<string, string>) {
  return parseQueueAction((name) => values[name] ?? null);
}

describe("parseQueueAction", () => {
  it("rejects unknown intents and a missing id", () => {
    expect(parse({ intent: "delete", discrepancyId: "d1" })).toEqual({
      ok: false,
      message: "Unknown action.",
    });
    expect(parse({ intent: "resolve" })).toEqual({ ok: false, message: "Choose a discrepancy." });
  });

  it("caps the note length", () => {
    const note = "x".repeat(NOTE_MAX_LENGTH + 1);

    expect(parse({ intent: "annotate", discrepancyId: "d1", note })).toMatchObject({ ok: false });
    expect(
      parse({ intent: "annotate", discrepancyId: "d1", note: "x".repeat(NOTE_MAX_LENGTH) }),
    ).toMatchObject({ ok: true });
  });

  it("keeps the note on a resolve without one and clears it on an empty annotate", () => {
    expect(parse({ intent: "resolve", discrepancyId: "d1", note: "  " })).toMatchObject({
      action: { note: undefined },
    });
    expect(parse({ intent: "resolve", discrepancyId: "d1", note: " bank fee " })).toMatchObject({
      action: { note: "bank fee" },
    });
    expect(parse({ intent: "annotate", discrepancyId: "d1", note: "" })).toMatchObject({
      action: { note: null },
    });
    expect(parse({ intent: "reopen", discrepancyId: "d1", note: "ignored" })).toMatchObject({
      action: { note: undefined },
    });
  });
});

describe("planQueueUpdate", () => {
  it("resolves only open or auto-resolved rows and stamps the time", () => {
    expect(planQueueUpdate({ intent: "resolve", discrepancyId: "d1", note: "ok" }, NOW)).toEqual({
      from: ["open", "auto_resolved"],
      data: { status: "resolved", resolvedAt: NOW, note: "ok" },
    });
  });

  it("reopens only closed rows and clears the resolution time", () => {
    expect(
      planQueueUpdate({ intent: "reopen", discrepancyId: "d1", note: undefined }, NOW),
    ).toEqual({
      from: ["resolved", "auto_resolved"],
      data: { status: "open", resolvedAt: null },
    });
  });

  it("annotates from any status without touching it", () => {
    expect(planQueueUpdate({ intent: "annotate", discrepancyId: "d1", note: null }, NOW)).toEqual({
      from: null,
      data: { note: null },
    });
  });
});

describe("subjectLabel", () => {
  it("names the payout or the order behind a line", () => {
    expect(subjectLabel("payout", { payoutDate: "2026-07-24" })).toBe("Payout 2026-07-24");
    expect(subjectLabel("balance_transaction", { orderName: "#1042", lineType: "charge" })).toBe(
      "#1042 charge",
    );
    expect(subjectLabel("order_transaction", { orderName: "#1043", transactionKind: "sale" })).toBe(
      "#1043 sale",
    );
  });

  it("falls back when the order or the row is unknown", () => {
    expect(
      subjectLabel("balance_transaction", { payoutDate: "2026-07-24", lineType: "adjustment" }),
    ).toBe("adjustment in payout 2026-07-24");
    expect(subjectLabel("balance_transaction", undefined)).toBe("transaction");
  });
});

describe("detailRows", () => {
  it("lists every value but the summary, formatting minor units", () => {
    expect(
      detailRows(
        { summary: "Fee outside band", expectedFeeMinor: "146", actualFeeMinor: "490" },
        "USD",
      ),
    ).toEqual([
      { label: "Expected fee", value: "1.46 USD" },
      { label: "Actual fee", value: "4.90 USD" },
    ]);
  });

  it("uses the line currency when the detail names one", () => {
    expect(
      detailRows({ lineCurrency: "JPY", payoutCurrency: "USD", amountMinor: "500" }, "USD"),
    ).toContainEqual({ label: "Amount", value: "500 JPY" });
  });

  it("leaves non-amount values as stored", () => {
    expect(detailRows({ agingWindowDays: "7", matchReason: "source_missing" }, "USD")).toEqual([
      { label: "Aging window days", value: "7" },
      { label: "Match reason", value: "source_missing" },
    ]);
  });
});
