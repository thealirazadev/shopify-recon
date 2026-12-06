import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

import { UpstreamError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";

// The single Admin API path. Every Shopify call in the app goes through a
// client built here, so cost accounting and throttling are impossible to
// bypass by accident.
//
// Shopify meters GraphQL by cost, not by request count: each response reports
// what the call cost and how much of the leaky bucket is left. The client
// remembers the last actual cost of each named operation, sleeps before a call
// that the remaining budget cannot cover, and retries a rejected call once
// after the computed wait. Transport failures (network, timeout, HTTP 429 and
// 5xx) are retried with exponential backoff; anything else fails the call.

export interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

export interface GraphqlCost {
  requestedQueryCost: number;
  actualQueryCost: number | null;
  throttleStatus: ThrottleStatus;
}

interface GraphqlBody<T> {
  data?: T;
  errors?: { message?: string; extensions?: { code?: string } }[];
  extensions?: { cost?: GraphqlCost };
}

/** Runs one GraphQL document and returns the parsed response body. */
export type GraphqlExecutor = (
  query: string,
  variables?: Record<string, unknown>,
) => Promise<unknown>;

export interface ThrottledClient {
  request<T>(operation: string, query: string, variables?: Record<string, unknown>): Promise<T>;
}

export interface ThrottledClientOptions {
  runId?: string;
  sleep?: (ms: number) => Promise<void>;
}

/** Cost assumed for an operation whose real cost has not been observed yet. */
export const DEFAULT_COST_ESTIMATE = 50;

/** Upper bound on a single pacing sleep, so a bad restore rate cannot stall a run. */
export const MAX_SLEEP_MS = 60_000;

/** Wait before retrying a transport failure that carried no cost information. */
export const RETRY_DELAY_MS = 1_000;

/** Attempts per request when the transport keeps failing; the delay doubles each time. */
export const MAX_TRANSPORT_ATTEMPTS = 3;

/**
 * Longest a single Admin API request may run. Without it a hung connection
 * would hold the run, and the shop's sync slot, until the process restarts.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Delay before retry number `failures` (1-based), honoring a server-requested wait. */
export function backoffMs(failures: number, retryAfterMs: number | null = null): number {
  const exponential = RETRY_DELAY_MS * 2 ** Math.max(0, failures - 1);

  return Math.min(Math.max(exponential, retryAfterMs ?? 0), MAX_SLEEP_MS);
}

export interface TransportFailure {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
}

/**
 * How a thrown executor error should be treated. The Shopify client throws
 * HttpResponseError subclasses carrying `response.code` (and `retryAfter` in
 * seconds on a 429); anything without a status is a network failure, a
 * timeout, or an unreadable body. A 4xx other than 429 is an authentication or
 * request problem that a retry cannot fix.
 */
export function classifyTransportError(error: unknown): TransportFailure {
  // authenticate.admin turns an expired session into a thrown Response (a
  // redirect or a 401) for React Router to return; retrying cannot change that.
  if (error instanceof Response) {
    return { retryable: false, status: error.status, retryAfterMs: null };
  }

  const response =
    error && typeof error === "object" && "response" in error
      ? (error as { response?: { code?: unknown; retryAfter?: unknown } }).response
      : undefined;
  const status = typeof response?.code === "number" ? response.code : null;
  const retryAfter = response?.retryAfter;
  const retryAfterMs =
    typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.ceil(retryAfter * 1000)
      : null;

  if (status === null || status === 429 || status >= 500) {
    return { retryable: true, status, retryAfterMs };
  }

  return { retryable: false, status, retryAfterMs: null };
}

/**
 * The response body carried by the error the Shopify client throws when a 200
 * response holds GraphQL errors (GraphqlQueryError). Its errors sit under
 * `errors.graphQLErrors`; they are lifted back into the plain GraphQL shape so
 * a THROTTLED response, and the cost extension that says how long to wait,
 * reach the pacing logic instead of looking like a network failure.
 */
export function graphqlErrorBody(error: unknown): GraphqlBody<unknown> | null {
  if (!error || typeof error !== "object" || !("body" in error)) {
    return null;
  }

  const body = (error as { body?: unknown }).body;

  if (!body || typeof body !== "object") {
    return null;
  }

  const { data, errors, extensions } = body as {
    data?: unknown;
    errors?: { graphQLErrors?: unknown };
    extensions?: GraphqlBody<unknown>["extensions"];
  };
  const graphQLErrors = errors?.graphQLErrors;

  if (!Array.isArray(graphQLErrors) || graphQLErrors.length === 0) {
    return null;
  }

  return {
    ...(data === undefined || data === null ? {} : { data }),
    errors: graphQLErrors as NonNullable<GraphqlBody<unknown>["errors"]>,
    ...(extensions ? { extensions } : {}),
  };
}

/**
 * Milliseconds to wait until `needed` cost points are available again. Pure:
 * the pacing decision is a function of the last reported throttle status and
 * the estimated cost of the next call.
 */
export function computeSleepMs(status: ThrottleStatus, needed: number): number {
  if (needed <= status.currentlyAvailable) {
    return 0;
  }

  // A missing or nonsensical restore rate must not divide by zero; one point
  // per second is the slowest rate Shopify documents.
  const restoreRate = status.restoreRate > 0 ? status.restoreRate : 1;
  const waitMs = Math.ceil(((needed - status.currentlyAvailable) / restoreRate) * 1000);

  return Math.min(waitMs, MAX_SLEEP_MS);
}

/** Budget left after waiting `waitMs`, capped at the bucket size. */
function restored(status: ThrottleStatus, waitMs: number): ThrottleStatus {
  const gained = (waitMs / 1000) * (status.restoreRate > 0 ? status.restoreRate : 1);

  return {
    ...status,
    currentlyAvailable: Math.min(status.maximumAvailable, status.currentlyAvailable + gained),
  };
}

function isThrottled(body: GraphqlBody<unknown>): boolean {
  return (body.errors ?? []).some(
    (error) => error.extensions?.code === "THROTTLED" || /throttled/i.test(error.message ?? ""),
  );
}

function errorSummary(body: GraphqlBody<unknown>): string {
  return (body.errors ?? [])
    .map((error) => error.message ?? "unknown GraphQL error")
    .join("; ")
    .slice(0, 300);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Adapts the Shopify app package's admin context to the executor the client drives.
 * The library throws on a response that carries GraphQL errors; that body is
 * returned instead, so throttling and rejected queries are handled the same
 * way whichever executor is in use. Every request is bounded by a timeout.
 */
export function adminExecutor(
  admin: Pick<AdminApiContext, "graphql">,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): GraphqlExecutor {
  return async (query, variables) => {
    try {
      const response = await admin.graphql(query, {
        variables,
        signal: AbortSignal.timeout(timeoutMs),
      });

      return await response.json();
    } catch (error) {
      const body = graphqlErrorBody(error);

      if (body) {
        return body;
      }

      throw error;
    }
  };
}

export function createThrottledClient(
  execute: GraphqlExecutor,
  shop: string,
  options: ThrottledClientOptions = {},
): ThrottledClient {
  const sleep = options.sleep ?? defaultSleep;
  const runId = options.runId;
  const lastCost = new Map<string, number>();
  let status: ThrottleStatus | null = null;

  function estimateFor(operation: string): number {
    return lastCost.get(operation) ?? DEFAULT_COST_ESTIMATE;
  }

  async function callOnce<T>(
    operation: string,
    query: string,
    variables: Record<string, unknown> | undefined,
  ): Promise<GraphqlBody<T>> {
    const needed = estimateFor(operation);

    if (status) {
      const waitMs = computeSleepMs(status, needed);

      if (waitMs > 0) {
        logger.warn("sync.throttled", {
          shop,
          runId,
          operation,
          reason: "budget",
          waitMs,
          available: status.currentlyAvailable,
          needed,
        });
        await sleep(waitMs);
        status = restored(status, waitMs);
      }
    }

    let raw: unknown;

    try {
      raw = await execute(query, variables);
    } catch (error) {
      const failure = classifyTransportError(error);
      const message = error instanceof Error ? error.message : String(error);

      throw new UpstreamError(
        `Shopify request ${operation} failed${failure.status ? ` (HTTP ${failure.status})` : ""}: ${message.slice(0, 300)}`,
        failure.retryable,
        failure.retryAfterMs,
      );
    }

    if (!raw || typeof raw !== "object") {
      throw new UpstreamError(`Shopify returned an unreadable response for ${operation}`, true);
    }

    const body = raw as GraphqlBody<T>;
    const cost = body.extensions?.cost;

    if (cost?.throttleStatus) {
      // The sync engine issues one request at a time per client, so the call
      // that just returned is the only writer of this budget.
      // eslint-disable-next-line require-atomic-updates
      status = cost.throttleStatus;
      lastCost.set(operation, cost.actualQueryCost ?? cost.requestedQueryCost);
    }

    return body;
  }

  async function request<T>(
    operation: string,
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<T> {
    let transportFailures = 0;
    let throttles = 0;

    for (;;) {
      let body: GraphqlBody<T>;

      try {
        body = await callOnce<T>(operation, query, variables);
      } catch (error) {
        if (
          error instanceof UpstreamError &&
          error.retryable &&
          transportFailures + 1 < MAX_TRANSPORT_ATTEMPTS
        ) {
          transportFailures += 1;

          const waitMs = backoffMs(transportFailures, error.retryAfterMs);

          logger.warn("sync.retrying", {
            shop,
            runId,
            operation,
            attempt: transportFailures + 1,
            waitMs,
            error: error.message,
          });
          await sleep(waitMs);
          continue;
        }

        throw error;
      }

      if (isThrottled(body)) {
        throttles += 1;

        if (throttles > 1) {
          throw new UpstreamError(
            `Shopify throttled ${operation} twice; the next run resumes from the last committed page.`,
          );
        }

        const waitMs = status
          ? Math.max(computeSleepMs(status, estimateFor(operation)), RETRY_DELAY_MS)
          : RETRY_DELAY_MS;

        logger.warn("sync.throttled", { shop, runId, operation, reason: "rejected", waitMs });
        await sleep(waitMs);

        // Credit the wait to the budget, or the retry would sleep for the
        // same deficit a second time before it is sent.
        if (status) {
          status = restored(status, waitMs);
        }

        continue;
      }

      if (body.errors?.length) {
        throw new UpstreamError(`Shopify rejected ${operation}: ${errorSummary(body)}`);
      }

      if (body.data === undefined || body.data === null) {
        throw new UpstreamError(`Shopify returned no data for ${operation}`);
      }

      return body.data;
    }
  }

  return { request };
}
