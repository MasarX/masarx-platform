/** Reads a catalog string by dotted path; `fallback` when the catalog has none. */
export type CapabilityTranslate = (path: string, fallback?: string) => string;

function titleCasePhrase(value: string): string {
  return value.replace(/\b[a-z]/g, (match) => match.toUpperCase());
}

// Labels come from the caller's catalog at `capabilities.labels` (./en and ./ar here).
// A key the catalog does not name falls back to its own words, never the dotted key.
export function formatCapabilityLabel(
  capability: string | null | undefined,
  options: { titleCase?: boolean },
  t: CapabilityTranslate
): string {
  const raw = String(capability ?? "").trim();
  if (!raw) return t(options.titleCase ? "capabilities.fallbackTitle" : "capabilities.fallback");
  const derived = raw
    .split(".")
    .map((part) => part.replace(/_/g, " "))
    .filter(Boolean)
    .join(" ");
  const phrase = raw.split(".").length === 2 ? t(`capabilities.labels.${raw}`, derived) : derived;
  return options.titleCase ? titleCasePhrase(phrase) : phrase;
}
