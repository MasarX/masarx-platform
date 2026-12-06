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

export function resolveDirectionForLocale(locale: LocaleCode): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

function createLocalizedDateTimeFormat(displayLocale: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat(resolveLocaleCode(displayLocale), {
    ...options,
    numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, displayLocale),
  });
}

/** Use the organization zone returned by ui_me_v1, whose default is UTC. */
export function createFieldOpsTimeFormatter(displayLocale: string, timeZone?: string | null, withDate = false) {
  const zone = timeZone ?? "UTC";
  try {
    const clock = createLocalizedDateTimeFormat(displayLocale, {
      timeZone: zone,
      calendar: "gregory",
      hourCycle: "h12",
      ...(withDate ? ({ year: "numeric", month: "short", day: "numeric" } as const) : {}),
      hour: "numeric",
      minute: "2-digit",
    });
    return { timeZone: zone, format: (date: Date) => clock.format(date) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { timeZone: null, format: (_date: Date) => getStrings(resolveLocaleCode(displayLocale)).shell.unavailable };
  }
}

/** Saved instants use the organization zone returned by ui_me_v1; digits follow the full display locale. */
export function formatFieldOpsSubmittedTime(value: string | null | undefined, displayLocale: string, timeZone?: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(resolveLocaleCode(displayLocale)).eor.justNow;
  return createFieldOpsTimeFormatter(displayLocale, timeZone).format(date);
}

/** For instants that may fall on another day, such as a shift start. */
export function formatFieldOpsDateTime(value: string | null | undefined, displayLocale: string, timeZone?: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(resolveLocaleCode(displayLocale)).shell.unavailable;
  return createFieldOpsTimeFormatter(displayLocale, timeZone, true).format(date);
}

/** Planned dates are calendar days. UTC prevents a day shift on the device. */
export function formatFieldOpsPlannedDate(value: string | null | undefined, displayLocale: string): string | null {
  const date = value ? new Date(value + "T00:00:00Z") : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  try {
    return createLocalizedDateTimeFormat(displayLocale, {
      calendar: "gregory", timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
    }).format(date);
  } catch {
    return null;
  }
}

export { EN_STRINGS, AR_STRINGS };
export type { FieldOpsStrings };
