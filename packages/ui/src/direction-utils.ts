import { getPublicConfig, getUiDefaults } from "@masarx/config";

export type UiDirection = "ltr" | "rtl";

export function normalizeUiDirection(value?: string | null): UiDirection | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "rtl" || normalized === "ltr") return normalized;
  return null;
}

function readActiveLocale(locale?: string | null): string {
  if (locale) return locale;
  try {
    return getPublicConfig()?.locale || "en";
  } catch {
    return "en";
  }
}

/** Resolves text direction ("rtl" or "ltr") for the given or configured UI locale. */
export function resolveUiDirection(locale?: string | null): UiDirection {
  const activeLocale = readActiveLocale(locale);
  const localeKey = activeLocale.toLowerCase().split("-")[0] ?? activeLocale.toLowerCase();
  try {
    const rtlLocales = getUiDefaults()?.rtlLocales;
    if (Array.isArray(rtlLocales)) {
      return rtlLocales.includes(localeKey) ? "rtl" : "ltr";
    }
  } catch {
    // Fall back to the default RTL locale when config defaults are unavailable.
  }
  return localeKey === "ar" ? "rtl" : "ltr";
}
