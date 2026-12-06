import { describe, expect, it } from "vitest";

import { isShopDate } from "./dates";
import { parsePayoutFilters, payoutSummary, payoutWhere } from "./payout-list";

const SHOP = "demo.myshopify.com";

function where(query: string) {
  return payoutWhere(SHOP, parsePayoutFilters(new URLSearchParams(query)));
}

const ROW = {
  id: "p1",
  payoutDate: "2026-07-24",
  status: "paid",
  reconStatus: "variance",
  currency: "USD",
  netMinor: 145020n,
  computedGrossMinor: 160800n,
  computedFeesMinor: -4710n,
  computedRefundsMinor: -11000n,
  computedAdjustmentsMinor: 0n,
  computedNetMinor: 145090n,
  varianceMinor: 70n,
  transactionsSyncedAt: new Date("2026-07-25T02:11:04Z"),
};

describe("isShopDate", () => {
  it("accepts real dates only", () => {
    expect(isShopDate("2026-02-28")).toBe(true);
    expect(isShopDate("2026-02-30")).toBe(false);
    expect(isShopDate("26-2-1")).toBe(false);
  });
});

describe("payoutWhere", () => {
  it("scopes to the shop with no filters", () => {
    expect(where("")).toEqual({ shop: SHOP });
  });

  it("combines status and an inclusive shop-local date range", () => {
    expect(where("reconStatus=variance&from=2026-07-01&to=2026-07-31")).toEqual({
      shop: SHOP,
      reconStatus: "variance",
      payoutDate: { gte: "2026-07-01", lte: "2026-07-31" },
    });
    expect(where("to=2026-07-31")).toEqual({ shop: SHOP, payoutDate: { lte: "2026-07-31" } });
  });

  it("matches nothing for a nonsense status or date", () => {
    for (const query of ["reconStatus=lost", "from=yesterday", "to=2026-13-01"]) {
      expect(where(query)).toEqual({ shop: SHOP, id: { in: [] } });
    }
  });

  it("reads the page, defaulting to the first", () => {
    expect(parsePayoutFilters(new URLSearchParams("page=3")).page).toBe(3);
    expect(parsePayoutFilters(new URLSearchParams("page=-2")).page).toBe(1);
    expect(parsePayoutFilters(new URLSearchParams("page=x")).page).toBe(1);
  });
});

describe("payoutSummary", () => {
  it("formats every amount as a decimal string", () => {
    expect(payoutSummary(ROW)).toEqual({
      id: "p1",
      payoutDate: "2026-07-24",
      status: "paid",
      reconStatus: "variance",
      currency: "USD",
      net: "1450.20",
      computed: {
        gross: "1608.00",
        fees: "-47.10",
        refunds: "-110.00",
        adjustments: "0.00",
        net: "1450.90",
      },
      variance: "0.70",
      transactionsSyncedAt: "2026-07-25T02:11:04.000Z",
    });
  });

  it("leaves computed values and variance null while pending", () => {
    expect(payoutSummary({ ...ROW, reconStatus: "pending" })).toMatchObject({
      computed: null,
      variance: null,
    });
    expect(payoutSummary({ ...ROW, computedNetMinor: null })).toMatchObject({ computed: null });
  });
});
