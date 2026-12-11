import capabilityLabelsAr from "./ar";
import capabilityLabelsEn from "./en";
import { formatCapabilityLabel, type CapabilityTranslate } from "./format";

export { formatCapabilityLabel, type CapabilityTranslate } from "./format";

const LABELS: Record<string, unknown> = { en: capabilityLabelsEn, ar: capabilityLabelsAr };

function labelTranslator(locale: string): CapabilityTranslate {
  const language = String(locale || "en").toLowerCase().split("-")[0] ?? "en";
  const catalog = { capabilities: { labels: LABELS[language] ?? LABELS.en } };
  return (path, fallback) => {
    let node: unknown = catalog;
    for (const part of path.split(".")) {
      node =
        node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, part)
          ? (node as Record<string, unknown>)[part]
          : undefined;
    }
    return typeof node === "string" ? node : (fallback ?? path);
  };
}

// The catalog name of a capability in the locale, through formatCapabilityLabel.
// Null when the catalog does not name it, so callers show a key-free sentence instead of the key (#2319).
export function findCapabilityLabel(capability: string | null | undefined, locale: string): string | null {
  const raw = String(capability ?? "").trim().toLowerCase();
  const t = labelTranslator(locale);
  if (raw.split(".").length !== 2 || !t(`capabilities.labels.${raw}`, "")) return null;
  return formatCapabilityLabel(raw, {}, t);
}
