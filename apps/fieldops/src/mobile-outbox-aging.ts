import { formatRelativeAge as formatSharedRelativeAge } from "@masarx/mobile-core";
import { resolveLocaleCode, SUPPORTED_LOCALES } from "./i18n";
import { readTimeZone } from "./mobile-v2-reschedule-policy";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "./numeral-system-policy";

/**
 * The one FieldOps renderer of the shared relative-time rule (#1453). Counts and the 7-day date take the digits of
 * the FieldOps numeral policy for the full display locale (bare `ar` and `ar-SA` give Arabic-Indic, `ar-AE` Latin), the
 * date is Gregorian (DESIGN.md; `ar-SA` would default to the Hijri calendar), and the date uses the organization time
 * zone (`me.timezone`; UTC when the organization has none, as the server defaults it), never the device zone.
 * An input this device's Intl rejects never throws: the zone reads UTC and the language its FieldOps language.
 */
export function formatRelativeAge(
  agoMs: number,
  locale: string | undefined,
  timeZone: string | null | undefined,
  nowMs: number = Date.now()
): string {
  // The server accepts any zone in its own time zone data, which an older phone's ICU may not know; "" is not a zone.
  return formatSharedRelativeAge(agoMs, toFieldOpsIntlLocale(locale), nowMs, readTimeZone(timeZone) ?? "UTC");
}

/**
 * A clock time (hour and minute) in the display language with FieldOps digits, in the organization time zone (UTC
 * when the organization has none), never the device's locale or zone; "—" for an unreadable instant.
 */
export function formatClockTime(atMs: number, locale: string | undefined, timeZone: string | null | undefined): string {
  if (!Number.isFinite(atMs)) return "—";
  try {
    return new Intl.DateTimeFormat(toFieldOpsIntlLocale(locale), {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: readTimeZone(timeZone) ?? "UTC",
    }).format(atMs);
  } catch {
    return "—";
  }
}

// The text's language matches the FieldOps catalog shown beside it: a display language with no FieldOps catalog
// (`ur-PK`) uses its catalog language, keeping the digits of its full tag. A tag Intl rejects (for example one that
// already carries a `-u-` extension) falls back to its FieldOps language.
function toFieldOpsIntlLocale(locale: string | undefined): string {
  const withDigits = (tag: string, digitsTag = tag) =>
    `${tag.replace(/_/g, "-")}-u-ca-gregory-nu-${resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, digitsTag)}`;
  const tag = (locale ?? "").trim() || "en";
  const language = tag.toLowerCase().split(/[-_]/, 1)[0];
  if (!SUPPORTED_LOCALES.some((code) => code === language)) return withDigits(resolveLocaleCode(tag), tag);
  try {
    new Intl.NumberFormat(withDigits(tag));
    return withDigits(tag);
  } catch {
    return withDigits(resolveLocaleCode(tag));
  }
}
