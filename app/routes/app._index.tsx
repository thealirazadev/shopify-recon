import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useEffect } from "react";
import {
  data,
  Link,
  useFetcher,
  useLoaderData,
  useRevalidator,
  useSearchParams,
} from "react-router";
import {
  Banner,
  BlockStack,
  Card,
  EmptyState,
  IndexTable,
  InlineStack,
  Page,
  Pagination,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";

import { AmountCell, isNonzero, PayoutStatusBadge, ReconBadge } from "~/components/payout-ui";
import { useCsvDownload } from "~/components/use-csv-download";
import db from "~/db.server";
import { apiError, newRequestId } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import {
  parsePayoutFilters,
  PAYOUT_PAGE_SIZE,
  payoutSummary,
  payoutWhere,
  RECON_STATUSES,
} from "~/lib/payout-list";
import { liveRun, startRun } from "~/sync/run.server";
import { adminExecutor } from "~/sync/throttle.server";
import { authenticate } from "~/shopify.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const filters = parsePayoutFilters(new URL(request.url).searchParams);
  const [shop, runs, rows, openDiscrepancies] = await Promise.all([
    db.shop.findUnique({ where: { shop: session.shop }, select: { currency: true } }),
    db.syncRun.findMany({
      where: { shop: session.shop },
      orderBy: { startedAt: "desc" },
      take: 5,
    }),
    db.payout.findMany({
      where: payoutWhere(session.shop, filters),
      orderBy: [{ payoutDate: "desc" }, { id: "asc" }],
      skip: (filters.page - 1) * PAYOUT_PAGE_SIZE,
      take: PAYOUT_PAGE_SIZE + 1,
    }),
    db.discrepancy.count({ where: { shop: session.shop, status: "open" } }),
  ]);

  // A run left `running` by a crashed process is not in progress, and must not
  // sit on the manual trigger until the next poll supersedes it.
  return {
    filters,
    payouts: rows.slice(0, PAYOUT_PAGE_SIZE).map(payoutSummary),
    page: { current: filters.page, hasNext: rows.length > PAYOUT_PAGE_SIZE },
    openDiscrepancies,
    activeRun: liveRun(runs),
    lastRun: runs.find((run) => run.status !== "running") ?? null,
    currency: shop?.currency ?? null,
  };
}

/**
 * Manual trigger. It shares the claim path with the poller and the webhook,
 * so a second press while a run is alive is a CONFLICT rather than a second
 * run.
 */
export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const requestId = newRequestId();
  const form = await request.formData();

  if (form.get("intent") !== "syncNow") {
    return data(apiError("INVALID_INPUT", "Unknown action.", requestId), { status: 400 });
  }

  try {
    const runId = await startRun(adminExecutor(admin), session.shop, "manual");

    if (!runId) {
      return data(apiError("CONFLICT", "A sync is already in progress", requestId), {
        status: 409,
      });
    }

    return { ok: true, runId };
  } catch (error) {
    logger.error("sync.manual_failed", {
      shop: session.shop,
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });

    return data(apiError("INTERNAL", "Could not start a sync. Try again in a moment.", requestId), {
      status: 500,
    });
  }
}

const POLL_MS = 3000;

export default function PayoutList() {
  const { filters, payouts, page, openDiscrepancies, activeRun, lastRun, currency } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const [searchParams, setSearchParams] = useSearchParams();
  const csv = useCsvDownload();
  const failure = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const busy = fetcher.state !== "idle" || Boolean(activeRun);
  const filtered = Boolean(filters.reconStatus || filters.from || filters.to);

  // While a run is live the list is refreshed from its own loader, per the contract.
  useEffect(() => {
    if (!activeRun) return undefined;
    const timer = setInterval(() => revalidator.revalidate(), POLL_MS);
    return () => clearInterval(timer);
  }, [activeRun, revalidator]);

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    setSearchParams(next);
  };

  return (
    <Page
      title="Payouts"
      primaryAction={{
        content: busy ? "Syncing" : "Sync now",
        loading: busy,
        disabled: busy,
        onAction: () => fetcher.submit({ intent: "syncNow" }, { method: "post" }),
      }}
      secondaryActions={[
        {
          content: "Export CSV",
          loading: csv.busy,
          disabled: !filters.from || !filters.to || csv.busy,
          helpText: "Exports every reconciled payout between the From and To dates.",
          onAction: () =>
            csv.download(
              `/app/export?${new URLSearchParams({ from: filters.from ?? "", to: filters.to ?? "" })}`,
            ),
        },
      ]}
    >
      <BlockStack gap="400">
        {failure ? (
          <Banner tone="warning" title="Sync not started">
            <Text as="p">{failure.message}</Text>
          </Banner>
        ) : null}
        {lastRun && !activeRun ? (
          <Banner tone={lastRun.status === "completed" ? "info" : "critical"}>
            <Text as="p">
              {`Last sync ${lastRun.status}: ${lastRun.payoutsSeen} payouts, ${lastRun.transactionsSeen} transactions, ${lastRun.ordersSeen} orders.`}
            </Text>
          </Banner>
        ) : null}
        {openDiscrepancies > 0 ? (
          <Text as="p">
            <Link to="/app/discrepancies">{`${openDiscrepancies} open discrepancies need a look`}</Link>
          </Text>
        ) : null}
        <Card>
          <InlineStack gap="400" wrap>
            <Select
              label="Recon status"
              options={[
                { label: "All", value: "" },
                ...RECON_STATUSES.map((value) => ({ label: value, value })),
              ]}
              value={filters.reconStatus ?? ""}
              onChange={(value) => setParam("reconStatus", value)}
            />
            <TextField
              label="From"
              type="date"
              autoComplete="off"
              value={filters.from ?? ""}
              onChange={(value) => setParam("from", value)}
            />
            <TextField
              label="To"
              type="date"
              autoComplete="off"
              value={filters.to ?? ""}
              onChange={(value) => setParam("to", value)}
            />
          </InlineStack>
        </Card>
        <Card padding="0">
          {payouts.length === 0 ? (
            <EmptyState
              heading={filtered ? "No results for these filters" : "No payouts synced yet"}
              action={
                filtered
                  ? { content: "Clear filters", onAction: () => setSearchParams({}) }
                  : {
                      content: "Sync now",
                      disabled: busy,
                      onAction: () => fetcher.submit({ intent: "syncNow" }, { method: "post" }),
                    }
              }
              image=""
            >
              {filtered ? null : (
                <Text as="p">
                  Once a sync runs, every Shopify Payments payout appears here with its
                  reconciliation status.
                </Text>
              )}
            </EmptyState>
          ) : (
            <IndexTable
              resourceName={{ singular: "payout", plural: "payouts" }}
              itemCount={payouts.length}
              selectable={false}
              headings={[
                { title: "Payout date" },
                { title: "Status" },
                { title: "Recon" },
                { title: "Gross", alignment: "end" },
                { title: "Fees", alignment: "end" },
                { title: "Refunds", alignment: "end" },
                { title: "Adjustments", alignment: "end" },
                { title: `Net${currency ? ` (${currency})` : ""}`, alignment: "end" },
                { title: "Variance", alignment: "end" },
              ]}
            >
              {payouts.map((payout, index) => (
                <IndexTable.Row id={payout.id} key={payout.id} position={index}>
                  <IndexTable.Cell>
                    <Link to={`/app/payouts/${payout.id}`}>{payout.payoutDate}</Link>
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <PayoutStatusBadge status={payout.status} />
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <ReconBadge status={payout.reconStatus} />
                  </IndexTable.Cell>
                  <AmountCell value={payout.computed?.gross} />
                  <AmountCell value={payout.computed?.fees} />
                  <AmountCell value={payout.computed?.refunds} />
                  <AmountCell value={payout.computed?.adjustments} />
                  <AmountCell value={payout.net} />
                  <AmountCell value={isNonzero(payout.variance) ? payout.variance : null} />
                </IndexTable.Row>
              ))}
            </IndexTable>
          )}
        </Card>
        {page.current > 1 || page.hasNext ? (
          <InlineStack align="center">
            <Pagination
              hasPrevious={page.current > 1}
              onPrevious={() => setParam("page", String(page.current - 1))}
              hasNext={page.hasNext}
              onNext={() => setParam("page", String(page.current + 1))}
            />
          </InlineStack>
        ) : null}
      </BlockStack>
    </Page>
  );
}
