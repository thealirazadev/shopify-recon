import type { ActionFunctionArgs } from "react-router";

import db from "~/db.server";
import { logger } from "~/lib/logger.server";
import { actionForTopic, payloadMatchesShop, scopeFromPayload } from "~/lib/webhook-topics";
import { requestSync } from "~/sync/poller.server";
import { authenticate } from "~/shopify.server";

// Single endpoint for every registered topic. authenticate.webhook verifies
// the HMAC before the dispatch below runs and answers 401 itself on a bad
// signature; the catch only exists so the rejection is logged. Handlers stay
// fast and side-effect-light: they write or delete rows, never sync inline.
export async function action({ request }: ActionFunctionArgs) {
  let webhook;

  try {
    webhook = await authenticate.webhook(request);
  } catch (error) {
    if (error instanceof Response && error.status === 401) {
      logger.warn("webhook.invalid_hmac", {
        shop: request.headers.get("x-shopify-shop-domain") ?? undefined,
        topic: request.headers.get("x-shopify-topic") ?? undefined,
      });
    }

    throw error;
  }

  const { topic, shop, payload } = webhook;

  const webhookAction = actionForTopic(topic);

  logger.info("webhook.received", { shop, topic });

  if (!payloadMatchesShop(webhookAction, payload, shop)) {
    // Retrying cannot change a signed body, so acknowledge and do nothing.
    logger.warn("webhook.shop_mismatch", { shop, topic });

    return new Response(null, { status: 200 });
  }

  try {
    switch (webhookAction) {
      case "uninstall": {
        await db.session.deleteMany({ where: { shop } });
        await db.syncRun.updateMany({
          where: { shop, status: "running" },
          data: { status: "failed", error: "App uninstalled", finishedAt: new Date() },
        });
        logger.info("webhook.uninstall_handled", { shop, topic });
        break;
      }

      case "update-scope": {
        const scope = scopeFromPayload(payload);

        if (scope === null) {
          logger.warn("webhook.scopes_unreadable", { shop, topic });
          break;
        }

        await db.session.updateMany({ where: { shop }, data: { scope } });
        break;
      }

      case "sync-trigger": {
        // Fast and side-effect-light by design: record the trigger and answer
        // 200. The poller starts the run within seconds.
        requestSync(shop);
        logger.info("webhook.sync_requested", { shop, topic });
        break;
      }

      case "acknowledge-data-request":
      case "acknowledge-customer-redact": {
        // The mirror stores no customer-identifying fields, so there is
        // nothing to hand over or erase; acknowledge the request.
        logger.info("webhook.compliance_acknowledged", { shop, topic });
        break;
      }

      case "shop-redact": {
        // Children before parents: BalanceTransaction references Payout, and
        // OrderTransaction and Refund reference Order. One transaction, so a
        // failure cannot leave half the shop's rows behind; Shopify retries.
        await db.$transaction([
          db.discrepancy.deleteMany({ where: { shop } }),
          db.balanceTransaction.deleteMany({ where: { shop } }),
          db.payout.deleteMany({ where: { shop } }),
          db.orderTransaction.deleteMany({ where: { shop } }),
          db.refund.deleteMany({ where: { shop } }),
          db.order.deleteMany({ where: { shop } }),
          db.syncRun.deleteMany({ where: { shop } }),
          db.syncCursor.deleteMany({ where: { shop } }),
          db.shop.deleteMany({ where: { shop } }),
          db.session.deleteMany({ where: { shop } }),
        ]);
        logger.info("webhook.shop_redacted", { shop, topic });
        break;
      }

      default: {
        logger.warn("webhook.unhandled_topic", { shop, topic });
      }
    }

    return new Response(null, { status: 200 });
  } catch (error) {
    logger.error("webhook.processing_failed", {
      shop,
      topic,
      error: error instanceof Error ? error.message : String(error),
    });

    return new Response(null, { status: 500 });
  }
}
