import { describe, expect, it } from "vitest";

import { bpsToPercent, displayValue, parseSettings, percentToBps, storedValue } from "./settings";

const valid = {
  feePercentBps: "290",
  feeFixedMinor: "30",
  feeToleranceBps: "50",
  agingWindowDays: "7",
};

function parse(overrides: Partial<Record<keyof typeof valid, string>>, currency = "USD") {
  const values: Record<string, string> = { ...valid, ...overrides };
  return parseSettings((name) => values[name], currency);
}

describe("percent conversions", () => {
  it("round-trips basis points through the displayed percentage", () => {
    for (const bps of [0, 5, 50, 290, 1999, 2000]) {
      expect(percentToBps(bpsToPercent(bps))).toBe(bps);
    }
  });

  it("accepts whole and one-decimal percentages", () => {
    expect(percentToBps("3")).toBe(300);
    expect(percentToBps("2.9")).toBe(290);
    expect(percentToBps(" 0.05 ")).toBe(5);
  });

  it("rejects more than two decimals, signs, and non-numbers", () => {
    for (const text of ["2.905", "-1", "1e2", "", "abc", "2."]) {
      expect(percentToBps(text)).toBeNull();
    }
  });
});

describe("display and stored values", () => {
  it("shows each field in its own unit", () => {
    expect(displayValue("feePercentBps", 290, "USD")).toBe("2.90");
    expect(displayValue("feeFixedMinor", 30, "USD")).toBe("0.30");
    expect(displayValue("feeFixedMinor", 30, "JPY")).toBe("30");
    expect(displayValue("agingWindowDays", 7, "USD")).toBe("7");
  });

  it("converts what the operator typed back to integers", () => {
    expect(storedValue("feePercentBps", "2.9", "USD")).toBe(290);
    expect(storedValue("feeFixedMinor", "0.3", "USD")).toBe(30);
    expect(storedValue("feeFixedMinor", "30", "JPY")).toBe(30);
    expect(storedValue("agingWindowDays", "14", "USD")).toBe(14);
  });

  it("returns null for text it cannot convert", () => {
    expect(storedValue("feeFixedMinor", "0.305", "USD")).toBeNull();
    expect(storedValue("feeFixedMinor", "-1", "USD")).toBeNull();
    expect(storedValue("agingWindowDays", "7.5", "USD")).toBeNull();
  });
});

describe("parseSettings", () => {
  it("accepts the defaults and both ends of every range", () => {
    expect(parse({})).toEqual({
      ok: true,
      settings: { feePercentBps: 290, feeFixedMinor: 30, feeToleranceBps: 50, agingWindowDays: 7 },
    });
    expect(
      parse({ feePercentBps: "0", feeFixedMinor: "0", feeToleranceBps: "0", agingWindowDays: "1" })
        .ok,
    ).toBe(true);
    expect(
      parse({
        feePercentBps: "2000",
        feeFixedMinor: "10000",
        feeToleranceBps: "500",
        agingWindowDays: "90",
      }).ok,
    ).toBe(true);
  });

  it("names the first invalid field in operator units", () => {
    expect(parse({ feePercentBps: "2001" })).toEqual({
      ok: false,
      field: "feePercentBps",
      message: "Expected fee percent must be between 0.00% and 20.00%, with at most two decimals.",
    });
    expect(parse({ feeFixedMinor: "10001" })).toMatchObject({
      field: "feeFixedMinor",
      message: "Fixed fee must be between 0.00 and 100.00 USD.",
    });
    expect(parse({ agingWindowDays: "0" })).toMatchObject({
      field: "agingWindowDays",
      message: "Aging window must be between 1 and 90 days.",
    });
  });

  it("rejects decimals, blanks, and missing fields", () => {
    expect(parse({ feeToleranceBps: "50.5" })).toMatchObject({
      ok: false,
      field: "feeToleranceBps",
    });
    expect(parse({ agingWindowDays: "" })).toMatchObject({ ok: false, field: "agingWindowDays" });
    expect(parseSettings(() => null, "USD")).toMatchObject({ ok: false, field: "feePercentBps" });
  });
});
