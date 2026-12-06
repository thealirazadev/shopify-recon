// Validation and display for the four operator settings on the Shop row. The
// contract stores integers (basis points, minor units, days); the screen shows
// percentages and amounts, so the conversions live here, next to the limits,
// and the server validates whatever arrives.

import type { ReconSettings } from "./anomalies";
import { formatMoney, parseMoney } from "./money";

export type SettingsField = keyof ReconSettings;

export const SETTINGS_FIELDS: ReadonlyArray<SettingsField> = [
  "feePercentBps",
  "feeFixedMinor",
  "feeToleranceBps",
  "agingWindowDays",
];

const LIMITS: Record<SettingsField, { min: number; max: number }> = {
  feePercentBps: { min: 0, max: 2000 },
  feeFixedMinor: { min: 0, max: 10000 },
  feeToleranceBps: { min: 0, max: 500 },
  agingWindowDays: { min: 1, max: 90 },
};

export type SettingsResult =
  { ok: true; settings: ReconSettings } | { ok: false; field: SettingsField; message: string };

/** "2.9" -> 290. Null unless it is a non-negative percentage with at most two decimals. */
export function percentToBps(text: string): number | null {
  const match = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(text.trim());

  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : null;
}

/** 290 -> "2.90". Exact for every integer. */
export function bpsToPercent(bps: number): string {
  return `${Math.trunc(bps / 100)}.${String(bps % 100).padStart(2, "0")}`;
}

/** The value a field shows on screen, in percent, shop currency, or days. */
export function displayValue(field: SettingsField, value: number, currency: string): string {
  if (field === "feeFixedMinor") return formatMoney(BigInt(value), currency);
  if (field === "agingWindowDays") return String(value);
  return bpsToPercent(value);
}

/** The inverse of displayValue; null when the text cannot be converted. */
export function storedValue(field: SettingsField, text: string, currency: string): number | null {
  if (field === "feePercentBps" || field === "feeToleranceBps") return percentToBps(text);
  if (field === "agingWindowDays") return /^\d+$/.test(text.trim()) ? Number(text) : null;

  try {
    const minor = parseMoney(text.trim(), currency);
    return minor >= 0n && minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
  } catch {
    return null;
  }
}

function rangeMessage(field: SettingsField, currency: string): string {
  const { min, max } = LIMITS[field];
  const show = (value: number) => displayValue(field, value, currency);

  switch (field) {
    case "feePercentBps":
      return `Expected fee percent must be between ${show(min)}% and ${show(max)}%, with at most two decimals.`;
    case "feeFixedMinor":
      return `Fixed fee must be between ${show(min)} and ${show(max)} ${currency}.`;
    case "feeToleranceBps":
      return `Fee tolerance must be between ${show(min)}% and ${show(max)}%, with at most two decimals.`;
    case "agingWindowDays":
      return `Aging window must be between ${min} and ${max} days.`;
  }
}

/**
 * Server-side validation of the stored integers. `currency` only shapes the
 * error message for the fixed fee.
 */
export function parseSettings(
  get: (name: SettingsField) => unknown,
  currency: string,
): SettingsResult {
  const settings = {} as Record<SettingsField, number>;

  for (const field of SETTINGS_FIELDS) {
    const raw = get(field);
    const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    const { min, max } = LIMITS[field];

    if (!(value >= min && value <= max)) {
      return { ok: false, field, message: rangeMessage(field, currency) };
    }

    settings[field] = value;
  }

  return { ok: true, settings };
}
