import { describe, expect, it } from "vitest";

import {
  lineSummary,
  lineWhere,
  orderAdminUrl,
  parseLineFilters,
  reportedBreakdown,
} from "./payout-detail";

const SHOP = "demo.myshopify.com";

function where(query: string) {
  return lineWhere(SHOP, "p1", parseLineFilters(new URLSearchParams(query)));
}

const LINE = {
  id: "bt1",
  type: "charge",
  currency: "USD",
  transactionDate: new Date("2026-07-23T14:02:11Z"),
  amountMinor: 4000n,
  feeMinor: 146n,
  netMinor: 3854n,
  associatedOrderGid: "gid://shopify/Order/5001",
  matchState: "matched",
  matchTargetType: "order_transaction",
  matchReason: null,
};

const NAMES = new Map([["gid://shopify/Order/5001", "#1042"]]);

describe("parseLineFilters", () => {
  it("defaults to every line on page 1", () => {
    expect(parseLineFilters(new URLSearchParams(""))).toEqual({ matchState: null, page: 1 });
  });

  it("clamps a bad page to 1", () => {
    expect(parseLineFilters(new URLSearchParams("page=-3")).page).toBe(1);
    expect(parseLineFilters(new URLSearchParams("page=x")).page).toBe(1);
  });
});

describe("lineWhere", () => {
  it("scopes every query to the shop and payout", () => {
    expect(where("")).toEqual({ shop: SHOP, payoutId: "p1" });
  });

  it("narrows by match state", () => {
    expect(where("matchState=partial")).toEqual({
      shop: SHOP,
      payoutId: "p1",
      matchState: "partial",
    });
  });

  it("returns nothing for a state that cannot exist", () => {
    expect(where("matchState=bogus")).toEqual({ shop: SHOP, payoutId: "p1", id: { in: [] } });
  });
});

describe("reportedBreakdown", () => {
  it("formats Shopify's figures and sums the three fee lines", () => {
    const summary = JSON.stringify({
      chargesGross: "160800",
      chargesFee: "4810",
      refundsGross: "-11000",
      refundsFee: "-100",
      adjustmentsGross: "0",
    });

    expect(reportedBreakdown(summary, 145020n, "USD")).toEqual({
      gross: "1608.00",
      fees: "47.10",
      refunds: "-110.00",
      adjustments: "0.00",
      net: "1450.20",
    });
  });

  it("leaves out what Shopify did not report", () => {
    expect(reportedBreakdown("{}", 500n, "JPY")).toEqual({
      gross: null,
      fees: null,
      refunds: null,
      adjustments: null,
      net: "500",
    });
  });

  it("survives an unreadable summary", () => {
    expect(reportedBreakdown("not json", 100n, "USD").gross).toBeNull();
    expect(reportedBreakdown('{"chargesGross":"1.5"}', 100n, "USD").gross).toBeNull();
  });
});

describe("orderAdminUrl", () => {
  it("links an order GID to its admin page", () => {
    expect(orderAdminUrl("gid://shopify/Order/5001")).toBe("shopify://admin/orders/5001");
  });

  it("refuses anything else", () => {
    expect(orderAdminUrl("gid://shopify/Product/5001")).toBeNull();
    expect(orderAdminUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("lineSummary", () => {
  it("matches the contract shape", () => {
    expect(lineSummary(LINE, NAMES)).toEqual({
      id: "bt1",
      type: "charge",
      transactionDate: "2026-07-23T14:02:11.000Z",
      amount: "40.00",
      fee: "1.46",
      net: "38.54",
      currency: "USD",
      source: {
        kind: "order_transaction",
        orderName: "#1042",
        orderGid: "gid://shopify/Order/5001",
      },
      matchState: "matched",
      matchReason: null,
    });
  });

  it("labels an adjustment by its own type", () => {
    const line = {
      ...LINE,
      type: "reserve",
      associatedOrderGid: null,
      matchTargetType: "adjustment",
    };
    expect(lineSummary(line, NAMES).source).toEqual({ kind: "adjustment", label: "reserve" });
  });

  it("keeps the order when its name has not synced yet", () => {
    const line = { ...LINE, matchState: "partial", matchReason: "source_missing" };
    expect(lineSummary(line, new Map()).source).toEqual({
      kind: "order_transaction",
      orderName: null,
      orderGid: "gid://shopify/Order/5001",
    });
  });

  it("has no source when nothing resolved", () => {
    const line = {
      ...LINE,
      matchState: "unmatched",
      matchTargetType: null,
      matchReason: "no_source",
    };
    expect(lineSummary(line, NAMES).source).toBeNull();
  });
});
