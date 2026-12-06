// Badges and cells shared by the payout list and the payout detail screen, so
// a status reads the same wherever it appears.

import { Badge, IndexTable, Text } from "@shopify/polaris";

const RECON_TONES: Record<string, "success" | "info" | "critical" | undefined> = {
  reconciled: "success",
  pending: "info",
  variance: "critical",
};

const PAYOUT_TONES: Record<string, "attention" | "critical" | undefined> = {
  scheduled: "attention",
  in_transit: "attention",
  failed: "critical",
};

const MATCH_TONES: Record<string, "success" | "warning" | "critical" | undefined> = {
  matched: "success",
  partial: "warning",
  unmatched: "critical",
};

export function ReconBadge({ status }: { status: string }) {
  return <Badge tone={RECON_TONES[status]}>{status}</Badge>;
}

export function PayoutStatusBadge({ status }: { status: string }) {
  return <Badge tone={PAYOUT_TONES[status]}>{status}</Badge>;
}

export function MatchBadge({ state }: { state: string }) {
  return <Badge tone={MATCH_TONES[state]}>{state}</Badge>;
}

export function AmountCell({ value }: { value: string | null | undefined }) {
  return (
    <IndexTable.Cell>
      <Text as="span" alignment="end" numeric>
        {value ?? ""}
      </Text>
    </IndexTable.Cell>
  );
}

/** True for a formatted amount other than zero, such as "-0.50" but not "0.00". */
export function isNonzero(value: string | null | undefined): value is string {
  return Boolean(value && /[1-9]/.test(value));
}
