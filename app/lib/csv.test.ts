import { describe, expect, it } from "vitest";

import {
  journalRows,
  parseExportRange,
  payoutReferences,
  skippedTrailer,
  toCsv,
  UnbalancedJournalError,
} from "./csv.server";

// The contract's example: 1608.00 gross, 47.10 fees, 110.00 refunds, 1450.90 deposited.
const PAYOUT = {
  id: "p1",
  payoutDate: "2026-07-24",
  status: "paid",
  currency: "USD",
  netMinor: 145_090n,
  computedGrossMinor: 160_800n,
  computedFeesMinor: 4_710n,
  computedRefundsMinor: -11_000n,
  computedAdjustmentsMinor: 0n,
  varianceMinor: 0n,
};

function range(query: string) {
  return parseExportRange(new URLSearchParams(query));
}

describe("journalRows", () => {
  it("books the contract's example", () => {
    expect(toCsv(journalRows(PAYOUT, "PO-2026-07-24-1"))).toBe(
      [
        "payout_date,payout_reference,account,description,debit,credit,currency",
        "2026-07-24,PO-2026-07-24-1,Shopify Clearing,Gross sales,,1608.00,USD",
        "2026-07-24,PO-2026-07-24-1,Payment Processing Fees,Shopify Payments fees,47.10,,USD",
        "2026-07-24,PO-2026-07-24-1,Refunds,Customer refunds,110.00,,USD",
        "2026-07-24,PO-2026-07-24-1,Bank,Payout deposit,1450.90,,USD",
        "",
      ].join("\r\n"),
    );
  });

  it("puts a negative adjustment on the debit side and a positive one on the credit side", () => {
    const debit = journalRows(
      { ...PAYOUT, computedAdjustmentsMinor: -500n, netMinor: 144_590n },
      "R",
    ).find((row) => row[2] === "Shopify Adjustments");
    const credit = journalRows(
      { ...PAYOUT, computedAdjustmentsMinor: 500n, netMinor: 145_590n },
      "R",
    ).find((row) => row[2] === "Shopify Adjustments");

    expect(debit?.slice(4, 6)).toEqual(["5.00", ""]);
    expect(credit?.slice(4, 6)).toEqual(["", "5.00"]);
  });

  it("books the reported deposit and keeps a variance on its own row", () => {
    // Lines add up to 1450.90 but Shopify deposited 1450.20.
    const rows = journalRows({ ...PAYOUT, netMinor: 145_020n, varianceMinor: 70n }, "R");

    expect(rows.find((row) => row[2] === "Bank")?.[4]).toBe("1450.20");
    expect(rows.find((row) => row[2] === "Reconciliation Variance")?.slice(4, 6)).toEqual([
      "0.70",
      "",
    ]);
  });

  it("renders zero-decimal currencies without a decimal point", () => {
    const rows = journalRows(
      {
        ...PAYOUT,
        currency: "JPY",
        netMinor: 9_700n,
        computedGrossMinor: 10_000n,
        computedFeesMinor: 300n,
        computedRefundsMinor: 0n,
      },
      "R",
    );

    expect(rows.map((row) => row[4] || row[5])).toEqual(["10000", "300", "9700"]);
  });

  it("produces no rows for a failed or canceled payout", () => {
    expect(journalRows({ ...PAYOUT, status: "failed" }, "R")).toEqual([]);
    expect(journalRows({ ...PAYOUT, status: "canceled" }, "R")).toEqual([]);
  });

  it("refuses a set that does not balance", () => {
    // A line whose net is not amount minus fee leaves the breakdown 0.10 short of the deposit.
    expect(() => journalRows({ ...PAYOUT, computedFeesMinor: 4_720n }, "R")).toThrow(
      UnbalancedJournalError,
    );
  });

  it("refuses a payout with no computed totals", () => {
    expect(() => journalRows({ ...PAYOUT, computedGrossMinor: null }, "R")).toThrow();
  });
});

describe("toCsv", () => {
  it("guards cells a spreadsheet would run as a formula", () => {
    const csv = toCsv([["=SUM(A1)", "+1", "-1", "@x", "plain", "a,b", 'say "hi"']]);
    expect(csv.split("\r\n")[1]).toBe(`'=SUM(A1),'+1,'-1,'@x,plain,"a,b","say ""hi"""`);
  });

  it("appends the trailer only when payouts were skipped", () => {
    expect(skippedTrailer(0)).toBeUndefined();
    expect(toCsv([], skippedTrailer(2)).trimEnd().split("\r\n").at(-1)).toBe(
      "# skipped 2 pending payouts",
    );
  });
});

describe("payoutReferences", () => {
  it("numbers payouts within each date", () => {
    const references = payoutReferences([
      { id: "a", payoutDate: "2026-07-24" },
      { id: "b", payoutDate: "2026-07-24" },
      { id: "c", payoutDate: "2026-07-25" },
    ]);

    expect([...references.values()]).toEqual([
      "PO-2026-07-24-1",
      "PO-2026-07-24-2",
      "PO-2026-07-25-1",
    ]);
  });
});

describe("parseExportRange", () => {
  it("accepts an ordered range up to 366 days", () => {
    expect(range("from=2026-01-01&to=2026-01-01")).toEqual({
      ok: true,
      from: "2026-01-01",
      to: "2026-01-01",
    });
    expect(range("from=2028-01-01&to=2028-12-31").ok).toBe(true);
  });

  it("rejects missing, malformed, reversed or oversized ranges", () => {
    expect(range("from=2026-01-01").ok).toBe(false);
    expect(range("from=2026-02-30&to=2026-03-01").ok).toBe(false);
    expect(range("from=2026-03-01&to=2026-02-01").ok).toBe(false);
    expect(range("from=2026-01-01&to=2027-01-02").ok).toBe(false);
  });
});
