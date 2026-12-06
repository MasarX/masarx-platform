// Pure helpers for the Phase 6.F mobile ops surfaces (trip-nav, cash-drop,
// hold-queue, wallet, hub-pickup, today). Extracted from their screen
// files so unit tests can import them without pulling react-native into
// the jest unit runner.

import { getStrings, resolveLocaleCode } from "./i18n";
import { STATIC_NUMERAL_SYSTEM, formatNumber } from "./numeral-system-policy";

export function normalizeHubPickupCode(value: string): string {
  return value.replace(/[٠-٩۰-۹]/g, (digit) => {
    const zero = digit >= "۰" ? "۰" : "٠";
    return String.fromCharCode("0".charCodeAt(0) + digit.charCodeAt(0) - zero.charCodeAt(0));
  });
}

/**
 * Format an amount + currency code into a locale-aware string. Per the
 * MasarX AGENTS.md zero-hardcoding rule, screens must never embed the
 * `SAR`/`﷼` symbol as a string literal — they call this helper with the
 * resolved currency code from policy/profile. Falls back to the raw ISO
 * code when an unknown currency is supplied.
 *
 * Supported by default: SAR (﷼), USD ($), AED (د.إ), EUR (€), GBP (£).
 * Extend the symbol table here when a new market goes live.
 *
 * SAR resolves to the canonical Unicode rial sign U+FDFC (﷼) — this is
 * the single source of truth used by the FieldOps Mobile V2 design
 * (`docs/design/fieldops-mobile-v2/screens/flow-*.jsx` all render
 * `{amount} ﷼`). Production cutover keeps the symbol row-driven via
 * `mobile_wallet_locale_policy`.
 */
const CURRENCY_SYMBOL_TABLE: Readonly<Record<string, string>> = Object.freeze({
  SAR: "﷼",
  AED: "د.إ",
  USD: "$",
  EUR: "€",
  GBP: "£",
  KWD: "د.ك",
  BHD: "د.ب",
  QAR: "ر.ق",
  OMR: "ر.ع.",
});

/**
 * @deprecated No app code calls this; a trunk test still pins it. It is the
 * compact formatter's exact path in English: use formatMobileV2CurrencyCompact.
 */
export function formatMobileV2Currency(
  amount: number,
  currency: string,
  _options?: { readonly localized?: boolean },
): string {
  return formatMobileV2CurrencyCompact(amount, currency, { exact: true });
}

/** Isolate a mixed-direction display value from the surrounding text. */
export function isolateFieldOpsValue(value: string): string {
  return "\u2068" + value + "\u2069";
}

/** Short form of a saved decision or photo ID. */
export function shortFieldOpsId(value: string): string {
  return value.length <= 8 ? value : value.slice(0, 8);
}

/**
 * State label and decision line of a saved cash drop. The cash drop and COD
 * ledger screens show the same record, so both resolve it here. Each screen
 * passes its own time text until #1653 settles the time format.
 */
export function resolveSavedCashDropLines(
  drop: { readonly state: string; readonly decisionLogId: string },
  time: string,
  locale?: string,
): { readonly state: string; readonly decision: string } {
  const copy = getStrings(resolveLocaleCode(locale)).codLedgerCard;
  return {
    state: Object.hasOwn(copy.handoffStates, drop.state)
      ? copy.handoffStates[drop.state as keyof typeof copy.handoffStates]
      : copy.savedState,
    decision: copy.decisionSaved
      .replace("{id}", () => shortFieldOpsId(drop.decisionLogId))
      .replace("{time}", () => time),
  };
}

/**
 * Four places cover ISO currency minor units without displaying floating-point
 * noise in totals. `exact` keeps every digit of a saved amount instead.
 */
export function formatMobileV2Amount(
  amount: number,
  locale: string,
  options?: Intl.NumberFormatOptions & { readonly exact?: boolean },
): string {
  const { exact, ...format } = options ?? {};
  return formatNumber(STATIC_NUMERAL_SYSTEM, amount, locale, {
    maximumFractionDigits: 4,
    ...(exact ? { maximumSignificantDigits: 21 } : {}),
    ...format,
  });
}

export function formatMobileV2UnrecordedCod(amount: number, locale = "en"): string {
  const status = getStrings(resolveLocaleCode(locale)).eor.cashUnassigned;
  return `${formatMobileV2Amount(amount, locale, { exact: true, useGrouping: false })} · ${status}`;
}

/**
 * Every other number a FieldOps screen shows (counts, sequence numbers,
 * distances, minutes): bare `ar` gives Arabic-Indic digits, `ar_AE` and `en`
 * give Latin (#1761). Pass the raw display locale, not the catalog code, so
 * the region policy applies. No grouping, like the `String()` it replaces.
 */
export function formatMobileV2Number(value: number, locale?: string, options?: Intl.NumberFormatOptions): string {
  return formatNumber(STATIC_NUMERAL_SYSTEM, value, locale ?? "en", { useGrouping: false, ...options });
}

/**
 * Plain compact form used by chips / inline contexts where a full
 * Intl.NumberFormat string is too long (e.g. "12,345 ﷼"). The symbol
 * sits AFTER the value, matching the FieldOps Mobile V2 design.
 *
 * `options.grouped` controls the thousands separator. The design is not
 * uniform: COD-ledger amounts use a grouped value (`flow-pod.jsx` ScrCOD
 * `{s.cod.toLocaleString()} ﷼`) while route / map stop-row COD chips use
 * the raw value (`flow-route.jsx` `{s.cod} ﷼`). Defaults to `true`
 * (grouped) for backward compatibility; pass `grouped: false` for the
 * route/map raw-value chips.
 *
 * `options.locale` is the app locale: digits and separators follow it
 * (DESIGN.md section 9). Without one the value is English, never the
 * device locale.
 */
export function formatMobileV2CurrencyCompact(
  amount: number,
  currency: string | null | undefined,
  options?: { readonly grouped?: boolean; readonly locale?: string; readonly exact?: boolean },
): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const code = (currency ?? "").trim().toUpperCase();
  const sym = CURRENCY_SYMBOL_TABLE[code] ?? code;
  const value = formatMobileV2Amount(safe, options?.locale ?? "en", {
    useGrouping: options?.grouped !== false,
    exact: options?.exact,
  });
  return sym === "" ? value : `${value} ${sym}`;
}

/** A COD amount in one currency. */
export interface MobileV2CodTotal {
  readonly currency: string;
  readonly amount: number;
}

/**
 * #600: total COD per currency, in first-seen order. Amounts in different
 * currencies are never added together. Unrecorded currencies and non-positive amounts are skipped.
 */
export function totalMobileV2CodByCurrency(
  entries: ReadonlyArray<{ readonly currency: string | null; readonly amount: number }>,
): ReadonlyArray<MobileV2CodTotal> {
  const byCurrency = new Map<string, number>();
  for (const e of entries) {
    if (e.currency !== null && e.amount > 0) byCurrency.set(e.currency, (byCurrency.get(e.currency) ?? 0) + e.amount);
  }
  return Object.freeze(Array.from(byCurrency, ([currency, amount]) => Object.freeze({ currency, amount })));
}

export const MOBILE_V2_LEGACY_CASH_DROP_CURRENCY = "SAR";

interface MobileV2CodHandover {
  readonly amount: number;
  readonly currency: string;
}

/** Resolve the amount for a handover, which can record only one currency. */
export function resolveMobileV2CodHandover(
  totals: ReadonlyArray<{ readonly currency: string; readonly expected: number }>,
  fallback: MobileV2CodHandover,
): MobileV2CodHandover | null {
  if (totals.length > 1) return null;

  const total = totals[0];
  return {
    amount: Math.max(0, Math.floor(total?.expected ?? fallback.amount)),
    currency: total?.currency ?? fallback.currency,
  };
}

/**
 * Unit-system aware short formatting for distance/speed values.
 * Centralizes the kph/km/mph/mi suffix so screens never embed unit
 * literals — per AGENTS.md zero-hardcoding rule. Production callers
 * pass `unitSystem` resolved via `localization_policy.unit_system`.
 */
export type MobileV2UnitSystem = "metric" | "imperial";

export interface MobileV2UnitLabels {
  readonly distance: string;
  readonly speed: string;
}

const UNIT_LABEL_TABLE: Readonly<Record<MobileV2UnitSystem, MobileV2UnitLabels>> = Object.freeze({
  metric: Object.freeze({ distance: "km", speed: "kph" }),
  imperial: Object.freeze({ distance: "mi", speed: "mph" }),
});

export function resolveMobileV2UnitLabels(
  unitSystem: MobileV2UnitSystem | undefined,
): MobileV2UnitLabels {
  return UNIT_LABEL_TABLE[unitSystem ?? "metric"] ?? UNIT_LABEL_TABLE.metric;
}

export function formatMobileV2Distance(
  value: number,
  unitSystem?: MobileV2UnitSystem,
  decimals: number = 0,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  const labels = resolveMobileV2UnitLabels(unitSystem);
  const display = decimals > 0 ? safe.toFixed(decimals) : Math.round(safe).toString();
  return `${display} ${labels.distance}`;
}

export function formatMobileV2Speed(
  value: number,
  unitSystem?: MobileV2UnitSystem,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  const labels = resolveMobileV2UnitLabels(unitSystem);
  return `${Math.round(safe)} ${labels.speed}`;
}


/**
 * Format an integer minute count as "Xh Ym" / "Ym" / "Now" in the app
 * locale: words and units from the `trips` catalog, digits from Intl.
 * Used by mobile-v2-trip-nav-screen for the ETA hero label.
 */
export function formatMobileV2Eta(etaMin: number, locale?: string): string {
  const t = getStrings(resolveLocaleCode(locale)).trips;
  if (!Number.isFinite(etaMin) || etaMin <= 0) return t.etaNow;
  const total = Math.floor(etaMin);
  const digits = (n: number): string => formatMobileV2Number(n, locale);
  const minutes = digits(total % 60);
  if (total < 60) return t.etaMinutes.replace("{minutes}", () => minutes);
  return t.etaDuration
    .replace("{hours}", () => digits(Math.floor(total / 60)))
    .replace("{minutes}", () => minutes);
}

/**
 * A plain-number bay label in the FieldOps numerals for the locale (#1748):
 * bare `ar` gives Arabic-Indic, `ar_AE` and `en` give Latin. Digit by digit,
 * so leading zeros stay; any other bay label is shown as it is.
 */
export function formatMobileV2Bay(bay: string, locale?: string): string {
  if (!/^\d+$/.test(bay)) return bay;
  return bay.replace(/\d/g, (digit) => formatNumber(STATIC_NUMERAL_SYSTEM, Number(digit), locale ?? "en"));
}

/**
 * Cash drop variance state. `countedSar - expectedSar` with a boolean
 * gate that flips success/primary on the submit CTA and toggles the
 * supervisor-approval card visibility.
 */
export interface MobileV2CashVariance {
  readonly variance: number;
  readonly hasVariance: boolean;
}

export function computeMobileV2CashVariance(
  countedSar: number,
  expectedSar: number,
): MobileV2CashVariance {
  const safeCounted = Number.isFinite(countedSar) ? countedSar : 0;
  const safeExpected = Number.isFinite(expectedSar) ? expectedSar : 0;
  const variance = safeCounted - safeExpected;
  return Object.freeze({ variance, hasVariance: variance !== 0 });
}

/**
 * Clamp a "Counted SAR" nudger so the value never dips below zero.
 * Used by the cash-drop adjust nudger row (-100/-10/-1/+1/+10/+100).
 */
export function applyMobileV2CashAdjust(currentSar: number, deltaSar: number): number {
  const cur = Number.isFinite(currentSar) ? currentSar : 0;
  const d = Number.isFinite(deltaSar) ? deltaSar : 0;
  return Math.max(0, cur + d);
}

/**
 * Compute minutes elapsed since an epoch ms timestamp, floored at 0.
 * Used by mobile-v2-hold-queue-screen for the "Nm on hold" ribbon.
 */
export function minutesSinceMs(atMs: number, nowMs: number = Date.now()): number {
  if (!Number.isFinite(atMs) || !Number.isFinite(nowMs)) return 0;
  const delta = nowMs - atMs;
  if (delta <= 0) return 0;
  return Math.round(delta / 60_000);
}
