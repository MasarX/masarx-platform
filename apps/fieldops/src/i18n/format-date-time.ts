import type { LocaleCode } from "./index";
import { resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "../numeral-system-policy";

export function formatFieldOpsDateTime(
  value: string | null,
  locale: LocaleCode,
  timeZone?: string | null,
): string | null {
  if (!value) return null;
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return null;

  try {
    const formatter = new Intl.DateTimeFormat(locale, {
      calendar: "gregory",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
      timeZone: timeZone ?? "UTC",
      hourCycle: "h12",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    // Keep the timestamp in its own direction when interpolated into a label.
    return `\u2068${formatter.format(instant)}\u2069`;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
