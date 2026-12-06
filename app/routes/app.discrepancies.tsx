import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import {
  Badge,
  BlockStack,
  Button,
  ButtonGroup,
  Card,
  DescriptionList,
  EmptyState,
  IndexTable,
  InlineStack,
  Modal,
  Page,
  Pagination,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";

import db from "~/db.server";
import type { SubjectContext } from "~/lib/discrepancy-queue";
import {
  CONFLICT_MESSAGES,
  detailRows,
  DISCREPANCY_STATUSES,
  DISCREPANCY_TYPES,
  NOTE_MAX_LENGTH,
  parseQueueAction,
  planQueueUpdate,
  subjectLabel,
} from "~/lib/discrepancy-queue";
import { apiError, newRequestId } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { authenticate } from "~/shopify.server";

const PAGE_SIZE = 50;

interface SubjectRef {
  subjectType: string;
  subjectId: string;
}

/** Labels for one page of rows, in at most five queries whatever the page holds. */
async function subjectContexts(
  shop: string,
  rows: ReadonlyArray<SubjectRef>,
): Promise<Map<string, SubjectContext>> {
  const idsOf = (type: string) =>
    rows.filter((row) => row.subjectType === type).map((row) => row.subjectId);

  const [payouts, lines, transactions] = await Promise.all([
    db.payout.findMany({
      where: { shop, id: { in: idsOf("payout") } },
      select: { id: true, payoutDate: true },
    }),
    db.balanceTransaction.findMany({
      where: { shop, id: { in: idsOf("balance_transaction") } },
      select: {
        id: true,
        type: true,
        associatedOrderGid: true,
        payout: { select: { payoutDate: true } },
      },
    }),
    db.orderTransaction.findMany({
      where: { shop, id: { in: idsOf("order_transaction") } },
      select: { id: true, kind: true, order: { select: { name: true } } },
    }),
  ]);
  const orderGids = lines.flatMap((line) =>
    line.associatedOrderGid ? [line.associatedOrderGid] : [],
  );
  const orders = orderGids.length
    ? await db.order.findMany({
        where: { shop, shopifyGid: { in: orderGids } },
        select: { shopifyGid: true, name: true },
      })
    : [];
  const orderNames = new Map(orders.map((order) => [order.shopifyGid, order.name]));
  const contexts = new Map<string, SubjectContext>();

  for (const payout of payouts) {
    contexts.set(`payout:${payout.id}`, { payoutDate: payout.payoutDate });
  }
  for (const line of lines) {
    contexts.set(`balance_transaction:${line.id}`, {
      lineType: line.type,
      payoutDate: line.payout.payoutDate,
      orderName: line.associatedOrderGid ? orderNames.get(line.associatedOrderGid) : undefined,
    });
  }
  for (const transaction of transactions) {
    contexts.set(`order_transaction:${transaction.id}`, {
      transactionKind: transaction.kind,
      orderName: transaction.order.name,
    });
  }

  return contexts;
}

function parseDetail(detailJson: string): Record<string, string> {
  try {
    return JSON.parse(detailJson) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const type = params.get("type") || null;
  const status = params.get("status") || "open";
  const page = Math.max(1, Number.parseInt(params.get("page") ?? "", 10) || 1);
  const scope = { shop: session.shop, ...(type ? { type } : {}) };

  const [shop, rows, grouped] = await Promise.all([
    db.shop.findUnique({
      where: { shop: session.shop },
      select: { currency: true, ianaTimezone: true },
    }),
    db.discrepancy.findMany({
      where: { ...scope, status },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE + 1,
    }),
    db.discrepancy.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
  ]);
  const pageRows = rows.slice(0, PAGE_SIZE);
  const contexts = await subjectContexts(session.shop, pageRows);
  const counts = Object.fromEntries(DISCREPANCY_STATUSES.map((value) => [value, 0]));

  for (const group of grouped) counts[group.status] = group._count._all;

  return {
    filters: { type, status },
    currency: shop?.currency ?? "USD",
    timeZone: shop?.ianaTimezone ?? "UTC",
    counts,
    page: { current: page, hasNext: rows.length > PAGE_SIZE },
    discrepancies: pageRows.map((row) => {
      const detail = parseDetail(row.detailJson);

      return {
        id: row.id,
        type: row.type,
        status: row.status,
        subject: {
          type: row.subjectType,
          id: row.subjectId,
          label: subjectLabel(row.subjectType, contexts.get(`${row.subjectType}:${row.subjectId}`)),
        },
        summary: detail.summary ?? "",
        detail,
        note: row.note,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        resolvedAt: row.resolvedAt,
      };
    }),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const requestId = newRequestId();
  const form = await request.formData();
  const parsed = parseQueueAction((name) => form.get(name));

  if (!parsed.ok) {
    return data(apiError("INVALID_INPUT", parsed.message, requestId), { status: 400 });
  }

  const { intent, discrepancyId } = parsed.action;
  const plan = planQueueUpdate(parsed.action, new Date());
  const { count } = await db.discrepancy.updateMany({
    where: {
      id: discrepancyId,
      shop: session.shop,
      ...(plan.from ? { status: { in: [...plan.from] } } : {}),
    },
    data: plan.data,
  });

  if (count === 0) {
    const exists = await db.discrepancy.findFirst({
      where: { id: discrepancyId, shop: session.shop },
      select: { id: true },
    });

    return exists
      ? data(apiError("CONFLICT", CONFLICT_MESSAGES[intent], requestId), { status: 409 })
      : data(apiError("NOT_FOUND", "This discrepancy no longer exists.", requestId), {
          status: 404,
        });
  }

  logger.info("discrepancy.updated", { shop: session.shop, requestId, discrepancyId, intent });

  return { ok: true as const };
}

type Discrepancy = ReturnType<typeof useLoaderData<typeof loader>>["discrepancies"][number];

const TYPE_LABELS: Record<string, string> = {
  payout_variance: "Payout variance",
  unmatched_transaction: "Unmatched transaction",
  missing_from_payout: "Missing from payout",
  fee_anomaly: "Fee anomaly",
  net_mismatch: "Net mismatch",
  currency_mismatch: "Currency mismatch",
};

const STATUS_LABELS: Record<string, string> = {
  open: "Open",
  resolved: "Resolved",
  auto_resolved: "Auto-resolved",
};

const DONE_MESSAGES = { resolve: "Resolved", reopen: "Reopened", annotate: "Note saved" };

export default function DiscrepancyQueue() {
  const { filters, currency, timeZone, counts, page, discrepancies } =
    useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const sentIntent = useRef<keyof typeof DONE_MESSAGES>("resolve");
  const [editing, setEditing] = useState<{ row: Discrepancy; resolve: boolean } | null>(null);
  const [note, setNote] = useState("");
  const busy = fetcher.state !== "idle";
  const result = fetcher.state === "idle" ? fetcher.data : undefined;

  useEffect(() => {
    if (!result) return;
    if ("error" in result) {
      shopify.toast.show(result.error.message, { isError: true });
    } else {
      shopify.toast.show(DONE_MESSAGES[sentIntent.current]);
      setEditing(null);
    }
  }, [result, shopify]);

  const timeFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });

  const submit = (intent: keyof typeof DONE_MESSAGES, row: Discrepancy, withNote?: string) => {
    sentIntent.current = intent;
    fetcher.submit(
      { intent, discrepancyId: row.id, ...(withNote === undefined ? {} : { note: withNote }) },
      { method: "post" },
    );
  };

  const setFilter = (key: "type" | "status", value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("page");
    setSearchParams(next);
  };

  const goToPage = (target: number) => {
    const next = new URLSearchParams(searchParams);
    next.set("page", String(target));
    setSearchParams(next);
  };

  const openEditor = (row: Discrepancy, resolve: boolean) => {
    setNote(row.note ?? "");
    setEditing({ row, resolve });
  };

  const filtered = Boolean(filters.type) || filters.status !== "open";

  return (
    <Page title="Discrepancies">
      <BlockStack gap="400">
        <Card>
          <BlockStack gap="300">
            <InlineStack gap="400" wrap>
              <Select
                label="Type"
                options={[
                  { label: "All types", value: "" },
                  ...DISCREPANCY_TYPES.map((value) => ({ label: TYPE_LABELS[value], value })),
                ]}
                value={filters.type ?? ""}
                onChange={(value) => setFilter("type", value)}
              />
              <Select
                label="Status"
                options={DISCREPANCY_STATUSES.map((value) => ({
                  label: `${STATUS_LABELS[value]} (${counts[value]})`,
                  value,
                }))}
                value={filters.status}
                onChange={(value) => setFilter("status", value === "open" ? "" : value)}
              />
            </InlineStack>
          </BlockStack>
        </Card>
        <Card padding="0">
          {discrepancies.length === 0 ? (
            <EmptyState
              heading={
                filtered ? "No results for these filters" : "Nothing open - all payouts check out"
              }
              action={
                filtered
                  ? { content: "Clear filters", onAction: () => setSearchParams({}) }
                  : undefined
              }
              image=""
            />
          ) : (
            <IndexTable
              resourceName={{ singular: "discrepancy", plural: "discrepancies" }}
              itemCount={discrepancies.length}
              selectable={false}
              headings={[
                { title: "Type" },
                { title: "Subject" },
                { title: "Summary" },
                { title: "First seen" },
                { title: "Last seen" },
                { title: "Status" },
                { title: "Actions" },
              ]}
            >
              {discrepancies.map((row, index) => (
                <IndexTable.Row id={row.id} key={row.id} position={index}>
                  <IndexTable.Cell>
                    <Badge>{TYPE_LABELS[row.type] ?? row.type}</Badge>
                  </IndexTable.Cell>
                  <IndexTable.Cell>{row.subject.label}</IndexTable.Cell>
                  <IndexTable.Cell>
                    <BlockStack gap="100">
                      <Text as="span">{row.summary}</Text>
                      {row.note ? (
                        <Text as="span" tone="subdued">
                          {`Note: ${row.note}`}
                        </Text>
                      ) : null}
                    </BlockStack>
                  </IndexTable.Cell>
                  <IndexTable.Cell>{timeFormat.format(new Date(row.firstSeenAt))}</IndexTable.Cell>
                  <IndexTable.Cell>{timeFormat.format(new Date(row.lastSeenAt))}</IndexTable.Cell>
                  <IndexTable.Cell>
                    <Badge tone={row.status === "open" ? "critical" : undefined}>
                      {STATUS_LABELS[row.status] ?? row.status}
                    </Badge>
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <ButtonGroup>
                      {row.status === "resolved" ? null : (
                        <Button disabled={busy} onClick={() => openEditor(row, true)}>
                          Resolve
                        </Button>
                      )}
                      {row.status === "open" ? null : (
                        <Button disabled={busy} onClick={() => submit("reopen", row)}>
                          Reopen
                        </Button>
                      )}
                      <Button
                        variant="plain"
                        disabled={busy}
                        onClick={() => openEditor(row, false)}
                      >
                        Note
                      </Button>
                    </ButtonGroup>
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
              onPrevious={() => goToPage(page.current - 1)}
              hasNext={page.hasNext}
              onNext={() => goToPage(page.current + 1)}
            />
          </InlineStack>
        ) : null}
      </BlockStack>
      {editing ? (
        <Modal
          open
          onClose={() => setEditing(null)}
          title={editing.resolve ? "Resolve discrepancy" : "Edit note"}
          primaryAction={{
            content: editing.resolve ? "Resolve" : "Save note",
            loading: busy,
            onAction: () => submit(editing.resolve ? "resolve" : "annotate", editing.row, note),
          }}
          secondaryActions={[{ content: "Cancel", onAction: () => setEditing(null) }]}
        >
          <Modal.Section>
            <BlockStack gap="300">
              <Text as="p">{editing.row.summary}</Text>
              <DescriptionList
                items={detailRows(editing.row.detail, currency).map((item) => ({
                  term: item.label,
                  description: item.value,
                }))}
              />
              <TextField
                label={editing.resolve ? "Note (optional)" : "Note"}
                value={note}
                onChange={setNote}
                multiline={3}
                maxLength={NOTE_MAX_LENGTH}
                showCharacterCount
                autoComplete="off"
              />
            </BlockStack>
          </Modal.Section>
        </Modal>
      ) : null}
    </Page>
  );
}
