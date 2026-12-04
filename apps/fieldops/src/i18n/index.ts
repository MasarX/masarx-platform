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

/** Saved instants use the organization zone returned by ui_me_v1. */
export function formatFieldOpsSubmittedTime(value: string | null | undefined, locale: LocaleCode, timeZone?: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(locale).eor.justNow;
  return formatDateTime(date, locale, {
    // Mirrors the server default COALESCE(v_org.timezone, 'UTC') in
    // supabase/migrations/202608161610_b3_command_scope_identity_guard_v1.sql.
    hour: "2-digit", minute: "2-digit", timeZone: timeZone ?? "UTC",
  }) ?? getStrings(locale).shell.unavailable;
}

/** Planned dates are calendar days. UTC prevents a day shift on the device. */
export function formatFieldOpsPlannedDate(value: string | null | undefined, locale: LocaleCode): string | null {
  const date = value ? new Date(value + "T00:00:00Z") : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return formatDateTime(date, locale, {
    calendar: "gregory", timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
  });
}

function formatDateTime(date: Date, locale: LocaleCode, options: Intl.DateTimeFormatOptions): string | null {
  try {
    return new Intl.DateTimeFormat(locale, {
      ...options,
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
    }).format(date);
  } catch {
    return null;
  }
}

export { EN_STRINGS, AR_STRINGS };
export type { FieldOpsStrings };
