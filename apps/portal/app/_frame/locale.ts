export const LOCALE_COOKIE = "masarx-portal-locale";
export const LOCALES = ["en", "ar"] as const;
export type Locale = (typeof LOCALES)[number];

export const asLocale = (value: unknown): Locale | null =>
  LOCALES.find((locale) => locale === value) ?? null;
