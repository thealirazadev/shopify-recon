import { describe, expect, it } from "vitest";

import { actionForTopic, payloadMatchesShop, scopeFromPayload } from "./webhook-topics";

describe("actionForTopic", () => {
  it("maps each lifecycle and compliance topic to its action", () => {
    expect(actionForTopic("APP_UNINSTALLED")).toBe("uninstall");
    expect(actionForTopic("APP_SCOPES_UPDATE")).toBe("update-scope");
    expect(actionForTopic("CUSTOMERS_DATA_REQUEST")).toBe("acknowledge-data-request");
    expect(actionForTopic("CUSTOMERS_REDACT")).toBe("acknowledge-customer-redact");
    expect(actionForTopic("SHOP_REDACT")).toBe("shop-redact");
  });

  it("treats any payout topic spelling as a sync trigger", () => {
    expect(actionForTopic("PAYOUTS_CREATE")).toBe("sync-trigger");
    expect(actionForTopic("shopify_payments/payouts/update")).toBe("sync-trigger");
  });

  it("leaves other topics unhandled, including near misses on known ones", () => {
    expect(actionForTopic("ORDERS_CREATE")).toBe("unhandled");
    expect(actionForTopic("app_uninstalled")).toBe("unhandled");
    expect(actionForTopic("")).toBe("unhandled");
  });
});

const SHOP = "recon-test.myshopify.com";

describe("payloadMatchesShop", () => {
  it("requires the signed uninstall body to name the header's shop", () => {
    expect(payloadMatchesShop("uninstall", { myshopify_domain: SHOP }, SHOP)).toBe(true);
    expect(
      payloadMatchesShop("uninstall", { myshopify_domain: "Recon-Test.myshopify.com " }, SHOP),
    ).toBe(true);
    expect(payloadMatchesShop("uninstall", { myshopify_domain: "other.myshopify.com" }, SHOP)).toBe(
      false,
    );
    expect(payloadMatchesShop("uninstall", {}, SHOP)).toBe(false);
  });

  it("requires the signed shop/redact body to name the header's shop", () => {
    expect(payloadMatchesShop("shop-redact", { shop_domain: SHOP }, SHOP)).toBe(true);
    expect(payloadMatchesShop("shop-redact", { shop_domain: "other.myshopify.com" }, SHOP)).toBe(
      false,
    );
    expect(payloadMatchesShop("shop-redact", { myshopify_domain: SHOP }, SHOP)).toBe(false);
    expect(payloadMatchesShop("shop-redact", null, SHOP)).toBe(false);
    expect(payloadMatchesShop("shop-redact", [SHOP], SHOP)).toBe(false);
  });

  it("does not check topics that delete nothing", () => {
    expect(payloadMatchesShop("sync-trigger", {}, SHOP)).toBe(true);
    expect(payloadMatchesShop("update-scope", null, SHOP)).toBe(true);
  });
});

describe("scopeFromPayload", () => {
  it("joins the current scope list", () => {
    expect(
      scopeFromPayload({
        previous: [],
        current: ["read_orders", " read_shopify_payments_payouts "],
      }),
    ).toBe("read_orders,read_shopify_payments_payouts");
  });

  it("returns null for a payload without a string list", () => {
    expect(scopeFromPayload({})).toBeNull();
    expect(scopeFromPayload({ current: "read_orders" })).toBeNull();
    expect(scopeFromPayload({ current: ["read_orders", 7] })).toBeNull();
    expect(scopeFromPayload(null)).toBeNull();
  });
});
