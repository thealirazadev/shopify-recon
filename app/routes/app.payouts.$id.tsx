import type { LoaderFunctionArgs } from "react-router";
import {
  data,
  isRouteErrorResponse,
  useLoaderData,
  useRouteError,
  useSearchParams,
} from "react-router";
import {
  Banner,
  BlockStack,
  Card,
  EmptyState,
  IndexTable,
  InlineGrid,
  InlineStack,
  Link,
  Page,
  Pagination,
  Select,
  Text,
} from "@shopify/polaris";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  AmountCell,
  isNonzero,
  MatchBadge,
  PayoutStatusBadge,
  ReconBadge,
} from "~/components/payout-ui";
import { useCsvDownload } from "~/components/use-csv-download";
import db from "~/db.server";
import { apiError, newRequestId } from "~/lib/errors";
import {
  LINE_PAGE_SIZE,
  lineSummary,
  lineWhere,
  MATCH_STATES,
  orderAdminUrl,
  parseLineFilters,
  reportedBreakdown,
} from "~/lib/payout-detail";
import { payoutSummary } from "~/lib/payout-list";
import { authenticate } from "~/shopify.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const payoutId = params.id ?? "";
  const payout = await db.payout.findFirst({ where: { id: payoutId, shop: session.shop } });

  if (!payout) {
    throw data(apiError("NOT_FOUND", "This payout does not exist.", newRequestId()), {
      status: 404,
    });
  }

  const filters = parseLineFilters(new URL(request.url).searchParams);
  const [rows, grouped] = await Promise.all([
    db.balanceTransaction.findMany({
      where: lineWhere(session.shop, payout.id, filters),
      orderBy: [{ transactionDate: "asc" }, { id: "asc" }],
      skip: (filters.page - 1) * LINE_PAGE_SIZE,
      take: LINE_PAGE_SIZE + 1,
    }),
    db.balanceTransaction.groupBy({
      by: ["matchState"],
      where: { shop: session.shop, payoutId: payout.id },
      _count: { _all: true },
    }),
  ]);
  const pageRows = rows.slice(0, LINE_PAGE_SIZE);
  const orderGids = [
    ...new Set(pageRows.flatMap((row) => (row.associatedOrderGid ? [row.associatedOrderGid] : []))),
  ];
  const orders = orderGids.length
    ? await db.order.findMany({
        where: { shop: session.shop, shopifyGid: { in: orderGids } },
        select: { shopifyGid: true, name: true },
      })
    : [];
  const orderNames = new Map(orders.map((order) => [order.shopifyGid, order.name]));
  const counts = Object.fromEntries(MATCH_STATES.map((state) => [state, 0]));

  for (const group of grouped) counts[group.matchState] = group._count._all;

  return {
    filters,
    payout: payoutSummary(payout),
    reported: reportedBreakdown(payout.summaryJson, payout.netMinor, payout.currency),
    lines: pageRows.map((row) => lineSummary(row, orderNames)),
    counts,
    page: { current: filters.page, hasNext: rows.length > LINE_PAGE_SIZE },
  };
}

const MATCH_REASONS: Record<string, string> = {
  source_missing: "The order behind this line has not synced yet.",
  kind_mismatch: "The order transaction is not the kind this line expects.",
  amount_mismatch: "The order transaction amount differs from this line.",
  currency_mismatch: "The order transaction is in another currency.",
  no_source: "Shopify reported no source for this line.",
};

const BREAKDOWN = [
  ["Gross", "gross"],
  ["Fees", "fees"],
  ["Refunds", "refunds"],
  ["Adjustments", "adjustments"],
  ["Net", "net"],
] as const;

export default function PayoutDetail() {
  const { filters, payout, reported, lines, counts, page } = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const csv = useCsvDownload();
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    setSearchParams(next);
  };

  return (
    <Page
      backAction={{ content: "Payouts", url: "/app" }}
      title={`Payout ${payout.payoutDate}`}
      primaryAction={{
        content: "Export CSV",
        loading: csv.busy,
        disabled: payout.reconStatus === "pending" || csv.busy,
        helpText:
          payout.reconStatus === "pending" ? "Available once the payout is reconciled." : undefined,
        onAction: () => csv.download(`/app/payouts/${payout.id}/export`),
      }}
      titleMetadata={
        <InlineStack gap="200">
          <PayoutStatusBadge status={payout.status} />
          <ReconBadge status={payout.reconStatus} />
        </InlineStack>
      }
    >
      <BlockStack gap="400">
        {isNonzero(payout.variance) ? (
          <Banner tone="critical" title={`Variance of ${payout.variance} ${payout.currency}`}>
            <Text as="p">
              The lines below do not add up to the amount Shopify deposited. The difference is kept,
              not absorbed, so it can be traced line by line.
            </Text>
          </Banner>
        ) : null}
        {payout.reconStatus === "pending" ? (
          <Banner tone="info">
            <Text as="p">
              This payout is not reconciled yet. Its totals appear once every line has synced.
            </Text>
          </Banner>
        ) : null}
        <Card>
          <BlockStack gap="200">
            <InlineGrid columns={3} gap="200">
              <Text as="h2" variant="headingSm">
                {payout.currency}
              </Text>
              <Text as="h2" variant="headingSm" alignment="end">
                Computed
              </Text>
              <Text as="h2" variant="headingSm" alignment="end">
                Reported
              </Text>
            </InlineGrid>
            {BREAKDOWN.map(([label, key]) => (
              <InlineGrid key={key} columns={3} gap="200">
                <Text as="span" fontWeight={key === "net" ? "semibold" : "regular"}>
                  {label}
                </Text>
                <Text as="span" alignment="end" numeric>
                  {payout.computed?.[key] ?? ""}
                </Text>
                <Text as="span" alignment="end" numeric>
                  {reported[key] ?? ""}
                </Text>
              </InlineGrid>
            ))}
          </BlockStack>
        </Card>
        <Card>
          <Select
            label="Match state"
            options={[
              { label: `All (${total})`, value: "" },
              ...MATCH_STATES.map((state) => ({
                label: `${state} (${counts[state]})`,
                value: state,
              })),
            ]}
            value={filters.matchState ?? ""}
            onChange={(value) => setParam("matchState", value)}
          />
        </Card>
        <Card padding="0">
          {lines.length === 0 ? (
            <EmptyState
              heading={filters.matchState ? "No lines in this state" : "No lines synced yet"}
              action={
                filters.matchState
                  ? { content: "Show all lines", onAction: () => setSearchParams({}) }
                  : undefined
              }
              image=""
            />
          ) : (
            <IndexTable
              resourceName={{ singular: "line", plural: "lines" }}
              itemCount={lines.length}
              selectable={false}
              headings={[
                { title: "Date" },
                { title: "Type" },
                { title: "Source" },
                { title: "Amount", alignment: "end" },
                { title: "Fee", alignment: "end" },
                { title: "Net", alignment: "end" },
                { title: "Match" },
              ]}
            >
              {lines.map((line, index) => (
                <IndexTable.Row id={line.id} key={line.id} position={index}>
                  <IndexTable.Cell>{line.transactionDate.slice(0, 10)}</IndexTable.Cell>
                  <IndexTable.Cell>{line.type}</IndexTable.Cell>
                  <IndexTable.Cell>
                    <SourceCell source={line.source} />
                  </IndexTable.Cell>
                  <AmountCell value={line.amount} />
                  <AmountCell value={line.fee} />
                  <AmountCell value={line.net} />
                  <IndexTable.Cell>
                    <BlockStack gap="100">
                      <MatchBadge state={line.matchState} />
                      {line.matchReason ? (
                        <Text as="span" variant="bodySm" tone="subdued">
                          {MATCH_REASONS[line.matchReason] ?? line.matchReason}
                        </Text>
                      ) : null}
                    </BlockStack>
                  </IndexTable.Cell>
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

type Source = ReturnType<typeof useLoaderData<typeof loader>>["lines"][number]["source"];

function SourceCell({ source }: { source: Source }) {
  if (!source) return <Text as="span">Unresolved</Text>;
  if ("label" in source) return <Text as="span">{source.label}</Text>;

  const url = orderAdminUrl(source.orderGid);
  const name = source.orderName ?? "Order not synced";

  return url ? (
    <Link url={url} target="_top" removeUnderline>
      {name}
    </Link>
  ) : (
    <Text as="span">{name}</Text>
  );
}

// A missing payout gets its own message; anything else, including the auth
// responses the embedded app relies on, goes to the package's boundary.
export function ErrorBoundary() {
  const error = useRouteError();

  if (!isRouteErrorResponse(error) || error.status !== 404) return boundary.error(error);

  return (
    <Page backAction={{ content: "Payouts", url: "/app" }} title="Payout">
      <Banner tone="warning">
        <Text as="p">This payout does not exist.</Text>
      </Banner>
    </Page>
  );
}
