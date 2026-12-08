import { formatList } from "@masarx/config";
import type { MobileLocaleMode } from "../mobile-shell-display";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
import { AR_STRINGS } from "./strings-ar";
import { EN_STRINGS, type FieldOpsStrings } from "./strings-en";

export function getFieldOpsStrings(locale: MobileLocaleMode): FieldOpsStrings {
  return locale === "ar" ? AR_STRINGS : EN_STRINGS;
}

export type LocaleCode = "en" | "ar";
export type StringsSchema = FieldOpsStrings;

export const LOCALE_BUNDLES = { en: EN_STRINGS, ar: AR_STRINGS };
export const SUPPORTED_LOCALES: LocaleCode[] = ["en", "ar"];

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

export type FieldOpsPluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

/** CLDR cardinal category for the shipped FieldOps catalogs (en, ar); Hermes has no Intl.PluralRules. */
export function selectFieldOpsPluralCategory(locale: string, count: number): FieldOpsPluralCategory {
  const normalized = Number.isFinite(count) ? Math.abs(count) : 0;
  if (resolveLocaleCode(locale) !== "ar") return normalized === 1 ? "one" : "other";
  if (!Number.isInteger(normalized)) return "other";
  if (normalized === 0) return "zero";
  if (normalized === 1) return "one";
  if (normalized === 2) return "two";
  const rem = normalized % 100;
  if (rem >= 3 && rem <= 10) return "few";
  if (rem >= 11) return "many";
  return "other";
}

/** Use the organization zone returned by ui_me_v1, whose default is UTC. */
export function createFieldOpsTimeFormatter(displayLocale: string, timeZone: string | null, withDate = false) {
  const locale = resolveLocaleCode(displayLocale);
  const zone = timeZone ?? "UTC";
  try {
    const clock = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      calendar: "gregory",
      hourCycle: "h12",
      ...(withDate ? ({ year: "numeric", month: "short", day: "numeric" } as const) : {}),
      hour: "numeric",
      minute: "2-digit",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, displayLocale),
    });
    return { timeZone: zone, format: (date: Date) => clock.format(date) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { timeZone: null, format: (_date: Date) => getStrings(locale).shell.unavailable };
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
