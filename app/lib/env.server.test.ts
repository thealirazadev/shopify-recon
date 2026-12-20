import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REQUIRED = {
  SHOPIFY_API_KEY: "test-key",
  SHOPIFY_API_SECRET: "test-secret",
  SCOPES: "read_orders,read_shopify_payments_payouts",
  SHOPIFY_APP_URL: "https://example.test",
  DATABASE_URL: "file:./test.sqlite",
};

const NAMES = [...Object.keys(REQUIRED), "RECON_POLL_MINUTES"];

let saved: Record<string, string | undefined> = {};

// The module checks the environment when it is imported, so each case sets
// the variables first and then loads a fresh copy.
async function loadEnvModule() {
  vi.resetModules();

  return import("./env.server");
}

describe("assertRequiredEnv", () => {
  beforeEach(() => {
    saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
    Object.assign(process.env, REQUIRED);
    delete process.env.RECON_POLL_MINUTES;
  });

  afterEach(() => {
    for (const name of NAMES) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  });

  it("starts without RECON_POLL_MINUTES, which has a default", async () => {
    const { assertRequiredEnv } = await loadEnvModule();

    expect(() => assertRequiredEnv()).not.toThrow();
  });

  it("names every missing required variable", async () => {
    const { assertRequiredEnv } = await loadEnvModule();

    process.env.SHOPIFY_API_SECRET = "";
    delete process.env.DATABASE_URL;

    expect(() => assertRequiredEnv()).toThrow(
      "Missing required environment variable(s): SHOPIFY_API_SECRET, DATABASE_URL.",
    );
  });
});
