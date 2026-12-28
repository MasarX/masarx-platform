// Pure helpers for the Phase 6.F mobile ops surfaces (trip-nav, cash-drop,
// hold-queue, wallet, hub-pickup, today). Extracted from their screen
// files so unit tests can import them without pulling react-native into
// the jest unit runner.

import {
  createFieldOpsTimeFormatter,
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { STATIC_NUMERAL_SYSTEM, formatNumber } from "./numeral-system-policy";

/**
 * Format an amount + currency code into a locale-aware string. Per the
 * MasarX AGENTS.md zero-hardcoding rule, screens must never embed a
 * currency symbol as a string literal — they call this helper with the
 * resolved currency code from policy/profile. Falls back to the raw ISO
 * code when an unknown currency is supplied.
 *
 * Supported by default: SAR (SAR), USD ($), AED (د.إ), EUR (€), GBP (£).
 * Extend the symbol table here when a new market goes live.
 *
 * SAR resolves to `"SAR"` rather than U+FDFC (`﷼`): U+FDFC is absent from
 * the web Arabic font stack and renders as a missing-glyph tofu box (`□`),
 * whereas `"SAR"` renders cleanly in every Latin/Arabic font and matches
 * COD Ledger's header pill/subtitle and End of Route Reconciliation
 * (`DESIGN.md` §4 Cash Handover, #2063). Production cutover keeps the
 * symbol row-driven via `mobile_wallet_locale_policy`.
 */
const CURRENCY_SYMBOL_TABLE: Readonly<Record<string, string>> = Object.freeze({
  SAR: "SAR",
  AED: "د.إ",
  USD: "$",
  EUR: "€",
  GBP: "£",
  KWD: "د.ك",
  BHD: "د.ب",
  QAR: "ر.ق",
  OMR: "ر.ع.",
});

/** Resolve an ISO currency code to its compact display symbol, falling back to the normalized ISO code. */
export function resolveMobileV2CurrencySymbol(currency: string | null | undefined): string {
  const code = (currency ?? "").trim().toUpperCase();
  return CURRENCY_SYMBOL_TABLE[code] ?? code;
}

/**
 * @deprecated No app code calls this; a trunk test still pins it. Delegates to
 * formatMobileV2CurrencyCompact's exact path: `localized: false` forces English
 * compact formatting, while `localized: true` (default) uses `options.locale`
 * (defaulting to `ar-SA`). Use formatMobileV2CurrencyCompact directly.
 */
export function formatMobileV2Currency(
  amount: number,
  currency: string,
  options?: { readonly localized?: boolean; readonly locale?: string },
): string {
  const locale = options?.localized === false ? "en" : (options?.locale ?? "ar-SA");
  return formatMobileV2CurrencyCompact(amount, currency, { exact: true, locale });
}

/** Isolate a mixed-direction display value from the surrounding text. */
export { isolateFieldOpsValue } from "./i18n";

/** Short form of a saved decision or photo ID. */
export function shortFieldOpsId(value: string): string {
  return value.length <= 8 ? value : value.slice(0, 8);
}

const FIELDOPS_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Format an app-bar header identifier so a raw 36-character UUID never leaks
 * into a single-line subtitle or truncates trailing status/counts (#2576).
 *
 * - Non-UUID human codes (e.g. "RT-2026-0502-A", "RT-4f8c9a12", "PCK-7741",
 *   "TRIP-9913") pass through trimmed and unchanged.
 * - Canonical UUIDs format as `<uuidPrefix>-<first 6 hex uppercase>` when a
 *   prefix is given (matching `v_route_run_directory`'s `RUN-XXXXXX` shape),
 *   or return `""` so callers omit raw internal IDs when no short code exists.
 */
export function formatMobileV2HeaderCode(
  value: string | null | undefined,
  uuidPrefix?: string,
): string {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return "";
  if (!FIELDOPS_UUID_RE.test(trimmed)) return trimmed;
  if (!uuidPrefix) return "";
  return `${uuidPrefix}-${trimmed.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

export interface MobileV2PreShiftSubtitleInput {
  /** Resolved human-readable route/shift label when available (e.g. "RT-2026-0502-A" or "RT-4f8c9a12"). */
  readonly routeDisplayCode?: string | null;
  /** Active route run identifier (canonical UUID in live mode, or human run code). */
  readonly routeRunId?: string | null;
  /** Active driver shift ops session identifier (canonical UUID in live mode). */
  readonly opsSessionId?: string | null;
  /** Total stops assigned to the active route. */
  readonly stopCount: number;
  /** Full display locale ("en", "ar-SA", "ar-AE") for catalog selection, numerals, and bidi isolation. */
  readonly locale?: string;
}

/**
 * Format the FieldOps V2 pre-shift readiness app-bar subtitle (#2576).
 *
 * Prefers a short human-readable route display code, formats a raw route-run
 * UUID into `RUN-XXXXXX` when no display code is supplied, and falls back to
 * localized `shiftActive` / `shiftNotStarted` labels instead of exposing a raw
 * ops-session UUID so the localized stop count always remains visible.
 */
export function formatMobileV2PreShiftSubtitle(
  input: MobileV2PreShiftSubtitleInput,
): string {
  const displayLocale = input.locale ?? "en";
  const headerStrings = getStrings(resolveLocaleCode(displayLocale)).header;
  const safeStopCount = Number.isFinite(input.stopCount)
    ? Math.max(0, Math.round(input.stopCount))
    : 0;
  const shiftLabel =
    formatMobileV2HeaderCode(input.routeDisplayCode, "RUN") ||
    formatMobileV2HeaderCode(input.routeRunId, "RUN") ||
    formatMobileV2HeaderCode(input.opsSessionId) ||
    ((input.opsSessionId ?? "").trim() !== ""
      ? headerStrings.shiftActive
      : headerStrings.shiftNotStarted);
  const template = selectFieldOpsPluralForm(
    headerStrings,
    "preShift",
    displayLocale,
    safeStopCount,
  );
  return formatFieldOpsTemplate(
    template,
    {
      shift: shiftLabel,
      count: formatMobileV2Number(safeStopCount, displayLocale),
    },
    displayLocale,
  );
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
 * Localized cleaning cadence label for pre-shift readiness:
 * `hours <= 0` renders the catalog's every-shift phrase; positive hours use the
 * CLDR plural family with locale-appropriate numerals via `formatMobileV2Number`.
 */
export function formatFieldOpsCleaningCadence(hours: number, displayLocale = "en"): string {
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).preShiftGateScreen;
  const safeHours = Number.isFinite(hours) ? Math.max(0, Math.round(hours)) : 0;
  if (safeHours <= 0) {
    return copy.cleaningCadenceEveryShift;
  }
  const template = selectFieldOpsPluralForm(
    copy,
    "cleaningCadenceHours",
    displayLocale,
    safeHours,
  );
  return formatFieldOpsTemplate(
    template,
    { hours: formatMobileV2Number(safeHours, displayLocale) },
    displayLocale,
  );
}

export type MobileV2CurrencyDisplay = "symbol" | "code" | "intl-code";

export interface MobileV2CurrencyCompactOptions {
  readonly grouped?: boolean;
  readonly locale?: string;
  readonly exact?: boolean;
  readonly currencyDisplay?: MobileV2CurrencyDisplay;
  readonly signDisplay?: Intl.NumberFormatOptions["signDisplay"];
}

/**
 * Unified money amount + currency formatter for FieldOps surfaces.
 *
 * - `currencyDisplay: "symbol"` (default): compact `<amount> <symbol>` form
 *   used by chips and inline labels (e.g. "12,345 SAR", "100 د.إ").
 * - `currencyDisplay: "code"`: `<amount> <ISO>` form used by subtitles (e.g. "4,300 SAR").
 * - `currencyDisplay: "intl-code"`: `Intl.NumberFormat` currency-code form with
 *   the FieldOps numeral policy applied (e.g. "AED 40.25", "٤٠٫٢٥ AED").
 *
 * `options.grouped` controls the thousands separator (defaults to `true`; pass
 * `grouped: false` for route/map raw-value chips).
 * `options.signDisplay` delegates sign rendering to `Intl.NumberFormat` so
 * positive and negative values share one sign mechanism across screens.
 * `options.locale` is the full display locale (`en`, `ar`, `ar-AE`, `ar-SA`):
 * digits and separators follow it (DESIGN.md section 9). Without one the value
 * is English, never the device locale.
 */
export function formatMobileV2CurrencyCompact(
  amount: number,
  currency: string | null | undefined,
  options?: MobileV2CurrencyCompactOptions,
): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const code = (currency ?? "").trim().toUpperCase();
  const locale = options?.locale ?? "en";
  const useGrouping = options?.grouped !== false;
  if (options?.currencyDisplay === "intl-code" && /^[A-Z]{3}$/.test(code)) {
    return formatNumber(STATIC_NUMERAL_SYSTEM, safe, locale, {
      style: "currency",
      currency: code,
      currencyDisplay: "code",
      useGrouping,
      ...(options.exact ? { maximumSignificantDigits: 21 } : {}),
      ...(options.signDisplay !== undefined ? { signDisplay: options.signDisplay } : {}),
    });
  }
  const suffix = options?.currencyDisplay === "code" ? code : resolveMobileV2CurrencySymbol(code);
  const value = formatMobileV2Amount(safe, locale, {
    useGrouping,
    exact: options?.exact,
    ...(options?.signDisplay !== undefined ? { signDisplay: options.signDisplay } : {}),
  });
  return suffix === "" ? value : `${value} ${suffix}`;
}

/** Format the COD ledger subtitle with CLDR cardinal plural forms and the full display locale. */
export function formatMobileV2CodLedgerSubtitle(
  stopCount: number,
  locale?: string,
): string {
  const displayLocale = locale ?? "en";
  const copy = getStrings(resolveLocaleCode(displayLocale)).cashDrop;
  const template = selectFieldOpsPluralForm(
    copy,
    "ledgerSubtitle",
    displayLocale,
    stopCount,
  );
  return template.replace("{count}", () => formatMobileV2Number(stopCount, displayLocale));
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

/**
 * The wallet names the currency of its amounts (`wallet.currency`). A server without that field
 * totals only SAR ledger entries, so this names that older contract; it is not a default.
 */
export const MOBILE_V2_LEGACY_WALLET_CURRENCY = "SAR";

export interface MobileV2CodHandover {
  readonly amount: number;
  readonly currency: string;
}

export interface MobileV2RouteCashTotal {
  readonly currency: string | null;
  readonly collectedAmount: number;
}

export interface ResolveMobileV2CodHandoversInput {
  readonly routeCashTotals?: ReadonlyArray<MobileV2RouteCashTotal>;
  readonly ledgerTotals?: ReadonlyArray<{
    readonly currency: string;
    readonly collected?: number;
    readonly expected: number;
  }>;
  readonly hasUnrecordedCash?: boolean;
  readonly fallback?: MobileV2CodHandover | null;
}

const ISO_CURRENCY_CODE_RE = /^[A-Z]{3}$/;

function normalizeIsoCurrencyCode(currency: string | null | undefined): string | null {
  if (typeof currency !== "string") return null;
  const code = currency.trim().toUpperCase();
  return ISO_CURRENCY_CODE_RE.test(code) ? code : null;
}

/**
 * Resolve one handover entry per recorded route currency, preferring matching
 * server totals (`route_cash_totals` from `resolve_fieldops_cash_drop_v1`).
 * Refuses handover (returns `[]`) whenever any collection has an unrecorded
 * (`null`) currency, matching the server's `cash_drop_currency_not_recorded`.
 */
export function resolveMobileV2CodHandovers(
  options: ResolveMobileV2CodHandoversInput,
): ReadonlyArray<MobileV2CodHandover> {
  if (options.hasUnrecordedCash === true) return Object.freeze([]);
  const serverTotals = options.routeCashTotals;
  if (serverTotals?.some((total) => total.currency === null)) {
    return Object.freeze([]);
  }

  const serverByCurrency = new Map<string, number>();
  for (const total of serverTotals ?? []) {
    const code = normalizeIsoCurrencyCode(total.currency);
    if (code === null || !Number.isFinite(total.collectedAmount)) continue;
    serverByCurrency.set(code, (serverByCurrency.get(code) ?? 0) + total.collectedAmount);
  }

  const byCurrency = new Map<string, number>();
  for (const [currency, collectedAmount] of serverByCurrency) {
    byCurrency.set(currency, Math.max(0, Math.round(collectedAmount)));
  }

  const hasServerContract = serverTotals !== undefined;
  const fallbackCode = normalizeIsoCurrencyCode(options.fallback?.currency);
  const fallbackAmount =
    options.fallback != null && Number.isFinite(options.fallback.amount)
      ? Math.max(0, Math.round(options.fallback.amount))
      : 0;

  for (const total of options.ledgerTotals ?? []) {
    const code = normalizeIsoCurrencyCode(total.currency);
    if (code === null || byCurrency.has(code)) continue;
    const rawAmount = hasServerContract
      ? 0
      : (total.collected !== undefined && total.collected > 0 ? total.collected : total.expected);
    byCurrency.set(code, Math.max(0, Math.round(Number.isFinite(rawAmount) ? rawAmount : 0)));
  }

  if (byCurrency.size === 1 && serverByCurrency.size === 0 && fallbackCode !== null && byCurrency.has(fallbackCode)) {
    byCurrency.set(fallbackCode, fallbackAmount);
  }

  if (byCurrency.size > 0) {
    const sortedCurrencies = Array.from(byCurrency.keys()).sort();
    return Object.freeze(
      sortedCurrencies.map((currency) =>
        Object.freeze({ currency, amount: byCurrency.get(currency) ?? 0 }),
      ),
    );
  }

  if (fallbackCode !== null) {
    return Object.freeze([Object.freeze({ currency: fallbackCode, amount: fallbackAmount })]);
  }
  return Object.freeze([]);
}

/**
 * Merge verified per-currency cash-drop readbacks with the latest server
 * readback so each currency keeps its own independent readback record.
 */
export function resolveMobileV2CashDropReadbacksByCurrency<
  TDrop extends { readonly currency?: string },
>(options: {
  readonly lastDrop?: TDrop | null;
  readonly savedDropsByCurrency?: Readonly<Record<string, TDrop>>;
}): Readonly<Record<string, TDrop>> {
  const merged: Record<string, TDrop> = {};
  for (const [rawCode, drop] of Object.entries(options.savedDropsByCurrency ?? {})) {
    const code = normalizeIsoCurrencyCode(drop.currency ?? rawCode);
    if (code !== null) merged[code] = drop;
  }
  if (options.lastDrop != null) {
    const code = normalizeIsoCurrencyCode(
      options.lastDrop.currency ?? MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
    );
    if (code !== null) merged[code] = options.lastDrop;
  }
  return Object.freeze(merged);
}

/** Sorted list of independent per-currency cash-drop readbacks. */
export function resolveMobileV2CashDropReadbacks<
  TDrop extends { readonly currency?: string },
>(options: {
  readonly lastDrop?: TDrop | null;
  readonly savedDropsByCurrency?: Readonly<Record<string, TDrop>>;
}): ReadonlyArray<TDrop> {
  const byCurrency = resolveMobileV2CashDropReadbacksByCurrency(options);
  return Object.freeze(
    Object.keys(byCurrency)
      .sort()
      .map((currency) => byCurrency[currency]!),
  );
}

/** Resolve the amount for a single-currency handover, or a specific currency on a mixed route. */
export function resolveMobileV2CodHandover(
  totals: ReadonlyArray<{ readonly currency: string; readonly expected: number }>,
  fallback: MobileV2CodHandover,
  currency?: string | null,
): MobileV2CodHandover | null {
  const requested = normalizeIsoCurrencyCode(currency);
  if (requested !== null) {
    const match = totals.find((entry) => normalizeIsoCurrencyCode(entry.currency) === requested);
    if (match !== undefined) {
      return {
        amount: Math.max(0, Math.floor(match.expected)),
        currency: requested,
      };
    }
    if (totals.length === 0 && normalizeIsoCurrencyCode(fallback.currency) === requested) {
      return {
        amount: Math.max(0, Math.floor(fallback.amount)),
        currency: requested,
      };
    }
    return null;
  }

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

export function resolveMobileV2UnitLabels(
  unitSystem: MobileV2UnitSystem | undefined,
  locale?: string,
): MobileV2UnitLabels {
  const unitStrings = getStrings(resolveLocaleCode(locale)).units;
  if (unitSystem === "imperial") {
    return Object.freeze({ distance: unitStrings.mi, speed: unitStrings.mph });
  }
  return Object.freeze({ distance: unitStrings.km, speed: unitStrings.kph });
}

export function formatMobileV2Distance(
  value: number,
  unitSystem?: MobileV2UnitSystem,
  decimals: number = 0,
  locale?: string,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  const labels = resolveMobileV2UnitLabels(unitSystem, locale);
  const display = formatMobileV2Number(
    decimals > 0 ? safe : Math.round(safe),
    locale,
    decimals > 0 ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals } : undefined,
  );
  return `${display} ${labels.distance}`;
}

export function formatMobileV2Speed(
  value: number,
  unitSystem?: MobileV2UnitSystem,
  locale?: string,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  const labels = resolveMobileV2UnitLabels(unitSystem, locale);
  return `${formatMobileV2Number(Math.round(safe), locale)} ${labels.speed}`;
}


/**
 * Format an integer minute count as "Xh Ym" / "Ym" / "Now" in the app
 * locale: words and units from the `trips` catalog, digits from Intl.
 * Used by mobile-v2-trip-nav-screen for the ETA hero label. With
 * `showLate`, a negative count reads as `trips.etaLate` (the inbound dock's
 * overdue trucks); without it a negative count reads "Now", as before.
 */
export function formatMobileV2Eta(
  etaMin: number,
  locale?: string,
  options?: { readonly showLate?: boolean },
): string {
  const t = getStrings(resolveLocaleCode(locale)).trips;
  if (options?.showLate === true && Number.isFinite(etaMin) && etaMin < 0) {
    const late = formatMobileV2Number(Math.floor(Math.abs(etaMin)), locale);
    return t.etaLate.replace("{minutes}", () => late);
  }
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
 * A parcel count with its CLDR plural form ("1 parcel", "٣ طرود"): words from
 * `returnsScreen.parcelCount*`, digits from the full display locale.
 */
export function formatMobileV2ParcelCount(count: number, locale?: string): string {
  const displayLocale = locale ?? "en";
  const copy = getStrings(resolveLocaleCode(displayLocale)).returnsScreen;
  const template = selectFieldOpsPluralForm(
    copy,
    "parcelCount",
    displayLocale,
    count,
  );
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

/**
 * A wall-clock "HH:MM" value (a planned arrival or a loading cut-off: a time of
 * day, not an instant) through the FieldOps time formatter, so its digits and
 * day period follow the display locale (bare `ar` and `ar-SA` give
 * Arabic-Indic, `ar-AE` and `en` Latin). It has no zone, so it is anchored and
 * shown in UTC and reads exactly as given. Text that is not a valid "HH:MM"
 * (or "HH:MM:SS") clock is returned unchanged.
 */
export function formatMobileV2WallClock(value: string, locale?: string): string {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (match === null) return value;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return value;
  return createFieldOpsTimeFormatter(locale ?? "en", "UTC").format(
    new Date(Date.UTC(2000, 0, 1, hours, minutes)),
  );
}

/** Every "HH:mm" in a window text, such as "09:00–11:00", in the driver's clock and numerals. */
export function formatMobileV2ClockTimes(text: string, locale?: string): string {
  return text.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, (time) => formatMobileV2WallClock(time, locale));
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
 * Used by the cash-drop adjust nudger row (-100/-50/-10/+10/+50/+100).
 */
export function applyMobileV2CashAdjust(currentSar: number, deltaSar: number): number {
  const cur = Number.isFinite(currentSar) ? currentSar : 0;
  const d = Number.isFinite(deltaSar) ? deltaSar : 0;
  const next = Math.max(0, cur + d);
  return Math.round(next * 10000) / 10000;
}

const ASCII_ZERO = 48;
const CASH_INPUT_IGNORABLE = /[\s\u00a0\u200e\u200f\u061c\u2066-\u2069]/g;
const ARABIC_INDIC = /[\u0660-\u0669]/g;
const EASTERN_ARABIC_INDIC = /[\u06f0-\u06f9]/g;
const CASH_INPUT_GROUP_SEPARATOR = /[,٬]/g;
const CASH_INPUT_DECIMAL_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Convert Arabic-Indic and Eastern Arabic-Indic digits without changing input validation. */
export function normalizeFieldOpsDigits(raw: string): string {
  return raw
    .replace(ARABIC_INDIC, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0x0660 + ASCII_ZERO),
    )
    .replace(EASTERN_ARABIC_INDIC, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0x06f0 + ASCII_ZERO),
    );
}

/**
 * Parse a driver-entered Cash Drop amount string into a non-negative finite
 * number rounded to two decimal places, or `null` when empty, incomplete, or
 * invalid.
 *
 * Accepts ASCII digits (`0-9`), Arabic-Indic digits (`٠-٩`), Eastern
 * Arabic-Indic digits (`۰-۹`), ASCII `.` and Arabic decimal separator `٫`.
 * Safely strips whitespace, bidi isolate/directional controls, and integer
 * grouping separators (`,`, `٬`) before validation.
 */
export function parseMobileV2CashInput(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const cleaned = normalizeFieldOpsDigits(raw.replace(CASH_INPUT_IGNORABLE, ""))
    .replace(/\u066b/g, ".");

  if (cleaned === "") return null;

  const decimalIndex = cleaned.indexOf(".");
  const normalized =
    decimalIndex === -1
      ? cleaned.replace(CASH_INPUT_GROUP_SEPARATOR, "")
      : cleaned.slice(0, decimalIndex).replace(CASH_INPUT_GROUP_SEPARATOR, "") +
        cleaned.slice(decimalIndex);

  if (!CASH_INPUT_DECIMAL_PATTERN.test(normalized)) return null;

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) return null;

  const scaled = Math.round(parsed * 100);
  if (!Number.isSafeInteger(scaled)) return null;

  const rounded = scaled / 100;
  return rounded === 0 ? 0 : Math.max(0, rounded);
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
