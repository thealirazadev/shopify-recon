import type { LoaderFunctionArgs } from "react-router";

import db from "~/db.server";
import {
  csvHeaders,
  journalRows,
  parseExportRange,
  payoutReferences,
  skippedTrailer,
  toCsv,
  UnbalancedJournalError,
} from "~/lib/csv.server";
import { apiError, newRequestId } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { authenticate } from "~/shopify.server";

/**
 * Every settled payout in a shop-local date range, one journal set each,
 * ordered by payout date. Pending payouts are counted in a trailing comment
 * rather than exported, and failed or canceled ones contribute no rows.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const requestId = newRequestId();
  const range = parseExportRange(new URL(request.url).searchParams);

  if (!range.ok) {
    return Response.json(apiError("INVALID_INPUT", range.message, requestId), { status: 400 });
  }

  // Every payout on these dates, so each keeps the reference it has in a single export.
  const payouts = await db.payout.findMany({
    where: { shop: session.shop, payoutDate: { gte: range.from, lte: range.to } },
    orderBy: [{ payoutDate: "asc" }, { issuedAt: "asc" }, { id: "asc" }],
  });
  const references = payoutReferences(payouts);
  const settled = payouts.filter((payout) => payout.reconStatus !== "pending");
  const skipped = payouts.filter(
    (payout) =>
      payout.reconStatus === "pending" &&
      payout.status !== "failed" &&
      payout.status !== "canceled",
  ).length;

  try {
    const rows = settled.flatMap((payout) => journalRows(payout, references.get(payout.id) ?? ""));

    return new Response(toCsv(rows, skippedTrailer(skipped)), {
      headers: csvHeaders(`recon-${session.shop}-${range.from}-${range.to}.csv`),
    });
  } catch (error) {
    logger.error("export.unbalanced", {
      shop: session.shop,
      requestId,
      payoutId: error instanceof UnbalancedJournalError ? error.payoutId : null,
      differenceMinor:
        error instanceof UnbalancedJournalError ? error.differenceMinor.toString() : null,
      error: error instanceof Error ? error.message : String(error),
    });

    return Response.json(
      apiError(
        "INTERNAL",
        "A payout in this range does not balance, so nothing was exported.",
        requestId,
      ),
      { status: 500 },
    );
  }
}
