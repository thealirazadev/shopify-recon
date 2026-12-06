import { useEffect, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  DataTable,
  FormLayout,
  InlineStack,
  Page,
  Text,
  TextField,
} from "@shopify/polaris";

import db from "~/db.server";
import { apiError, newRequestId } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import type { SettingsField } from "~/lib/settings";
import { displayValue, parseSettings, SETTINGS_FIELDS, storedValue } from "~/lib/settings";
import { authenticate } from "~/shopify.server";

const SETTINGS_SELECT = {
  currency: true,
  ianaTimezone: true,
  feePercentBps: true,
  feeFixedMinor: true,
  feeToleranceBps: true,
  agingWindowDays: true,
} as const;

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const [shop, runs] = await Promise.all([
    db.shop.findUnique({ where: { shop: session.shop }, select: SETTINGS_SELECT }),
    db.syncRun.findMany({
      where: { shop: session.shop },
      orderBy: { startedAt: "desc" },
      take: 20,
    }),
  ]);

  return { shop, runs };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const requestId = newRequestId();
  const shop = await db.shop.findUnique({
    where: { shop: session.shop },
    select: { currency: true },
  });

  if (!shop) {
    return data(apiError("NOT_FOUND", "Shop details have not loaded yet.", requestId), {
      status: 404,
    });
  }

  const form = await request.formData();
  const parsed = parseSettings((field) => form.get(field), shop.currency);

  if (!parsed.ok) {
    return data(apiError("INVALID_INPUT", parsed.message, requestId), { status: 400 });
  }

  await db.shop.update({ where: { shop: session.shop }, data: parsed.settings });
  logger.info("settings.updated", { shop: session.shop, requestId, ...parsed.settings });

  return { ok: true as const };
}

const LABELS: Record<SettingsField, { label: string; unit: "%" | "currency" | "days" }> = {
  feePercentBps: { label: "Expected fee percent", unit: "%" },
  feeFixedMinor: { label: "Fixed fee per charge", unit: "currency" },
  feeToleranceBps: { label: "Fee tolerance", unit: "%" },
  agingWindowDays: { label: "Aging window", unit: "days" },
};

const RUN_TONES: Record<string, "success" | "info" | "critical" | undefined> = {
  completed: "success",
  running: "info",
  failed: "critical",
};

export default function Settings() {
  const { shop, runs } = useLoaderData<typeof loader>();

  if (!shop) {
    return (
      <Page title="Settings">
        <Banner tone="warning" title="Shop details are still loading">
          <Text as="p">
            They come from Shopify on the first load. Reload this page in a moment.
          </Text>
        </Banner>
      </Page>
    );
  }

  const timeFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: shop.ianaTimezone,
  });

  return (
    <Page title="Settings">
      <BlockStack gap="400">
        <SettingsForm shop={shop} />
        <Card>
          <BlockStack gap="200">
            <Text as="h2" variant="headingMd">
              Shop
            </Text>
            <Text as="p">{`Payout currency: ${shop.currency}`}</Text>
            <Text as="p">{`Timezone: ${shop.ianaTimezone}`}</Text>
            <Text as="p" tone="subdued">
              Both come from Shopify and update on sync.
            </Text>
          </BlockStack>
        </Card>
        <Card>
          <BlockStack gap="200">
            <Text as="h2" variant="headingMd">
              Sync history
            </Text>
            {runs.length === 0 ? (
              <Text as="p" tone="subdued">
                No syncs have run yet.
              </Text>
            ) : (
              <DataTable
                columnContentTypes={[
                  "text",
                  "text",
                  "text",
                  "numeric",
                  "numeric",
                  "numeric",
                  "text",
                ]}
                headings={[
                  "Started",
                  "Trigger",
                  "Status",
                  "Payouts",
                  "Transactions",
                  "Orders",
                  "Error",
                ]}
                rows={runs.map((run) => [
                  timeFormat.format(new Date(run.startedAt)),
                  run.trigger,
                  <Badge key={run.id} tone={RUN_TONES[run.status]}>
                    {run.status}
                  </Badge>,
                  run.payoutsSeen,
                  run.transactionsSeen,
                  run.ordersSeen,
                  run.error ?? "",
                ])}
              />
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}

type ShopSettings = NonNullable<ReturnType<typeof useLoaderData<typeof loader>>["shop"]>;

function SettingsForm({ shop }: { shop: ShopSettings }) {
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const [values, setValues] = useState(
    () =>
      Object.fromEntries(
        SETTINGS_FIELDS.map((field) => [field, displayValue(field, shop[field], shop.currency)]),
      ) as Record<SettingsField, string>,
  );
  const failure = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const saved = fetcher.state === "idle" && fetcher.data && "ok" in fetcher.data;

  useEffect(() => {
    if (saved) shopify.toast.show("Settings saved. They apply on the next recon pass.");
  }, [saved, shopify]);

  // Sends the stored integers. Text that cannot be converted goes as typed, so
  // the server's message names the field.
  const save = () =>
    fetcher.submit(
      Object.fromEntries(
        SETTINGS_FIELDS.map((field) => [
          field,
          String(storedValue(field, values[field], shop.currency) ?? values[field]),
        ]),
      ),
      { method: "post" },
    );

  return (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Reconciliation
        </Text>
        {failure ? (
          <Banner tone="critical">
            <Text as="p">{failure.message}</Text>
          </Banner>
        ) : null}
        <FormLayout>
          {SETTINGS_FIELDS.map((field) => {
            const { label, unit } = LABELS[field];

            return (
              <TextField
                key={field}
                label={label}
                inputMode={unit === "days" ? "numeric" : "decimal"}
                autoComplete="off"
                value={values[field]}
                onChange={(value) => setValues((current) => ({ ...current, [field]: value }))}
                suffix={unit === "currency" ? shop.currency : unit}
              />
            );
          })}
        </FormLayout>
        <Text as="p" tone="subdued">
          Changes apply on the next recon pass.
        </Text>
        <InlineStack>
          <Button variant="primary" loading={fetcher.state !== "idle"} onClick={save}>
            Save
          </Button>
        </InlineStack>
      </BlockStack>
    </Card>
  );
}
