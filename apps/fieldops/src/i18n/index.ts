import type { MobileLocaleMode } from "../mobile-shell-display";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
import { formatFieldOpsMessage } from "./format-message";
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

export function formatFieldOpsCount(
  locale: unknown,
  key: keyof StringsSchema["countCopy"],
  count: number,
  values?: Readonly<Record<string, string | number>>,
): string {
  const code = resolveLocaleCode(locale);
  return formatFieldOpsMessage(code, getStrings(code).countCopy[key], { ...values, count });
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
  try {
    return new Intl.DateTimeFormat(locale, {
      // Mirrors the server default COALESCE(v_org.timezone, 'UTC') in
      // supabase/migrations/202608161610_b3_command_scope_identity_guard_v1.sql.
      hour: "2-digit", minute: "2-digit", timeZone: timeZone ?? "UTC",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
    }).format(date);
  } catch {
    return getStrings(locale).shell.unavailable;
  }
}

export { EN_STRINGS, AR_STRINGS };
export { formatFieldOpsMessage };
export type { FieldOpsStrings };
