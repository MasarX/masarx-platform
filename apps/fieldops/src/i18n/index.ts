import { formatList } from "@masarx/config";
import type { MobileLocaleMode } from "../mobile-shell-display";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
import { formatFieldOpsTemplate } from "./bidi";
import { AR_STRINGS } from "./strings-ar";
import { EN_STRINGS, type FieldOpsStrings } from "./strings-en";

export function getFieldOpsStrings(locale: MobileLocaleMode): FieldOpsStrings {
  return locale === "ar" ? AR_STRINGS : EN_STRINGS;
}

export type LocaleCode = "en" | "ar";
export type StringsSchema = FieldOpsStrings;

export const LOCALE_BUNDLES = { en: EN_STRINGS, ar: AR_STRINGS };
export const SUPPORTED_LOCALES: LocaleCode[] = ["en", "ar"];

const TIME_FORMATTER_CACHE_LIMIT = 12;
type FieldOpsTimeFormatter = {
  timeZone: string | null;
  format: (date: Date) => string;
  formatRange: (start: Date, end: Date) => string;
};
const timeFormatterCache = new Map<string, FieldOpsTimeFormatter>();
const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function cacheFormatter<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const cached = cache.get(key);
  if (cached) return cached;
  const value = create();
  cache.set(key, value);
  if (cache.size > TIME_FORMATTER_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return value;
}

export function resolveLocaleCode(value: unknown): LocaleCode {
  if (typeof value !== "string") return "en";
  return value.trim().toLowerCase().split(/[-_]/, 1)[0] === "ar" ? "ar" : "en";
}

export function getStrings(locale: LocaleCode): StringsSchema {
  return getFieldOpsStrings(locale);
}

/** A visible list in the catalog's language, with the catalog's separators where Hermes has no Intl.ListFormat. */
export function formatFieldOpsList(items: readonly string[], strings: FieldOpsStrings): string {
  return formatList(items, strings.listFormat.locale, strings.listFormat);
}

export function hubPickupCodeErrorMessage(error: Error, locale: LocaleCode): string {
  const strings = getStrings(locale).hubPickup;
  const code = (error as Error & { code?: string }).code;
  if (code === "PT429") return strings.sendLimitReached;
  if (code === "PT409") return strings.codeIssues.code_locked;
  return strings.retryFailed;
}

export function resolveDirectionForLocale(locale: LocaleCode): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

export function formatFieldOpsVehicleState(state: string, strings: FieldOpsStrings): string {
  const labels: Readonly<Record<string, string>> = strings.header.vehicleState;
  const key = state.trim().toLowerCase();
  return Object.hasOwn(labels, key) ? labels[key]! : strings.header.vehicleState.needsReview;
}

export function formatFieldOpsReadbackState(state: string, strings: FieldOpsStrings): string {
  const labels: Readonly<Record<string, string>> = strings.cleaningScreen.readbackStates;
  const key = state.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(labels, key) ? labels[key]! : strings.cleaningScreen.readbackStateFallback;
}

export {
  selectFieldOpsPluralCategory,
  selectFieldOpsPluralForm,
  selectFieldOpsPluralText,
  type FieldOpsPluralCategory,
} from "./plural";

/** Use the organization zone returned by ui_me_v1, whose default is UTC. `formatRange` shows a window as one value. */
export function createFieldOpsTimeFormatter(displayLocale: string, timeZone: string | null, withDate = false): FieldOpsTimeFormatter {
  const locale = resolveLocaleCode(displayLocale);
  const zone = timeZone ?? "UTC";
  const cacheKey = `${locale}|${zone}|${withDate ? "date" : "time"}|${resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, displayLocale)}`;
  const cached = timeFormatterCache.get(cacheKey);
  if (cached) return cached;
  try {
    const formatter = cacheFormatter(timeFormatterCache, cacheKey, () => {
      const clock = new Intl.DateTimeFormat(locale, {
        timeZone: zone,
        calendar: "gregory",
        hourCycle: "h12",
        ...(withDate ? ({ year: "numeric", month: "short", day: "numeric" } as const) : {}),
        hour: "numeric",
        minute: "2-digit",
        numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, displayLocale),
      });
      const formatRange = (start: Date, end: Date) =>
        // Engines without Intl.DateTimeFormat#formatRange join both times with the catalog's range template.
        typeof clock.formatRange === "function"
          ? clock.formatRange(start, end)
          : formatFieldOpsTemplate(getStrings(locale).taskControls.timeRange, { start: clock.format(start), end: clock.format(end) }, displayLocale);
      return { timeZone: zone, format: (date: Date) => clock.format(date), formatRange };
    });
    return formatter;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const unavailable = () => getStrings(locale).shell.unavailable;
    return { timeZone: null, format: (_date: Date) => unavailable(), formatRange: (_start: Date, _end: Date) => unavailable() };
  }
}

/** The weekday and date of an instant in the organization zone, such as "Friday 25 December"; empty when the zone is unknown. */
export function formatFieldOpsDay(date: Date, displayLocale: string, timeZone: string | null): string {
  try {
    const locale = resolveLocaleCode(displayLocale) === "ar" ? "ar" : "en-GB";
    const zone = timeZone ?? "UTC";
    const numberingSystem = resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, displayLocale);
    const formatter = cacheFormatter(dayFormatterCache, `${locale}|${zone}|${numberingSystem}`, () =>
      // en-GB orders the day before the month, as the Arabic form does.
      new Intl.DateTimeFormat(locale, {
        timeZone: zone,
        calendar: "gregory",
        weekday: "long",
        day: "numeric",
        month: "long",
        numberingSystem,
      })
    );
    return formatter.format(date);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return "";
  }
}

/** Saved instants use the organization zone returned by ui_me_v1; digits follow the full display locale. */
export function formatFieldOpsSubmittedTime(value: string | null | undefined, displayLocale: string, timeZone: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(resolveLocaleCode(displayLocale)).eor.justNow;
  return createFieldOpsTimeFormatter(displayLocale, timeZone).format(date);
}

/** For instants that may fall on another day, such as a shift start. */
export function formatFieldOpsDateTime(value: string | null | undefined, displayLocale: string, timeZone: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(resolveLocaleCode(displayLocale)).shell.unavailable;
  return createFieldOpsTimeFormatter(displayLocale, timeZone, true).format(date);
}

export { EN_STRINGS, AR_STRINGS };
export { formatFieldOpsTemplate, isolateFieldOpsValue } from "./bidi";
export {
  formatFieldOpsRoleSwitched,
  resolveFieldOpsActiveRoleLabel,
  resolveFieldOpsUserTypeLabel,
  resolveFieldOpsWorkRoleLabel,
} from "./role-label";
export type { FieldOpsStrings };

export type FieldOpsTextDirection = {
  /** Writing direction only, for labels, values and buttons. */
  readonly direction: { readonly writingDirection?: "ltr" | "rtl" };
  /** Writing direction plus start alignment, for titles and paragraphs. */
  readonly aligned: { readonly writingDirection?: "ltr" | "rtl"; readonly textAlign?: "left" | "right" };
};

/** Text direction for a display locale. An unknown locale sets no direction, so the text's own script decides (DESIGN.md: never force LTR). */
export function resolveFieldOpsTextDirection(locale: string | null | undefined): FieldOpsTextDirection {
  if (typeof locale !== "string" || !locale.trim()) return { direction: {}, aligned: {} };
  const writingDirection = resolveDirectionForLocale(resolveLocaleCode(locale));
  return {
    direction: { writingDirection },
    aligned: { writingDirection, textAlign: writingDirection === "rtl" ? "right" : "left" },
  };
}
