import { getPublicConfig, resolveUiMessages } from "@masarx/config";
import { formatResourceValue } from "../resource-utils";
import { labelFromKey } from "../resource-query";

export type ResourceColumn = {
  key: string;
  label?: string | null;
  label_ar?: string | null;
  labelAr?: string | null;
  renderType?: string | null;
  formatOptions?: Record<string, unknown> | null;
  editMode?: string | null;
  editType?: string | null;
  editAllowId?: boolean | null;
  editPermission?: string | null;
  editOptions?:
    | Array<
        | string
        | number
        | {
            label?: string | number | null;
            value?: string | number | null;
          }
      >
    | null;
  aggregation?: {
    enabled?: boolean | null;
    methods?: string[] | null;
  } | null;
};

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;
let cachedEnglishLabelToKey: Map<string, string> | null = null;

function resolveActiveLocaleKey(locale?: string | null): string {
  let resolved = typeof locale === "string" && locale.trim() ? locale.trim() : "";
  if (!resolved) {
    try {
      resolved = getPublicConfig().locale || "en";
    } catch {
      resolved = "en";
    }
  }
  return resolved.toLowerCase().split("-")[0] ?? "en";
}

function normalizeFieldKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function readCatalogFieldMap(localeKey: string): Record<string, unknown> | null {
  try {
    const messages = resolveUiMessages(localeKey) as {
      ui?: { resourceDetail?: { fields?: unknown } };
    };
    const fields = messages?.ui?.resourceDetail?.fields;
    if (fields && typeof fields === "object" && !Array.isArray(fields)) {
      return fields as Record<string, unknown>;
    }
  } catch {
    // Fall back to explicit column labels or key formatting if messages are unavailable.
  }
  return null;
}

function getEnglishLabelToKeyMap(): Map<string, string> {
  if (cachedEnglishLabelToKey) return cachedEnglishLabelToKey;
  const map = new Map<string, string>();
  const enFields = readCatalogFieldMap("en");
  if (enFields) {
    for (const [fieldKey, value] of Object.entries(enFields)) {
      if (typeof value !== "string") continue;
      const normalizedLabel = value.trim().toLowerCase();
      if (normalizedLabel && !map.has(normalizedLabel)) {
        map.set(normalizedLabel, fieldKey);
      }
    }
  }
  cachedEnglishLabelToKey = map;
  return map;
}

function resolveCatalogFieldLabel(
  key: string,
  englishLabel: string,
  localeKey: string
): string | null {
  const fields = readCatalogFieldMap(localeKey);
  if (!fields) return null;

  const lookup = (candidateKey: string): string | null => {
    const raw = fields[candidateKey];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed || null;
  };

  const direct = lookup(key);
  if (direct) return direct;

  const normalizedKey = normalizeFieldKey(key);
  if (normalizedKey) {
    const normalizedMatch = lookup(normalizedKey);
    if (normalizedMatch) return normalizedMatch;
  }

  if (englishLabel) {
    const matchedKey = getEnglishLabelToKeyMap().get(englishLabel.trim().toLowerCase());
    if (matchedKey) {
      const labelMatch = lookup(matchedKey);
      if (labelMatch) return labelMatch;
    }
  }

  return null;
}

export function resolveFieldLabel(
  column: Pick<ResourceColumn, "label" | "label_ar" | "labelAr"> | undefined,
  key: string,
  locale?: string | null
): string {
  const localeKey = resolveActiveLocaleKey(locale);
  const label = typeof column?.label === "string" ? column.label.trim() : "";

  if (localeKey === "ar") {
    const explicitAr =
      (typeof column?.label_ar === "string" ? column.label_ar.trim() : "") ||
      (typeof column?.labelAr === "string" ? column.labelAr.trim() : "");
    if (explicitAr) return explicitAr;
    if (label && ARABIC_SCRIPT_RE.test(label)) return label;
    const catalogLabel = resolveCatalogFieldLabel(key, label, localeKey);
    if (catalogLabel) return catalogLabel;
  }

  return label || labelFromKey(key);
}

function stripFkIdSuffix(label: string, key: string) {
  // Strip trailing " Id" or " ID" from FK column labels
  // (e.g. "Organization Id" -> "Organization") but not standalone "Id"/"ID".
  if (
    key.endsWith("_id") &&
    key !== "id" &&
    (label.endsWith(" Id") || label.endsWith(" ID"))
  ) {
    const trimmed = label.slice(0, -3).trimEnd();
    if (trimmed) return trimmed;
  }
  return label;
}

export function resolveColumnLabel(column: ResourceColumn, locale?: string | null) {
  return stripFkIdSuffix(resolveFieldLabel(column, column.key, locale), column.key);
}

export function resolveColumnLabelByKey(
  columnsByKey: Map<string, ResourceColumn>,
  key: string,
  locale?: string | null
) {
  const column = columnsByKey.get(key);
  return column
    ? resolveColumnLabel(column, locale)
    : resolveFieldLabel(undefined, key, locale);
}

export function toCsvRow(values: string[]) {
  return values
    .map((value) => {
      // CSV quoting does not stop spreadsheet programs from evaluating formulas.
      // Keep ordinary signed numbers numeric while treating formula-like text as text.
      const isSignedNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value);
      const isFormula = /^[\s\u0000-\u001f]*[=+@-]/.test(value) || /^[\t\r\n]/.test(value);
      const safeValue = isFormula && !isSignedNumber ? `'${value}` : value;
      const escaped = safeValue.replace(/"/g, '""');
      return /[",\n\r]/.test(escaped) ? `"${escaped}"` : escaped;
    })
    .join(",");
}

export function buildCsv(rows: Record<string, unknown>[], columns: ResourceColumn[]) {
  const headers = columns.map((column) => resolveColumnLabel(column));
  const lines = [toCsvRow(headers)];
  rows.forEach((item) => {
    const values = columns.map((column) =>
      formatResourceValue(item[column.key] ?? "", {
        renderType: column.renderType ?? null,
        formatOptions: column.formatOptions ?? null,
        fieldKey: column.key,
      })
    );
    lines.push(toCsvRow(values));
  });
  return lines.join("\r\n");
}
