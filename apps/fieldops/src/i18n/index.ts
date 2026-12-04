import type { MobileLocaleMode } from "../mobile-shell-display";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
import { formatFieldOpsMessage, resolveLocaleCode } from "./format-message";
import { AR_STRINGS } from "./strings-ar";
import { EN_STRINGS, type FieldOpsStrings } from "./strings-en";

export function getFieldOpsStrings(locale: MobileLocaleMode): FieldOpsStrings {
  return locale === "ar" ? AR_STRINGS : EN_STRINGS;
}

export type LocaleCode = "en" | "ar";
export type StringsSchema = FieldOpsStrings;

export const LOCALE_BUNDLES = { en: EN_STRINGS, ar: AR_STRINGS };
export const SUPPORTED_LOCALES: LocaleCode[] = ["en", "ar"];

export function formatFieldOpsCount(
  locale: unknown,
  key: keyof StringsSchema["countCopy"],
  count: number,
  values?: Readonly<Record<string, string | number>>,
): string {
  return formatFieldOpsMessage(locale, getStrings(resolveLocaleCode(locale)).countCopy[key], { ...values, count });
}

export function getStrings(locale: LocaleCode): StringsSchema {
  return getFieldOpsStrings(locale);
}

export function resolveDirectionForLocale(locale: LocaleCode): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

/** Use the organization zone returned by ui_me_v1, whose default is UTC. */
export function createFieldOpsTimeFormatter(locale: LocaleCode, timeZone?: string | null) {
  const zone = timeZone ?? "UTC";
  try {
    const clock = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      calendar: "gregory",
      hourCycle: "h12",
      hour: "numeric",
      minute: "2-digit",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
    });
    return { timeZone: zone, format: (date: Date) => clock.format(date) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { timeZone: null, format: (_date: Date) => getStrings(locale).shell.unavailable };
  }
}

export function formatFieldOpsSubmittedTime(value: string | null | undefined, locale: LocaleCode, timeZone?: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(locale).eor.justNow;
  return createFieldOpsTimeFormatter(locale, timeZone).format(date);
}

export { EN_STRINGS, AR_STRINGS };
export { formatFieldOpsMessage, resolveLocaleCode };
export type { FieldOpsStrings };
