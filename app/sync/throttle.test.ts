import { describe, expect, it } from "vitest";

import { UpstreamError } from "~/lib/errors";
import {
  adminExecutor,
  backoffMs,
  classifyTransportError,
  computeSleepMs,
  createThrottledClient,
  DEFAULT_COST_ESTIMATE,
  graphqlErrorBody,
  MAX_SLEEP_MS,
  MAX_TRANSPORT_ATTEMPTS,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAY_MS,
} from "~/sync/throttle.server";

const FULL = { maximumAvailable: 1000, currentlyAvailable: 1000, restoreRate: 50 };

function costed(available: number, actualQueryCost: number) {
  return {
    requestedQueryCost: actualQueryCost,
    actualQueryCost,
    throttleStatus: { maximumAvailable: 1000, currentlyAvailable: available, restoreRate: 50 },
  };
}

const THROTTLED_BODY = {
  errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
  extensions: { cost: costed(5, 10) },
};

describe("computeSleepMs", () => {
  it("does not sleep while the budget covers the call", () => {
    expect(computeSleepMs(FULL, DEFAULT_COST_ESTIMATE)).toBe(0);
    expect(computeSleepMs({ ...FULL, currentlyAvailable: 50 }, 50)).toBe(0);
  });

  it("waits for the deficit at the restore rate", () => {
    expect(computeSleepMs({ ...FULL, currentlyAvailable: 5 }, 10)).toBe(100);
    expect(computeSleepMs({ ...FULL, currentlyAvailable: 0 }, 50)).toBe(1000);
  });

  it("rounds up to the next whole millisecond", () => {
    expect(computeSleepMs({ ...FULL, restoreRate: 3, currentlyAvailable: 0 }, 1)).toBe(334);
  });

  it("caps the wait and survives a missing restore rate", () => {
    expect(computeSleepMs({ ...FULL, currentlyAvailable: 0, restoreRate: 0 }, 10)).toBe(10_000);
    expect(computeSleepMs({ ...FULL, currentlyAvailable: 0, restoreRate: 1 }, 5000)).toBe(
      MAX_SLEEP_MS,
    );
  });
});

describe("createThrottledClient", () => {
  it("sleeps the computed time when the observed cost exceeds the budget", async () => {
    const slept: number[] = [];
    const client = createThrottledClient(
      async () => ({ data: { ok: true }, extensions: { cost: costed(5, 10) } }),
      "test.myshopify.com",
      {
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    );

    // First call has no observed status yet, so it never sleeps; the response
    // leaves 5 points available against an observed cost of 10.
    await client.request("Probe", "query Probe { shop { id } }");
    await client.request("Probe", "query Probe { shop { id } }");

    expect(slept).toStrictEqual([100]);
  });

  it("retries a throttled call once and then fails the call", async () => {
    const slept: number[] = [];
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;

        return THROTTLED_BODY;
      },
      "test.myshopify.com",
      {
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    );

    await expect(client.request("Probe", "query Probe { shop { id } }")).rejects.toBeInstanceOf(
      UpstreamError,
    );
    expect(calls).toBe(2);
    // One wait before the retry; the budget check does not sleep it again.
    expect(slept).toStrictEqual([1_000]);
  });

  it("succeeds when the retry after a throttle goes through", async () => {
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;

        return calls === 1
          ? THROTTLED_BODY
          : {
              data: { shop: { id: "gid://shopify/Shop/1" } },
              extensions: { cost: costed(900, 10) },
            };
      },
      "test.myshopify.com",
      { sleep: async () => {} },
    );

    await expect(client.request("Probe", "query Probe { shop { id } }")).resolves.toStrictEqual({
      shop: { id: "gid://shopify/Shop/1" },
    });
    expect(calls).toBe(2);
  });

  it("retries a transport failure with exponential backoff before giving up", async () => {
    const slept: number[] = [];
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;
        throw new Error("socket hang up");
      },
      "test.myshopify.com",
      {
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    );

    await expect(client.request("Probe", "query Probe { shop { id } }")).rejects.toThrow(
      /socket hang up/,
    );
    expect(calls).toBe(MAX_TRANSPORT_ATTEMPTS);
    expect(slept).toStrictEqual([RETRY_DELAY_MS, RETRY_DELAY_MS * 2]);
  });

  it("does not retry a query Shopify rejected", async () => {
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;

        return { errors: [{ message: "Field 'nope' doesn't exist" }] };
      },
      "test.myshopify.com",
      { sleep: async () => {} },
    );

    await expect(client.request("Probe", "query Probe { nope }")).rejects.toThrow(/doesn't exist/);
    expect(calls).toBe(1);
  });
});

// Shapes of what the Shopify library throws, reduced to the fields it sets.
// The app does not depend on that package directly, so it duck-types them.

/** GraphqlQueryError: a 200 response whose body carries GraphQL errors. */
function graphqlQueryError(errors: unknown[], extensions?: unknown, data?: unknown) {
  return Object.assign(new Error(String((errors[0] as { message?: string }).message)), {
    body: {
      ...(data === undefined ? {} : { data }),
      ...(extensions === undefined ? {} : { extensions }),
      errors: {
        networkStatusCode: 200,
        message:
          "GraphQL Client: An error occurred while fetching from the API. Review 'graphQLErrors' for details.",
        graphQLErrors: errors,
      },
    },
  });
}

/** HttpResponseError and its subclasses: a non-200 response. */
function httpError(code: number, retryAfter?: number) {
  return Object.assign(new Error(`Received an error response (${code}) from Shopify`), {
    response: { code, statusText: "", body: {}, headers: {}, retryAfter },
  });
}

describe("transport error handling", () => {
  it("classifies throttling, server errors, client errors and network failures", () => {
    expect(classifyTransportError(httpError(429, 2.5))).toStrictEqual({
      retryable: true,
      status: 429,
      retryAfterMs: 2500,
    });
    expect(classifyTransportError(httpError(503))).toStrictEqual({
      retryable: true,
      status: 503,
      retryAfterMs: null,
    });
    expect(classifyTransportError(httpError(401)).retryable).toBe(false);
    expect(classifyTransportError(httpError(404)).retryable).toBe(false);
    expect(classifyTransportError(new Response(null, { status: 302 })).retryable).toBe(false);
    expect(classifyTransportError(new Error("socket hang up"))).toStrictEqual({
      retryable: true,
      status: null,
      retryAfterMs: null,
    });
  });

  it("doubles the backoff, honors a longer Retry-After and stays capped", () => {
    expect([1, 2, 3].map((failures) => backoffMs(failures))).toStrictEqual([
      RETRY_DELAY_MS,
      RETRY_DELAY_MS * 2,
      RETRY_DELAY_MS * 4,
    ]);
    expect(backoffMs(1, 5_000)).toBe(5_000);
    expect(backoffMs(3, 100)).toBe(RETRY_DELAY_MS * 4);
    expect(backoffMs(30)).toBe(MAX_SLEEP_MS);
  });

  it("lifts GraphQL errors out of a thrown query error", () => {
    const extensions = { cost: costed(5, 10) };

    expect(graphqlErrorBody(graphqlQueryError(THROTTLED_BODY.errors, extensions))).toStrictEqual({
      errors: THROTTLED_BODY.errors,
      extensions,
    });
    expect(graphqlErrorBody(httpError(500))).toBeNull();
    expect(graphqlErrorBody(new Error("socket hang up"))).toBeNull();
    expect(graphqlErrorBody(new Response("{}"))).toBeNull();
  });

  it("waits out a throttle thrown by the admin client at the computed rate", async () => {
    const slept: number[] = [];
    const signals: unknown[] = [];
    let calls = 0;
    const admin = {
      graphql: async (_query: string, options?: { signal?: AbortSignal }) => {
        calls += 1;
        signals.push(options?.signal);

        if (calls === 1) {
          // Nothing left against a cost of 100 at 50 points a second.
          throw graphqlQueryError(THROTTLED_BODY.errors, { cost: costed(0, 100) });
        }

        return new Response(
          JSON.stringify({ data: { shop: { id: "1" } }, extensions: { cost: costed(900, 10) } }),
        );
      },
    };
    const client = createThrottledClient(adminExecutor(admin as never), "test.myshopify.com", {
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    await expect(client.request("Probe", "query Probe { shop { id } }")).resolves.toStrictEqual({
      shop: { id: "1" },
    });
    expect(calls).toBe(2);
    // One wait, sized from the cost extension rather than the blind transport
    // delay, and not repeated by the budget check before the retry.
    expect(slept).toStrictEqual([2_000]);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("does not retry a query the admin client reports as rejected", async () => {
    let calls = 0;
    const admin = {
      graphql: async () => {
        calls += 1;
        throw graphqlQueryError([{ message: "Field 'nope' doesn't exist on type 'Shop'" }]);
      },
    };
    const client = createThrottledClient(adminExecutor(admin as never), "test.myshopify.com", {
      sleep: async () => {},
    });

    await expect(client.request("Probe", "query Probe { nope }")).rejects.toThrow(
      /Shopify rejected Probe: Field 'nope' doesn't exist/,
    );
    expect(calls).toBe(1);
  });

  it("honors Retry-After on an HTTP 429", async () => {
    const slept: number[] = [];
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;

        if (calls === 1) {
          throw httpError(429, 4);
        }

        return { data: { ok: true } };
      },
      "test.myshopify.com",
      {
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    );

    await expect(client.request("Probe", "query Probe { ok }")).resolves.toStrictEqual({
      ok: true,
    });
    expect(slept).toStrictEqual([4_000]);
  });

  it("fails fast on an authentication error", async () => {
    let calls = 0;
    const client = createThrottledClient(
      async () => {
        calls += 1;
        throw httpError(401);
      },
      "test.myshopify.com",
      { sleep: async () => {} },
    );

    const failure = client.request("Probe", "query Probe { ok }");

    await expect(failure).rejects.toThrow(/HTTP 401/);
    await expect(failure).rejects.toMatchObject({ retryable: false });
    expect(calls).toBe(1);
  });

  it("aborts a request that outlives the timeout", async () => {
    const admin = {
      graphql: (_query: string, options?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
        }),
    };
    const execute = adminExecutor(admin as never, 20);

    await expect(execute("query Probe { ok }")).rejects.toThrow();
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
