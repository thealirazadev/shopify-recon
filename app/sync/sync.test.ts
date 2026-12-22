import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { SyncTrigger } from "./run.server";

// The engine runs against a real SQLite file (fresh per test) and a stubbed
// GraphQL executor backed by fixture pages. No test ever reaches Shopify: the
// fixtures are shaped from docs/api-contracts.md, not recorded from a store.

const SHOP = "recon-test.myshopify.com";
const workDir = mkdtempSync(join(tmpdir(), "shopify-recon-"));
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

/** A fresh database file plus engine modules bound to it. */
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

async function claimOrThrow(engine: Engine, trigger: SyncTrigger): Promise<string> {
  const runId = await engine.claimRun(SHOP, trigger);

  if (!runId) {
    throw new Error("expected to claim the sync slot");
  }

  return runId;
}

const noSleep = async () => {};

function money(amount: string) {
  return { amount, currencyCode: "USD" };
}

function ok(data: unknown, currentlyAvailable = 900) {
  return {
    data,
    extensions: {
      cost: {
        requestedQueryCost: 20,
        actualQueryCost: 20,
        throttleStatus: { maximumAvailable: 1000, currentlyAvailable, restoreRate: 50 },
      },
    },
  };
}

const THROTTLED = {
  errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
  extensions: {
    cost: {
      requestedQueryCost: 20,
      actualQueryCost: null,
      throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 2, restoreRate: 50 },
    },
  },
};

const SHOP_INFO = {
  shop: { myshopifyDomain: SHOP, ianaTimezone: "America/New_York", currencyCode: "USD" },
};

const PAYOUT_PAID = {
  id: "gid://shopify/ShopifyPaymentsPayout/9001",
  issuedAt: "2026-07-24T13:00:00Z",
  status: "PAID",
  net: money("1450.90"),
  summary: {
    chargesGross: money("1608.00"),
    chargesFee: money("47.10"),
    refundsGross: money("-110.00"),
    refundsFee: money("0.00"),
    adjustmentsGross: money("0.00"),
    adjustmentsFee: money("0.00"),
  },
};

const PAYOUT_IN_TRANSIT = {
  id: "gid://shopify/ShopifyPaymentsPayout/9002",
  issuedAt: "2026-07-25T13:00:00Z",
  status: "IN_TRANSIT",
  net: money("200.00"),
  summary: { chargesGross: money("206.00"), chargesFee: money("6.00") },
};

const CHARGE_9001 = {
  id: "gid://shopify/ShopifyPaymentsBalanceTransaction/1001",
  type: "charge",
  transactionDate: "2026-07-23T14:02:11Z",
  amount: money("1608.00"),
  fee: money("47.10"),
  net: money("1560.90"),
  sourceId: "7001",
  sourceType: "charge",
  sourceOrderTransactionId: "7001",
  associatedOrder: { id: "gid://shopify/Order/5001", name: "#1001" },
};

const REFUND_9001 = {
  id: "gid://shopify/ShopifyPaymentsBalanceTransaction/1002",
  type: "refund",
  transactionDate: "2026-07-23T16:00:00Z",
  amount: money("-110.00"),
  fee: money("0.00"),
  net: money("-110.00"),
  sourceId: "7002",
  sourceType: "refund",
  sourceOrderTransactionId: "7002",
  associatedOrder: { id: "gid://shopify/Order/5001", name: "#1001" },
};

const CHARGE_9002 = {
  id: "gid://shopify/ShopifyPaymentsBalanceTransaction/1003",
  type: "charge",
  transactionDate: "2026-07-24T09:00:00Z",
  amount: money("206.00"),
  fee: money("6.00"),
  net: money("200.00"),
  sourceId: "7003",
  sourceType: "charge",
  sourceOrderTransactionId: "7003",
  associatedOrder: { id: "gid://shopify/Order/5999", name: "#1099" },
};

/** The in-transit payout once it settles, with the line it gained on the way. */
const SETTLED_9002 = { ...PAYOUT_IN_TRANSIT, status: "PAID" };

const LATE_ADJUSTMENT_9002 = {
  id: "gid://shopify/ShopifyPaymentsBalanceTransaction/1005",
  type: "adjustment",
  transactionDate: "2026-07-25T12:00:00Z",
  amount: money("-2.00"),
  fee: money("0.00"),
  net: money("-2.00"),
  sourceId: null,
  sourceType: null,
  sourceOrderTransactionId: null,
  associatedOrder: null,
};

const ORDER_5001 = {
  id: "gid://shopify/Order/5001",
  name: "#1001",
  processedAt: "2026-07-23T13:55:00Z",
  updatedAt: "2026-07-23T16:05:00Z",
  displayFinancialStatus: "PARTIALLY_REFUNDED",
  totalPriceSet: { shopMoney: money("1608.00") },
  transactions: [
    {
      id: "gid://shopify/OrderTransaction/7001",
      kind: "SALE",
      status: "SUCCESS",
      gateway: "shopify_payments",
      processedAt: "2026-07-23T13:55:00Z",
      amountSet: { shopMoney: money("1608.00") },
    },
    {
      id: "gid://shopify/OrderTransaction/7002",
      kind: "REFUND",
      status: "SUCCESS",
      gateway: "shopify_payments",
      processedAt: "2026-07-23T15:58:00Z",
      amountSet: { shopMoney: money("110.00") },
    },
  ],
  refunds: [
    {
      id: "gid://shopify/Refund/8001",
      createdAt: "2026-07-23T15:58:00Z",
      totalRefundedSet: { shopMoney: money("110.00") },
    },
  ],
};

const ORDER_5999 = {
  id: "gid://shopify/Order/5999",
  name: "#1099",
  processedAt: "2026-07-24T08:50:00Z",
  updatedAt: "2026-07-24T08:55:00Z",
  displayFinancialStatus: "PAID",
  totalPriceSet: { shopMoney: money("206.00") },
  transactions: [
    {
      id: "gid://shopify/OrderTransaction/7003",
      kind: "SALE",
      status: "SUCCESS",
      gateway: "shopify_payments",
      processedAt: "2026-07-24T08:50:00Z",
      amountSet: { shopMoney: money("206.00") },
    },
  ],
  refunds: [],
};

type Variables = Record<string, unknown>;
type Handler = (variables: Variables, query: string) => unknown;

/**
 * A fixture reduced to the fields its document actually selects. Shopify never
 * returns a field the query did not ask for, so neither does the stub: a query
 * that forgets a column must not be rescued by a generous fixture.
 */
function selectedFields(node: Record<string, unknown>, query: string): Record<string, unknown> {
  if (query.includes("summary")) {
    return node;
  }

  const projected = { ...node };

  delete projected.summary;

  return projected;
}

function transactionsPage(nodes: unknown[], endCursor: string | null = null) {
  return ok({
    shopifyPaymentsAccount: {
      balanceTransactions: {
        edges: nodes.map((node) => ({ node })),
        pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
      },
    },
  });
}

function payoutIdOf(variables: Variables): string {
  return String(variables.query ?? "").split(":")[1] ?? "";
}

function makeStub(overrides: Record<string, Handler> = {}) {
  const calls: { operation: string; variables: Variables }[] = [];
  const handlers: Record<string, Handler> = {
    ShopInfo: () => ok(SHOP_INFO),
    PayoutsPage: () =>
      ok({
        shopifyPaymentsAccount: {
          payouts: {
            edges: [{ node: PAYOUT_PAID }, { node: PAYOUT_IN_TRANSIT }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    PayoutById: (variables, query) =>
      ok({
        node: selectedFields(
          variables.id === PAYOUT_IN_TRANSIT.id ? PAYOUT_IN_TRANSIT : PAYOUT_PAID,
          query,
        ),
      }),
    PayoutTransactionsPage: (variables) =>
      payoutIdOf(variables) === "9001"
        ? transactionsPage([CHARGE_9001, REFUND_9001])
        : transactionsPage([CHARGE_9002]),
    OrdersDelta: () =>
      ok({
        orders: {
          edges: [{ node: ORDER_5001 }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      }),
    OrderById: (variables) => ok({ node: variables.id === ORDER_5999.id ? ORDER_5999 : null }),
    ...overrides,
  };

  const execute = async (query: string, variables: Variables = {}) => {
    const operation = /query (\w+)/.exec(query)?.[1] ?? "unknown";

    calls.push({ operation, variables });

    const handler = handlers[operation];

    if (!handler) {
      throw new Error(`no stub for operation ${operation}`);
    }

    return handler(variables, query);
  };

  return { execute, calls };
}

/** Every mirrored row, serialized, so a re-run can be compared byte for byte. */
async function snapshot(): Promise<string> {
  const order = { orderBy: { id: "asc" as const } };
  const [shops, payouts, transactions, orders, orderTransactions, refunds, cursors] =
    await Promise.all([
      db.shop.findMany(order),
      db.payout.findMany(order),
      db.balanceTransaction.findMany(order),
      db.order.findMany(order),
      db.orderTransaction.findMany(order),
      db.refund.findMany(order),
      db.syncCursor.findMany(order),
    ]);

  return JSON.stringify(
    { shops, payouts, transactions, orders, orderTransactions, refunds, cursors },
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
  );
}

describe("sync engine", () => {
  it("mirrors payouts, transactions, orders and refunds from fixture pages", async () => {
    const engine = await freshEngine();
    const stub = makeStub();
    const runId = await claimOrThrow(engine, "manual");

    await engine.executeRun(stub.execute, SHOP, runId, { sleep: noSleep });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

    expect(run.status).toBe("completed");
    expect(run.error).toBeNull();
    expect(run.payoutsSeen).toBe(2);
    expect(run.transactionsSeen).toBe(3);
    expect(run.ordersSeen).toBe(2);

    const payout = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_PAID.id },
    });

    expect(payout.legacyId).toBe("9001");
    expect(payout.status).toBe("paid");
    expect(payout.netMinor).toBe(145090n);
    // 13:00 UTC is 09:00 the same day in America/New_York.
    expect(payout.payoutDate).toBe("2026-07-24");
    expect(payout.transactionsSyncedAt).not.toBeNull();
    expect(JSON.parse(payout.summaryJson)).toStrictEqual({
      chargesGross: "160800",
      chargesFee: "4710",
      refundsGross: "-11000",
      refundsFee: "0",
      adjustmentsGross: "0",
      adjustmentsFee: "0",
    });

    const charge = await db.balanceTransaction.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: CHARGE_9001.id },
    });

    expect(charge.payoutId).toBe(payout.id);
    expect(charge.amountMinor).toBe(160800n);
    expect(charge.feeMinor).toBe(4710n);
    expect(charge.netMinor).toBe(156090n);
    // The legacy numeric source id is promoted to the gid the mirror joins on.
    expect(charge.sourceOrderTransactionId).toBe("gid://shopify/OrderTransaction/7001");
    expect(charge.associatedOrderGid).toBe("gid://shopify/Order/5001");
    // The reconciliation pass runs at the end of every successful sync.
    expect(charge.matchState).toBe("matched");

    const refundLine = await db.balanceTransaction.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: REFUND_9001.id },
    });

    expect(refundLine.amountMinor).toBe(-11000n);

    // Order 5999 is only reachable through the targeted fetch: no order page
    // ever returns it, but a payout line points at it.
    const fetched = await db.order.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: ORDER_5999.id },
    });

    expect(fetched.totalMinor).toBe(20600n);
    expect(fetched.financialStatus).toBe("paid");

    expect(await db.order.count()).toBe(2);
    expect(await db.orderTransaction.count()).toBe(3);
    expect(await db.refund.count()).toBe(1);

    const cursors = await db.syncCursor.findMany({ orderBy: { resource: "asc" } });

    expect(
      cursors.map((cursor) => [cursor.resource, cursor.watermark?.toISOString()]),
    ).toStrictEqual([
      ["orders", "2026-07-23T16:05:00.000Z"],
      ["payouts", "2026-07-25T13:00:00.000Z"],
    ]);
  });

  it("keeps the stored summary when a non-terminal payout is refreshed", async () => {
    const engine = await freshEngine();

    await engine.executeRun(makeStub().execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const refreshed = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_IN_TRANSIT.id },
    });

    // The in-transit payout is re-read by node lookup in the same run. That
    // lookup must carry the summary, or the refresh blanks a column the
    // payouts page already filled in.
    expect(JSON.parse(refreshed.summaryJson)).toStrictEqual({
      chargesGross: "20600",
      chargesFee: "600",
    });
  });

  it("refetches the transaction set of a payout that settled", async () => {
    const engine = await freshEngine();

    await engine.executeRun(makeStub().execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const settledStub = makeStub({
      PayoutsPage: () =>
        ok({
          shopifyPaymentsAccount: {
            payouts: {
              edges: [{ node: PAYOUT_PAID }, { node: SETTLED_9002 }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      PayoutTransactionsPage: (variables) =>
        payoutIdOf(variables) === "9001"
          ? transactionsPage([CHARGE_9001, REFUND_9001])
          : transactionsPage([CHARGE_9002, LATE_ADJUSTMENT_9002]),
    });

    await engine.executeRun(settledStub.execute, SHOP, await claimOrThrow(engine, "poll"), {
      sleep: noSleep,
    });

    const payout = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_IN_TRANSIT.id },
    });

    expect(payout.status).toBe("paid");
    // Lines are still added while a payout settles, so a status change has to
    // re-open the set: the stamp is earned again from a fresh fetch.
    expect(payout.transactionsSyncedAt).not.toBeNull();
    expect(await db.balanceTransaction.count({ where: { payoutId: payout.id } })).toBe(2);
  });

  it("re-opens the transaction set when a node refresh settles a payout", async () => {
    const engine = await freshEngine();

    await engine.executeRun(makeStub().execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    // The payout has dropped out of the page window, so only the non-terminal
    // refresh sees it settle.
    const settledStub = makeStub({
      PayoutsPage: () =>
        ok({
          shopifyPaymentsAccount: {
            payouts: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        }),
      PayoutById: (variables, query) =>
        ok({
          node: selectedFields(
            variables.id === PAYOUT_IN_TRANSIT.id ? SETTLED_9002 : PAYOUT_PAID,
            query,
          ),
        }),
      PayoutTransactionsPage: (variables) =>
        payoutIdOf(variables) === "9001"
          ? transactionsPage([CHARGE_9001, REFUND_9001])
          : transactionsPage([CHARGE_9002, LATE_ADJUSTMENT_9002]),
    });

    await engine.executeRun(settledStub.execute, SHOP, await claimOrThrow(engine, "poll"), {
      sleep: noSleep,
    });

    const payout = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_IN_TRANSIT.id },
    });

    expect(payout.status).toBe("paid");
    expect(payout.transactionsSyncedAt).not.toBeNull();
    expect(await db.balanceTransaction.count({ where: { payoutId: payout.id } })).toBe(2);
  });

  it("re-dates stored payouts when the shop timezone changes", async () => {
    const engine = await freshEngine();

    await engine.executeRun(makeStub().execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const before = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });

    expect(before.payoutDate).toBe("2026-07-24");

    // The paid payout is outside the page window now, so nothing re-reads it
    // from Shopify; its date has to move from the stored issuedAt alone.
    const moved = makeStub({
      ShopInfo: () => ok({ shop: { ...SHOP_INFO.shop, ianaTimezone: "Pacific/Auckland" } }),
      PayoutsPage: () =>
        ok({
          shopifyPaymentsAccount: {
            payouts: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        }),
    });
    const runId = await claimOrThrow(engine, "poll");

    await engine.executeRun(moved.execute, SHOP, runId, { sleep: noSleep });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });
    const after = await db.payout.findFirstOrThrow({ where: { id: before.id } });
    const shop = await db.shop.findUniqueOrThrow({ where: { shop: SHOP } });

    expect(run.status).toBe("completed");
    expect(shop.ianaTimezone).toBe("Pacific/Auckland");
    // 13:00 UTC is 01:00 the next day in Auckland (UTC+12 in July).
    expect(after.payoutDate).toBe("2026-07-25");
    expect(moved.calls.some((call) => call.variables.id === PAYOUT_PAID.id)).toBe(false);

    // A later run in the same zone has nothing left to move.
    await engine.executeRun(moved.execute, SHOP, await claimOrThrow(engine, "poll"), {
      sleep: noSleep,
    });

    const settled = await db.payout.findFirstOrThrow({ where: { id: before.id } });

    expect(settled.updatedAt.getTime()).toBe(after.updatedAt.getTime());
  });

  it("changes nothing when the same fixtures are synced twice", async () => {
    const engine = await freshEngine();
    const stub = makeStub();

    await engine.executeRun(stub.execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const before = await snapshot();

    await engine.executeRun(stub.execute, SHOP, await claimOrThrow(engine, "poll"), {
      sleep: noSleep,
    });

    const after = await snapshot();

    // Byte-identical, including every updatedAt: no-op writes are skipped
    // rather than left to Prisma's @updatedAt.
    expect(after).toBe(before);
  });

  it("refetches a payout from page one after a crash mid transactions", async () => {
    const engine = await freshEngine();
    let transactionCalls = 0;
    const crashing = makeStub({
      PayoutTransactionsPage: (variables) => {
        if (payoutIdOf(variables) !== "9001") {
          return transactionsPage([CHARGE_9002]);
        }

        transactionCalls += 1;

        if (transactionCalls === 1) {
          return transactionsPage([CHARGE_9001], "cursor-page-1");
        }

        throw new Error("connection reset by peer");
      },
    });

    await engine.executeRun(crashing.execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const crashed = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_PAID.id },
    });

    expect(crashed.transactionsSyncedAt).toBeNull();
    expect(await db.balanceTransaction.count({ where: { payoutId: crashed.id } })).toBe(1);

    const healthy = makeStub();

    await engine.executeRun(healthy.execute, SHOP, await claimOrThrow(engine, "poll"), {
      sleep: noSleep,
    });

    const resumed = healthy.calls.filter(
      (call) =>
        call.operation === "PayoutTransactionsPage" && payoutIdOf(call.variables) === "9001",
    );

    expect(resumed[0].variables.after).toBeNull();

    const converged = await db.payout.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: PAYOUT_PAID.id },
    });

    expect(converged.transactionsSyncedAt).not.toBeNull();
    expect(await db.balanceTransaction.count({ where: { payoutId: converged.id } })).toBe(2);
    expect(await db.balanceTransaction.count()).toBe(3);
  });

  it("records a failed run when a page keeps failing", async () => {
    const engine = await freshEngine();
    const broken = makeStub({
      PayoutsPage: () => {
        throw new Error("connection reset by peer");
      },
    });
    const runId = await claimOrThrow(engine, "manual");

    await engine.executeRun(broken.execute, SHOP, runId, { sleep: noSleep });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/connection reset/);
    expect(run.finishedAt).not.toBeNull();
  });

  it("stores an unfamiliar transaction type verbatim instead of failing", async () => {
    const engine = await freshEngine();
    const odd = {
      ...CHARGE_9002,
      id: "gid://shopify/ShopifyPaymentsBalanceTransaction/1004",
      type: "PAYOUT_FEE_CORRECTION",
    };
    const stub = makeStub({
      PayoutTransactionsPage: (variables) =>
        payoutIdOf(variables) === "9001"
          ? transactionsPage([CHARGE_9001, REFUND_9001])
          : transactionsPage([odd]),
    });
    const runId = await claimOrThrow(engine, "manual");

    await engine.executeRun(stub.execute, SHOP, runId, { sleep: noSleep });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });
    const stored = await db.balanceTransaction.findFirstOrThrow({
      where: { shop: SHOP, shopifyGid: odd.id },
    });

    expect(run.status).toBe("completed");
    expect(stored.type).toBe("payout_fee_correction");
  });
});

describe("run claims", () => {
  it("collapses two concurrent triggers into one running run", async () => {
    const engine = await freshEngine();
    const [first, second] = await Promise.all([
      engine.claimRun(SHOP, "manual"),
      engine.claimRun(SHOP, "poll"),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await db.syncRun.count({ where: { shop: SHOP, status: "running" } })).toBe(1);
  });

  it("supersedes a run whose heartbeat went stale", async () => {
    const engine = await freshEngine();
    const now = new Date();
    const stale = await db.syncRun.create({
      data: {
        shop: SHOP,
        trigger: "poll",
        status: "running",
        startedAt: new Date(now.getTime() - 3_600_000),
        heartbeatAt: new Date(now.getTime() - engine.STALE_RUN_MS - 1_000),
      },
    });
    const runId = await claimOrThrow(engine, "manual");
    const previous = await db.syncRun.findUniqueOrThrow({ where: { id: stale.id } });

    expect(previous.status).toBe("superseded");
    expect(previous.finishedAt).not.toBeNull();
    expect(await db.syncRun.count({ where: { shop: SHOP, status: "running" } })).toBe(1);
    expect(runId).not.toBe(stale.id);
  });

  it("reports no live run once a heartbeat goes stale", async () => {
    const engine = await freshEngine();
    const now = new Date();
    const crashed = {
      id: "crashed",
      status: "running",
      heartbeatAt: new Date(now.getTime() - engine.STALE_RUN_MS - 1_000),
    };
    const beating = {
      id: "beating",
      status: "running",
      heartbeatAt: new Date(now.getTime() - 30_000),
    };

    // What the payout list asks before disabling its sync button: a crashed
    // run must not hold the trigger down until the next poll supersedes it.
    expect(
      engine.liveRun([crashed, { id: "done", status: "completed", heartbeatAt: now }], now),
    ).toBeNull();
    expect(engine.liveRun([crashed, beating], now)?.id).toBe("beating");
  });

  it("does not resurrect a run that lost its slot to a claimant", async () => {
    const engine = await freshEngine();
    const runId = await claimOrThrow(engine, "manual");

    // What claimRun does to a run whose heartbeat went stale while its process
    // was still alive.
    await db.syncRun.update({
      where: { id: runId },
      data: {
        status: "superseded",
        error: "Superseded after a stale heartbeat",
        finishedAt: new Date(),
      },
    });

    await engine.completeRun(SHOP, runId, { payoutsSeen: 7, transactionsSeen: 7, ordersSeen: 7 });

    const afterComplete = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

    expect(afterComplete.status).toBe("superseded");
    expect(afterComplete.payoutsSeen).toBe(0);

    await engine.failRun(SHOP, runId, engine.newCounters(), new Error("connection reset by peer"));

    const afterFail = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

    expect(afterFail.status).toBe("superseded");
    expect(afterFail.error).toBe("Superseded after a stale heartbeat");
  });

  it("keeps a live run and refuses the second claim", async () => {
    const engine = await freshEngine();

    await claimOrThrow(engine, "poll");

    expect(await engine.claimRun(SHOP, "manual")).toBeNull();
  });
});

describe("throttling", () => {
  it("fails the run with cursors intact after a second throttle", async () => {
    const engine = await freshEngine();

    await engine.executeRun(makeStub().execute, SHOP, await claimOrThrow(engine, "manual"), {
      sleep: noSleep,
    });

    const before = await db.syncCursor.findMany({ orderBy: { resource: "asc" } });
    const slept: number[] = [];
    const throttled = makeStub({ PayoutsPage: () => THROTTLED });
    const runId = await claimOrThrow(engine, "poll");

    await engine.executeRun(throttled.execute, SHOP, runId, {
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });
    const after = await db.syncCursor.findMany({ orderBy: { resource: "asc" } });

    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/throttled/i);
    expect(slept.length).toBeGreaterThan(0);
    expect(after.map((cursor) => cursor.watermark?.toISOString())).toStrictEqual(
      before.map((cursor) => cursor.watermark?.toISOString()),
    );
  });
});

describe("reconciliation pass", () => {
  async function syncWith(engine: Engine, stub: ReturnType<typeof makeStub>) {
    const runId = await claimOrThrow(engine, "poll");

    await engine.executeRun(stub.execute, SHOP, runId, { sleep: noSleep });

    const run = await db.syncRun.findUniqueOrThrow({ where: { id: runId } });

    expect(run.status).toBe("completed");
  }

  function payoutsWith(...nodes: unknown[]) {
    return () =>
      ok({
        shopifyPaymentsAccount: {
          payouts: {
            edges: nodes.map((node) => ({ node })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
  }

  /** Payout 9001 as Shopify would report it if two dollars went missing. */
  const shortPayout = { ...PAYOUT_PAID, net: money("1448.90") };

  it("matches lines, rolls up payouts and finds nothing wrong in clean fixtures", async () => {
    const engine = await freshEngine();

    await syncWith(engine, makeStub());

    const paid = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });

    expect(paid.reconStatus).toBe("reconciled");
    expect(paid.computedGrossMinor).toBe(160800n);
    expect(paid.computedFeesMinor).toBe(4710n);
    expect(paid.computedRefundsMinor).toBe(-11000n);
    expect(paid.computedAdjustmentsMinor).toBe(0n);
    expect(paid.computedNetMinor).toBe(145090n);
    expect(paid.varianceMinor).toBe(0n);
    expect(paid.reconciledAt).not.toBeNull();

    const charge = await db.balanceTransaction.findFirstOrThrow({
      where: { shopifyGid: CHARGE_9001.id },
    });
    const sale = await db.orderTransaction.findFirstOrThrow({
      where: { shopifyGid: "gid://shopify/OrderTransaction/7001" },
    });

    expect(charge.matchTargetType).toBe("order_transaction");
    expect(charge.matchTargetId).toBe(sale.id);

    const refundLine = await db.balanceTransaction.findFirstOrThrow({
      where: { shopifyGid: REFUND_9001.id },
    });
    const refund = await db.refund.findFirstOrThrow({
      where: { shopifyGid: "gid://shopify/Refund/8001" },
    });

    expect(refundLine.matchState).toBe("matched");
    expect(refundLine.matchTargetType).toBe("refund");
    expect(refundLine.matchTargetId).toBe(refund.id);

    // Not settled yet, so no totals are asserted for it.
    const inTransit = await db.payout.findFirstOrThrow({
      where: { shopifyGid: PAYOUT_IN_TRANSIT.id },
    });

    expect(inTransit.reconStatus).toBe("pending");
    expect(inTransit.computedNetMinor).toBeNull();
    expect(await db.discrepancy.count()).toBe(0);
  });

  it("keeps reconciledAt and every derived column stable across passes", async () => {
    const engine = await freshEngine();

    await syncWith(engine, makeStub());

    const first = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });

    await syncWith(engine, makeStub());

    const second = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });

    expect(second.reconciledAt?.getTime()).toBe(first.reconciledAt?.getTime());
    expect(second.updatedAt.getTime()).toBe(first.updatedAt.getTime());
  });

  it("opens a variance, then auto-resolves it once the payout adds up", async () => {
    const engine = await freshEngine();

    await syncWith(engine, makeStub({ PayoutsPage: payoutsWith(shortPayout, PAYOUT_IN_TRANSIT) }));

    const payout = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });

    expect(payout.reconStatus).toBe("variance");
    expect(payout.varianceMinor).toBe(200n);
    expect(payout.reconciledAt).toBeNull();

    const opened = await db.discrepancy.findMany();

    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      shop: SHOP,
      type: "payout_variance",
      subjectType: "payout",
      subjectId: payout.id,
      status: "open",
      resolvedAt: null,
    });
    expect(JSON.parse(opened[0].detailJson)).toMatchObject({
      computedNetMinor: "145090",
      reportedNetMinor: "144890",
      varianceMinor: "200",
    });

    // Shopify corrects the amount (an amendment inside the overlap window).
    await syncWith(engine, makeStub());

    const closed = await db.discrepancy.findUniqueOrThrow({ where: { id: opened[0].id } });
    const fixed = await db.payout.findFirstOrThrow({ where: { id: payout.id } });

    expect(fixed.reconStatus).toBe("reconciled");
    expect(closed.status).toBe("auto_resolved");
    expect(closed.resolvedAt).not.toBeNull();

    // And if the condition comes back, the same row reopens.
    await syncWith(engine, makeStub({ PayoutsPage: payoutsWith(shortPayout, PAYOUT_IN_TRANSIT) }));

    const reopened = await db.discrepancy.findUniqueOrThrow({ where: { id: opened[0].id } });

    expect(reopened.status).toBe("open");
    expect(reopened.resolvedAt).toBeNull();
    expect(reopened.firstSeenAt.getTime()).toBe(opened[0].firstSeenAt.getTime());
    expect(await db.discrepancy.count()).toBe(1);
  });

  it("never reopens a discrepancy an operator resolved", async () => {
    const engine = await freshEngine();
    const short = makeStub({ PayoutsPage: payoutsWith(shortPayout, PAYOUT_IN_TRANSIT) });

    await syncWith(engine, short);

    const row = await db.discrepancy.findFirstOrThrow();
    const resolvedAt = new Date("2026-08-01T10:00:00Z");

    await db.discrepancy.update({
      where: { id: row.id },
      data: { status: "resolved", resolvedAt, note: "Bank fee, confirmed with Shopify" },
    });

    await syncWith(engine, short);

    const after = await db.discrepancy.findUniqueOrThrow({ where: { id: row.id } });

    expect(after.status).toBe("resolved");
    expect(after.note).toBe("Bank fee, confirmed with Shopify");
    expect(after.resolvedAt?.getTime()).toBe(resolvedAt.getTime());
    expect(after.lastSeenAt.getTime()).toBeGreaterThanOrEqual(row.lastSeenAt.getTime());
    expect(await db.discrepancy.count()).toBe(1);
  });

  it("flags a captured sale that never reached a payout", async () => {
    const engine = await freshEngine();
    const orphan = {
      ...ORDER_5999,
      id: "gid://shopify/Order/5500",
      name: "#1050",
      updatedAt: "2026-07-23T17:00:00Z",
      transactions: [
        {
          id: "gid://shopify/OrderTransaction/7500",
          kind: "SALE",
          status: "SUCCESS",
          gateway: "shopify_payments",
          processedAt: "2026-07-20T10:00:00Z",
          amountSet: { shopMoney: money("49.00") },
        },
        {
          id: "gid://shopify/OrderTransaction/7501",
          kind: "SALE",
          status: "SUCCESS",
          gateway: "manual",
          processedAt: "2026-07-20T10:00:00Z",
          amountSet: { shopMoney: money("12.00") },
        },
      ],
    };

    await syncWith(
      engine,
      makeStub({
        OrdersDelta: () =>
          ok({
            orders: {
              edges: [{ node: ORDER_5001 }, { node: orphan }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          }),
      }),
    );

    const sale = await db.orderTransaction.findFirstOrThrow({
      where: { shopifyGid: "gid://shopify/OrderTransaction/7500" },
    });
    const rows = await db.discrepancy.findMany();

    // Only the Shopify Payments sale: a manual payment never goes through a payout.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "missing_from_payout",
      subjectType: "order_transaction",
      subjectId: sale.id,
      status: "open",
    });
  });

  it("does not flag a test-mode sale, which never reaches a payout", async () => {
    const engine = await freshEngine();
    const testOrder = {
      ...ORDER_5999,
      id: "gid://shopify/Order/5600",
      name: "#1060",
      updatedAt: "2026-07-23T17:00:00Z",
      transactions: [
        {
          id: "gid://shopify/OrderTransaction/7600",
          kind: "SALE",
          status: "SUCCESS",
          gateway: "shopify_payments",
          test: true,
          processedAt: "2026-07-20T10:00:00Z",
          amountSet: { shopMoney: money("49.00") },
        },
      ],
    };
    const queries: string[] = [];

    await syncWith(
      engine,
      makeStub({
        OrdersDelta: (_variables, query) => {
          queries.push(query);

          return ok({
            orders: {
              edges: [{ node: ORDER_5001 }, { node: testOrder }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          });
        },
      }),
    );

    // The flag only exists if the query asks for it.
    expect(queries[0]).toMatch(/transactions\(first: \d+\) \{[^}]*\btest\b/);

    const sale = await db.orderTransaction.findFirstOrThrow({
      where: { shopifyGid: "gid://shopify/OrderTransaction/7600" },
    });
    const live = await db.orderTransaction.findFirstOrThrow({
      where: { shopifyGid: "gid://shopify/OrderTransaction/7001" },
    });

    expect(sale.test).toBe(true);
    expect(live.test).toBe(false);
    expect(await db.discrepancy.count()).toBe(0);
  });

  it("applies changed fee settings on the next pass", async () => {
    const engine = await freshEngine();

    await syncWith(engine, makeStub());
    expect(await db.discrepancy.count()).toBe(0);

    await db.shop.update({
      where: { shop: SHOP },
      data: { feePercentBps: 100, feeFixedMinor: 0, feeToleranceBps: 0 },
    });
    await syncWith(engine, makeStub());

    const charge = await db.balanceTransaction.findFirstOrThrow({
      where: { shopifyGid: CHARGE_9001.id },
    });
    const rows = await db.discrepancy.findMany({ orderBy: { subjectId: "asc" } });

    // 1 percent of 1608.00 is 16.08; both charges took far more than that.
    expect(rows.map((row) => row.type)).toEqual(["fee_anomaly", "fee_anomaly"]);
    expect(rows.map((row) => row.subjectId)).toContain(charge.id);
    expect(JSON.parse(rows.find((row) => row.subjectId === charge.id)!.detailJson)).toMatchObject({
      expectedFeeMinor: "1608",
      actualFeeMinor: "4710",
    });
  });

  it("marks a refund line partial when its counterpart is not mirrored", async () => {
    const engine = await freshEngine();
    const withoutRefund = {
      ...ORDER_5001,
      transactions: ORDER_5001.transactions.slice(0, 1),
      refunds: [],
    };

    await syncWith(
      engine,
      makeStub({
        OrdersDelta: () =>
          ok({
            orders: {
              edges: [{ node: withoutRefund }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          }),
      }),
    );

    const refundLine = await db.balanceTransaction.findFirstOrThrow({
      where: { shopifyGid: REFUND_9001.id },
    });
    const payout = await db.payout.findFirstOrThrow({ where: { shopifyGid: PAYOUT_PAID.id } });
    const rows = await db.discrepancy.findMany();

    expect(refundLine).toMatchObject({
      matchState: "partial",
      matchReason: "source_missing",
      matchTargetType: "refund",
      matchTargetId: null,
    });
    // The money adds up, but a line that is not matched keeps it out of reconciled.
    expect(payout.varianceMinor).toBe(0n);
    expect(payout.reconStatus).toBe("variance");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "unmatched_transaction",
      subjectType: "balance_transaction",
      subjectId: refundLine.id,
    });
  });

  it("commits a large first pass in bounded transactions", async () => {
    await freshEngine();

    const { reconcileShop, RECON_WRITE_CHUNK } = await import("./recon.server");
    const issuedAt = new Date("2026-07-24T13:00:00Z");
    const lines = RECON_WRITE_CHUNK * 3;

    await db.shop.create({ data: { shop: SHOP, currency: "USD", ianaTimezone: "UTC" } });
    await db.payout.create({
      data: {
        id: "payout-big",
        shop: SHOP,
        shopifyGid: "gid://shopify/ShopifyPaymentsPayout/77",
        legacyId: "77",
        status: "paid",
        currency: "USD",
        netMinor: BigInt(lines) * 941n,
        issuedAt,
        payoutDate: "2026-07-24",
        summaryJson: "{}",
        transactionsSyncedAt: issuedAt,
      },
    });
    await db.balanceTransaction.createMany({
      data: Array.from({ length: lines }, (_, index) => ({
        shop: SHOP,
        shopifyGid: `gid://shopify/ShopifyPaymentsBalanceTransaction/big-${index}`,
        payoutId: "payout-big",
        type: "charge",
        currency: "USD",
        transactionDate: issuedAt,
        amountMinor: 1000n,
        feeMinor: 59n,
        netMinor: 941n,
      })),
    });

    // Counts the writes each transaction carries. One transaction holding every
    // write of a big first pass outlives Prisma's transaction timeout and fails
    // the run on every retry, so the pass never completes for a large shop.
    const sizes: number[] = [];
    const original = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;

    vi.spyOn(db, "$transaction").mockImplementation(((input: unknown, ...rest: unknown[]) => {
      if (Array.isArray(input)) {
        sizes.push(input.length);

        return original(input, ...rest);
      }

      let writes = 0;
      const work = input as (tx: unknown) => Promise<unknown>;

      return original(
        async (tx: Record<string, unknown>) => {
          const counted = new Proxy(tx, {
            get(target, model) {
              const delegate = target[model as string];

              if (!delegate || typeof delegate !== "object") return delegate;

              return new Proxy(delegate as Record<string, unknown>, {
                get(inner, method) {
                  const value = inner[method as string];

                  if (typeof value !== "function") return value;
                  if (/^(create|update|delete|upsert)/.test(String(method))) writes += 1;

                  return value.bind(inner);
                },
              });
            },
          });
          const result = await work(counted);

          sizes.push(writes);

          return result;
        },
        ...rest,
      );
    }) as typeof db.$transaction);

    await reconcileShop(SHOP, { now: new Date("2026-08-01T00:00:00Z") });

    expect(Math.max(...sizes)).toBeLessThanOrEqual(RECON_WRITE_CHUNK);
    expect(await db.balanceTransaction.count({ where: { matchReason: "no_source" } })).toBe(lines);
    expect(await db.discrepancy.count({ where: { type: "unmatched_transaction" } })).toBe(lines);
  });

  it("gives the aging rule's queries an index to page through", async () => {
    await freshEngine();

    // Each page of aging candidates runs both queries. Answered by a scan, they
    // re-read the shop's whole history on every page.
    const plan = async (sql: string) =>
      (await db.$queryRawUnsafe<{ detail: string }[]>(`EXPLAIN QUERY PLAN ${sql}`)).map(
        (row) => row.detail,
      );

    const candidates = await plan(
      `SELECT "id" FROM "OrderTransaction" WHERE "shop" = 'a' AND "gateway" = 'shopify_payments'
       AND "status" = 'success' AND "test" = 0 AND "kind" IN ('sale', 'capture')
       AND "processedAt" < 1 AND "id" > 'x' ORDER BY "id" ASC LIMIT 500`,
    );
    const referenced = await plan(
      `SELECT DISTINCT "sourceOrderTransactionId" FROM "BalanceTransaction"
       WHERE "shop" = 'a' AND "sourceOrderTransactionId" IN ('g1', 'g2')`,
    );

    expect(candidates.join(" ")).not.toMatch(/TEMP B-TREE FOR ORDER BY/);
    expect(referenced.join(" ")).toMatch(/sourceOrderTransactionId_idx/);
  });
});

describe("order delta filter", () => {
  it("asks for orders updated since the rewound watermark, as a quoted date", async () => {
    const engine = await freshEngine();
    const first = makeStub();
    const second = makeStub();

    for (const stub of [first, second]) {
      const runId = await claimOrThrow(engine, "poll");

      await engine.executeRun(stub.execute, SHOP, runId, { sleep: noSleep });
    }

    const filters = [first, second].map(
      (stub) => stub.calls.find((call) => call.operation === "OrdersDelta")?.variables.query,
    );

    // ORDER_5001 was updated at 16:05; the second run rewinds two minutes. Shopify's
    // search syntax treats ":" as special and wants dates quoted.
    expect(filters).toEqual([null, "updated_at:>='2026-07-23T16:03:00.000Z'"]);
  });
});
