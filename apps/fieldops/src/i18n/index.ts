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

export function resolveDirectionForLocale(locale: LocaleCode): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

export function createFieldOpsTimeFormatter(
  locale: LocaleCode,
  timeZone?: string | null,
): (value: string | null) => string | null {
  let clock: Intl.DateTimeFormat;
  try {
    clock = new Intl.DateTimeFormat(locale, {
      calendar: "gregory",
      hourCycle: "h12",
      hour: "numeric",
      minute: "2-digit",
      // Matches the display zone default in ui_me_v1.
      timeZone: timeZone ?? "UTC",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
    });
  } catch (error) {
    if (error instanceof RangeError) return () => null;
    throw error;
  }
  return (value) => {
    if (value === null) return null;
    const instant = new Date(value);
    return Number.isNaN(instant.getTime()) ? null : clock.format(instant);
  };
}

export { EN_STRINGS, AR_STRINGS };
export type { FieldOpsStrings };
