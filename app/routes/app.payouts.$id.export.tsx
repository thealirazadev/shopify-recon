import type { LoaderFunctionArgs } from "react-router";

import db from "~/db.server";
import {
  csvHeaders,
  journalRows,
  payoutReferences,
  toCsv,
  UnbalancedJournalError,
} from "~/lib/csv.server";
import { apiError, newRequestId } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { authenticate } from "~/shopify.server";

/** One payout's journal. Pending payouts are refused: incomplete data would mislead. */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const requestId = newRequestId();
  const payout = await db.payout.findFirst({ where: { id: params.id ?? "", shop: session.shop } });

  if (!payout) {
    return Response.json(apiError("NOT_FOUND", "This payout does not exist.", requestId), {
      status: 404,
    });
  }
  if (payout.reconStatus === "pending") {
    return Response.json(
      apiError("CONFLICT", "This payout has not settled, so it cannot be exported yet.", requestId),
      { status: 409 },
    );
  }

  const sameDay = await db.payout.findMany({
    where: { shop: session.shop, payoutDate: payout.payoutDate },
    orderBy: [{ issuedAt: "asc" }, { id: "asc" }],
    select: { id: true, payoutDate: true },
  });
  const reference = payoutReferences(sameDay).get(payout.id) ?? `PO-${payout.payoutDate}-1`;

  try {
    return new Response(toCsv(journalRows(payout, reference)), {
      headers: csvHeaders(`recon-${session.shop}-payout-${payout.payoutDate}.csv`),
    });
  } catch (error) {
    logger.error("export.unbalanced", {
      shop: session.shop,
      requestId,
      payoutId: payout.id,
      differenceMinor:
        error instanceof UnbalancedJournalError ? error.differenceMinor.toString() : null,
      error: error instanceof Error ? error.message : String(error),
    });

    return Response.json(
      apiError(
        "INTERNAL",
        "This payout's journal does not balance, so it was not exported.",
        requestId,
      ),
      { status: 500 },
    );
  }
}
