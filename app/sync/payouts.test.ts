import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { payoutTransactionsQuery } from "./payouts.server";

// How one payout's balance transaction set is scoped: the search filter sent to
// Shopify, the payout's own transfer line, lines Shopify attributes elsewhere,
// and local lines a complete refetch no longer contains. Real SQLite per test,
// stubbed GraphQL executor.

const SHOP = "scope-test.myshopify.com";
const workDir = mkdtempSync(join(tmpdir(), "shopify-recon-scope-"));
const templateFile = join(workDir, "template.sqlite");

let dbCount = 0;
let db: PrismaClient;

beforeAll(() => {
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: `file:${templateFile}` },
    stdio: "pipe",
  });
}, 180_000);

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

afterEach(async () => {
  await db?.$disconnect();
});

async function freshEngine() {
  dbCount += 1;

  const file = join(workDir, `test-${dbCount}.sqlite`);

  copyFileSync(templateFile, file);
  process.env.DATABASE_URL = `file:${file}`;
  delete (globalThis as { prismaGlobal?: unknown }).prismaGlobal;
  vi.resetModules();

  const dbModule = await import("~/db.server");
  const runModule = await import("./run.server");

  db = dbModule.default;

  return runModule;
}

type Engine = Awaited<ReturnType<typeof freshEngine>>;
type Variables = Record<string, unknown>;

const noSleep = async () => {};

function money(amount: string) {
  return { amount, currencyCode: "USD" };
}

function ok(data: unknown) {
  return {
    data,
    extensions: {
      cost: {
        requestedQueryCost: 20,
        actualQueryCost: 20,
        throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 900, restoreRate: 50 },
      },
    },
  };
}

const PAYOUT_GID = "gid://shopify/ShopifyPaymentsPayout/9001";
const OTHER_PAYOUT_GID = "gid://shopify/ShopifyPaymentsPayout/9002";

const PAYOUT = {
  id: PAYOUT_GID,
  issuedAt: "2026-07-24T13:00:00Z",
  status: "PAID",
  net: money("98.00"),
  summary: { chargesGross: money("100.00"), chargesFee: money("3.20") },
};

function line(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `gid://shopify/ShopifyPaymentsBalanceTransaction/${id}`,
    type: "CHARGE",
    transactionDate: "2026-07-23T14:00:00Z",
    amount: money("100.00"),
    fee: money("3.20"),
    net: money("96.80"),
    sourceId: id,
    sourceType: "CHARGE",
    sourceOrderTransactionId: id,
    associatedOrder: null,
    associatedPayout: { id: PAYOUT_GID, status: "PAID" },
    ...overrides,
  };
}

const CHARGE = line("1001");

// A failed earlier payout's funds coming back: a transfer-family line that
// belongs in this payout even though its source is a payout.
const RETURNED_FUNDS = line("1002", {
  type: "TRANSFER_FAILURE",
  amount: money("1.20"),
  fee: money("0.00"),
  net: money("1.20"),
  sourceId: "8800",
  sourceType: "TRANSFER",
  sourceOrderTransactionId: null,
});

// The deposit itself, as Shopify lists it inside the payout's own set.
const OWN_TRANSFER = line("1003", {
  type: "TRANSFER",
  amount: money("-98.00"),
  fee: money("0.00"),
  net: money("-98.00"),
  sourceId: "9001",
  sourceType: "TRANSFER",
  sourceOrderTransactionId: null,
});

const ELSEWHERE = line("1004", { associatedPayout: { id: OTHER_PAYOUT_GID, status: "PAID" } });

function makeStub(pages: unknown[][]) {
  const calls: { operation: string; variables: Variables }[] = [];
  let transactionsCalls = 0;

  const execute = async (query: string, variables: Variables = {}) => {
    const operation = /query (\w+)/.exec(query)?.[1] ?? "unknown";

    calls.push({ operation, variables });

    switch (operation) {
      case "ShopInfo":
        return ok({
          shop: { myshopifyDomain: SHOP, ianaTimezone: "UTC", currencyCode: "USD" },
        });
      case "PayoutsPage":
        return ok({
          shopifyPaymentsAccount: {
            payouts: {
              edges: [{ node: PAYOUT }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      case "PayoutTransactionsPage": {
        const index = Math.min(transactionsCalls, pages.length - 1);

        transactionsCalls += 1;

        return ok({
          shopifyPaymentsAccount: {
            balanceTransactions: {
              edges: pages[index].map((node) => ({ node })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      case "OrdersDelta":
        return ok({
          orders: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
        });
      case "OrderById":
        return ok({ node: null });
      default:
        throw new Error(`no stub for operation ${operation}`);
    }
  };

  return { execute, calls };
}

async function run(engine: Engine, execute: ReturnType<typeof makeStub>["execute"]) {
  const runId = await engine.claimRun(SHOP, "manual");

  if (!runId) {
    throw new Error("expected to claim the sync slot");
  }

  await engine.executeRun(execute, SHOP, runId, { sleep: noSleep });

  const syncRun = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

  expect(syncRun.error).toBeNull();
  expect(syncRun.status).toBe("completed");
}

async function storedGids(): Promise<string[]> {
  const rows = await db.balanceTransaction.findMany({
    where: { shop: SHOP },
    orderBy: { shopifyGid: "asc" },
    select: { shopifyGid: true },
  });

  return rows.map((row) => row.shopifyGid);
}

describe("payoutTransactionsQuery", () => {
  it("uses the filter the balance transaction connection defines", () => {
    expect(payoutTransactionsQuery("9001")).toBe("payments_transfer_id:9001");
  });
});

describe("payout transaction scope", () => {
  it("requests each payout's set with payments_transfer_id", async () => {
    const engine = await freshEngine();
    const stub = makeStub([[CHARGE]]);

    await run(engine, stub.execute);

    const requests = stub.calls.filter((call) => call.operation === "PayoutTransactionsPage");

    expect(requests).toHaveLength(1);
    expect(requests[0].variables.query).toBe("payments_transfer_id:9001");
  });

  it("leaves out the payout's own transfer line and keeps returned funds", async () => {
    const engine = await freshEngine();

    await run(engine, makeStub([[CHARGE, RETURNED_FUNDS, OWN_TRANSFER]]).execute);

    expect(await storedGids()).toStrictEqual([CHARGE.id, RETURNED_FUNDS.id]);

    const lines = await db.balanceTransaction.findMany({ where: { shop: SHOP } });
    const net = lines.reduce((sum, row) => sum + row.netMinor, 0n);
    const payout = await db.payout.findFirstOrThrow({ where: { shop: SHOP } });

    // Without the transfer line the set adds up to the deposit.
    expect(net).toBe(payout.netMinor);
  });

  it("never stores a line Shopify attributes to another payout", async () => {
    const engine = await freshEngine();

    await run(engine, makeStub([[CHARGE, ELSEWHERE]]).execute);

    expect(await storedGids()).toStrictEqual([CHARGE.id]);
  });

  it("drops local lines a complete refetch no longer returns", async () => {
    const engine = await freshEngine();

    // The first run stores the deposit line too, the way a set read before
    // this fix would have been stored; the second run is a refetch after the
    // completeness stamp was cleared.
    await run(engine, makeStub([[CHARGE, RETURNED_FUNDS]]).execute);

    const payout = await db.payout.findFirstOrThrow({ where: { shop: SHOP } });

    await db.balanceTransaction.create({
      data: {
        shop: SHOP,
        shopifyGid: OWN_TRANSFER.id,
        payoutId: payout.id,
        type: "transfer",
        currency: "USD",
        transactionDate: new Date("2026-07-24T13:00:00Z"),
        amountMinor: -9800n,
        feeMinor: 0n,
        netMinor: -9800n,
      },
    });
    await db.payout.update({ where: { id: payout.id }, data: { transactionsSyncedAt: null } });

    await run(engine, makeStub([[CHARGE]]).execute);

    expect(await storedGids()).toStrictEqual([CHARGE.id]);

    const refreshed = await db.payout.findUniqueOrThrow({ where: { id: payout.id } });

    expect(refreshed.transactionsSyncedAt).not.toBeNull();
  });

  it("changes nothing when an unchanged set is synced again", async () => {
    const engine = await freshEngine();
    const stub = makeStub([[CHARGE, RETURNED_FUNDS, OWN_TRANSFER]]);

    await run(engine, stub.execute);

    const before = await db.balanceTransaction.findMany({ orderBy: { id: "asc" } });

    await db.payout.updateMany({ data: { transactionsSyncedAt: null } });
    await run(engine, stub.execute);

    const after = await db.balanceTransaction.findMany({ orderBy: { id: "asc" } });

    expect(after).toStrictEqual(before);
  });
});
