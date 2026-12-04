import type { MobileLocaleMode } from "../mobile-shell-display";
import { formatNumber, resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";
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

export function formatHubPickupReleaseLabel(count: number, locale: LocaleCode): string {
  const messages = getStrings(locale).hubPickup.releaseParcels;
  // Arabic uses the few form for whole counts ending in 03 through 10.
  const remainder = count % 100;
  const template = count === 1 ? messages.one
    : locale === "ar" && count === 2 ? messages.two
    : locale === "ar" && remainder >= 3 && remainder <= 10 ? messages.few
    : messages.other;
  return template.replace("{count}", formatNumber(STATIC_NUMERAL_SYSTEM, count, locale));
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

/** Use the organization zone returned by ui_me_v1, whose default is UTC. */
export function createFieldOpsTimeFormatter(locale: LocaleCode, timeZone?: string | null, withDate = false) {
  const zone = timeZone ?? "UTC";
  try {
    const clock = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      calendar: "gregory",
      hourCycle: "h12",
      ...(withDate ? ({ year: "numeric", month: "short", day: "numeric" } as const) : {}),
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

/** For instants that may fall on another day, such as a shift start. */
export function formatFieldOpsDateTime(value: string | null | undefined, locale: LocaleCode, timeZone?: string | null): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return getStrings(locale).shell.unavailable;
  return createFieldOpsTimeFormatter(locale, timeZone, true).format(date);
}

export { EN_STRINGS, AR_STRINGS };
export type { FieldOpsStrings };
