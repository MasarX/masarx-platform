const DEFAULT_PORTAL_NAMES = new Set(["", "app", "portal", "masarx", "masarx portal"]);

/**
 * Resolves the Portal brand title for the active locale.
 * In Arabic locales, default English deployment names ("Portal", "MasarX Portal", "App")
 * yield to the localized catalog title (`app.title`, e.g. "بوابة MasarX"), while preserving
 * configured English names in English and custom non-default brand names in every locale.
 */
export function resolvePortalAppName({
  locale,
  configuredName,
  localizedTitle,
}: {
  locale: string;
  configuredName?: string | null;
  localizedTitle: string;
}): string {
  const trimmed = configuredName?.trim() ?? "";
  if (!trimmed) return localizedTitle;
  if (locale.toLowerCase().startsWith("ar") && DEFAULT_PORTAL_NAMES.has(trimmed.toLowerCase())) {
    return localizedTitle;
  }
  return trimmed;
}
