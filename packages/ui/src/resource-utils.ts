import {
  formatList,
  getPublicConfig,
  getUiDefaults,
  resolveUiMessages,
} from "@masarx/config";

const uiDefaults = getUiDefaults();
const DATE_TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const NUMBER_FORMATTER_CACHE = new Map<string, Intl.NumberFormat>();
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MACHINE_LOOKUP_VALUE_PATTERN = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/;
const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;
const DATE_ONLY_VALUE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const LOOKUP_LABEL_ACRONYMS = new Set([
  "api",
  "cod",
  "db",
  "id",
  "ndr",
  "pod",
  "rls",
  "rto",
  "sla",
  "ui",
]);
const NON_ENUM_RENDER_TYPES = new Set([
  "id",
  "uuid",
  "date",
  "datetime",
  "timestamp",
  "number",
  "currency",
  "boolean",
]);
const ALL_CATALOG_ENUM_CATEGORIES = [
  "shipment_status",
  "service_type",
  "service_level",
  "payment_method",
  "delivery_option",
  "location_type",
  "priority",
  "box_status",
] as const;

export type ResourceFormatMeta = {
  renderType?: string | null;
  formatOptions?: Record<string, unknown> | null;
  locale?: string | null;
  fieldKey?: string | null;
  /** Display time zone (IANA) for dates and times; resolveUiTimeZone gives the organization's. */
  timeZone?: string | null;
};

/**
 * Render type of a field the registry declares no type for. The read registry declares types only on
 * `columns` entries (UiReadColumn.render_type); keys outside them, and columns without a render_type,
 * arrive untyped (UiReadResource, UiResourceList in packages/api). This follows the registry's own
 * fallback rule for such keys (supabase/migrations/202601121130_ui_read_registry_column_metadata.sql):
 * a key ending in `_at` is a timestamp, one ending in `_date` a calendar date.
 */
export function inferFieldRenderType(
  fieldKey: string | null | undefined
): "datetime" | "date" | null {
  const key = typeof fieldKey === "string" ? fieldKey.trim().toLowerCase() : "";
  if (key.endsWith("_at")) return "datetime";
  if (key.endsWith("_date")) return "date";
  return null;
}

/** True for a calendar date without a time of day (YYYY-MM-DD), which parses as UTC midnight. */
export function isDateOnlyValue(value: unknown): boolean {
  return typeof value === "string" && DATE_ONLY_VALUE_PATTERN.test(value.trim());
}

export type LookupLabelRow = {
  value?: string | null;
  label?: string | null;
  label_ar?: string | null;
  metadata?: Record<string, unknown> | null;
};

function resolveActiveLocale(locale?: string | null): string {
  if (typeof locale === "string" && locale.trim()) {
    return locale.trim();
  }
  try {
    const configured = getPublicConfig().locale;
    if (typeof configured === "string" && configured.trim()) {
      return configured.trim();
    }
  } catch {
    // Fall back to default locale when public env is unavailable.
  }
  return uiDefaults.locale || "en";
}

function resolveLocaleKey(locale: string): string {
  return locale.toLowerCase().split("-")[0] ?? "en";
}

function normalizeEnumToken(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function extractLookupLabelMaps(
  rows: readonly LookupLabelRow[] | null | undefined
): {
  lookupLabels: Record<string, string>;
  lookupLabelsAr: Record<string, string>;
} {
  const lookupLabels: Record<string, string> = {};
  const lookupLabelsAr: Record<string, string> = {};
  if (!Array.isArray(rows)) {
    return { lookupLabels, lookupLabelsAr };
  }
  for (const row of rows) {
    const value = typeof row?.value === "string" ? row.value.trim() : "";
    if (
      !value ||
      value === "__proto__" ||
      value === "constructor" ||
      value === "prototype"
    ) {
      continue;
    }
    const label = typeof row?.label === "string" ? row.label.trim() : "";
    if (label) {
      lookupLabels[value] = label;
    }
    const rowLabelAr =
      typeof row?.label_ar === "string" ? row.label_ar.trim() : "";
    const metaLabelAr =
      typeof row?.metadata?.label_ar === "string"
        ? row.metadata.label_ar.trim()
        : typeof row?.metadata?.labelAr === "string"
          ? row.metadata.labelAr.trim()
          : "";
    const arabicLabel =
      rowLabelAr ||
      metaLabelAr ||
      (label && ARABIC_SCRIPT_RE.test(label) ? label : "");
    if (arabicLabel) {
      lookupLabelsAr[value] = arabicLabel;
    }
  }
  return { lookupLabels, lookupLabelsAr };
}

function normalizeLookupMap(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const labels = new Map<string, string>();
  Object.entries(raw as Record<string, unknown>).forEach(([value, label]) => {
    const normalizedValue = value.trim();
    const normalizedLabel = String(label ?? "").trim();
    if (!normalizedValue || !normalizedLabel) return;
    labels.set(normalizedValue, normalizedLabel);
    labels.set(normalizedValue.toLowerCase(), normalizedLabel);
    const token = normalizeEnumToken(normalizedValue);
    if (token && !labels.has(token)) {
      labels.set(token, normalizedLabel);
    }
  });
  return labels.size > 0 ? labels : null;
}

function normalizeLookupLabelEntries(options?: Record<string, unknown> | null) {
  return normalizeLookupMap(options?.lookup_labels ?? options?.lookupLabels);
}

function normalizeArabicLookupLabelEntries(
  options?: Record<string, unknown> | null
) {
  return normalizeLookupMap(
    options?.lookup_labels_ar ?? options?.lookupLabelsAr
  );
}

function lookupFromMap(
  labels: Map<string, string> | null,
  normalizedValue: string
) {
  if (!labels) return null;
  const token = normalizeEnumToken(normalizedValue);
  return (
    labels.get(normalizedValue) ??
    labels.get(normalizedValue.toLowerCase()) ??
    (token ? labels.get(token) : undefined) ??
    null
  );
}

function resolveLookupLabel(
  value: unknown,
  options?: Record<string, unknown> | null,
  localeKey = "en"
) {
  if (value === null || value === undefined) return null;
  const normalizedValue = String(value).trim();
  if (!normalizedValue) return null;
  const defaultLabels = normalizeLookupLabelEntries(options);
  if (localeKey === "ar") {
    const arabicLabels = normalizeArabicLookupLabelEntries(options);
    const explicitAr = lookupFromMap(arabicLabels, normalizedValue);
    if (explicitAr) return explicitAr;
    const candidate = lookupFromMap(defaultLabels, normalizedValue);
    if (candidate && ARABIC_SCRIPT_RE.test(candidate)) return candidate;
    return null;
  }
  return lookupFromMap(defaultLabels, normalizedValue);
}

function resolveDefaultLookupFallback(
  value: unknown,
  options?: Record<string, unknown> | null
) {
  if (value === null || value === undefined) return null;
  const normalizedValue = String(value).trim();
  if (!normalizedValue) return null;
  return lookupFromMap(normalizeLookupLabelEntries(options), normalizedValue);
}

function resolveCategoriesForKey(rawKey: string | null | undefined): string[] {
  if (typeof rawKey !== "string" || !rawKey.trim()) return [];
  const key = normalizeEnumToken(rawKey);
  switch (key) {
    case "shipment_status":
    case "shipment_status_snapshot":
    case "canonical_status":
      return ["shipment_status"];
    case "status":
      return ["generic_status", "shipment_status"];
    case "service_type":
    case "shipment_type":
    case "stop_kind":
    case "route_stop_kind":
      return ["service_type"];
    case "service_level":
    case "sla_tier":
      return ["service_level"];
    case "payment_method":
    case "payment_type":
    case "payment_collection_method":
      return ["payment_method"];
    case "delivery_option":
    case "recipient_delivery_option":
      return ["delivery_option"];
    case "current_location_type":
    case "location_type":
      return ["location_type"];
    case "priority":
    case "priority_level":
      return ["priority"];
    case "box_status":
      return ["box_status", "shipment_status"];
    case "user_type":
      return ["user_type"];
    default:
      return [];
  }
}

function readCatalogValueMap(
  localeKey: string,
  category: string
): Record<string, unknown> | null {
  try {
    const messages = resolveUiMessages(localeKey) as {
      ui?: {
        portalShipmentList?: { statuses?: unknown };
        resourceDetail?: { values?: Record<string, unknown> };
      };
    };
    const raw =
      category === "shipment_status"
        ? messages?.ui?.portalShipmentList?.statuses
        : messages?.ui?.resourceDetail?.values?.[category];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // Fall back to default formatting if catalog messages are unavailable.
  }
  return null;
}

function resolveCatalogCategories(meta?: ResourceFormatMeta) {
  const options = meta?.formatOptions ?? null;
  const explicitCategory =
    typeof options?.lookup_category === "string"
      ? options.lookup_category
      : typeof options?.lookupCategory === "string"
        ? options.lookupCategory
        : null;

  let categories = resolveCategoriesForKey(explicitCategory);
  if (categories.length === 0) {
    categories = resolveCategoriesForKey(meta?.fieldKey);
  }
  return categories;
}

function resolveCatalogEnumLabel(
  value: unknown,
  categories: readonly string[],
  localeKey: string
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed)) return null;
  const token = normalizeEnumToken(trimmed);
  if (!token) return null;

  for (const category of categories) {
    const map = readCatalogValueMap(localeKey, category);
    if (!map) continue;
    if (!Object.prototype.hasOwnProperty.call(map, token)) continue;
    const entry = map[token];
    if (typeof entry === "string" && entry.trim()) {
      return entry.trim();
    }
  }
  return null;
}

export function isHumanizableMachineValue(value: string) {
  const trimmed = value.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed)) return false;
  return MACHINE_LOOKUP_VALUE_PATTERN.test(trimmed);
}

export function formatMachineValueLabel(value: string) {
  const trimmed = value.trim();
  if (!isHumanizableMachineValue(trimmed)) return trimmed;
  return trimmed
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (LOOKUP_LABEL_ACRONYMS.has(lower)) return lower.toUpperCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

function hasLookupFormatting(
  renderType?: string | null,
  options?: Record<string, unknown> | null
) {
  return (
    renderType?.toLowerCase() === "lookup" ||
    normalizeLookupLabelEntries(options) !== null ||
    normalizeArabicLookupLabelEntries(options) !== null
  );
}

function formatLookupFallbackValue(value: unknown) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    if (UUID_PATTERN.test(trimmed)) return formatReferenceValue(trimmed);
    return formatMachineValueLabel(trimmed);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(formatStructuredResourceValue(value));
  } catch {
    return String(value);
  }
}

/** The lookup row label in the locale's language, else the shared catalog value for its category. */
function resolveLocalizedLookupLabel(
  value: unknown,
  options: Record<string, unknown> | null | undefined,
  meta: ResourceFormatMeta | undefined,
  localeKey: string
) {
  const label = resolveLookupLabel(value, options, localeKey);
  if (label !== null) return label;
  const categories = resolveCatalogCategories(meta);
  return resolveCatalogEnumLabel(
    value,
    categories.length ? categories : ALL_CATALOG_ENUM_CATEGORIES,
    localeKey
  );
}

/** The localized lookup label, else (Arabic) the row's default label. */
function resolveLookupChainLabel(
  value: unknown,
  options: Record<string, unknown> | null | undefined,
  meta: ResourceFormatMeta | undefined,
  localeKey: string
) {
  return (
    resolveLocalizedLookupLabel(value, options, meta, localeKey) ??
    (localeKey === "ar" ? resolveDefaultLookupFallback(value, options) : null)
  );
}

/**
 * A lookup value's label in the locale's language, from its rows (`formatOptions.lookup_labels` /
 * `lookup_labels_ar`) or the shared catalog of its `lookup_category`. Null when neither names the value in that
 * language, so the caller picks a translated fallback rather than showing another language's row label.
 */
export function resolveLookupValueLabel(value: unknown, meta?: ResourceFormatMeta): string | null {
  const localeKey = resolveLocaleKey(resolveActiveLocale(meta?.locale));
  return resolveLocalizedLookupLabel(value, meta?.formatOptions ?? null, meta, localeKey);
}

function formatLookupValue(
  value: unknown,
  options: Record<string, unknown> | null | undefined,
  meta: ResourceFormatMeta | undefined,
  activeLocale: string,
  localeKey: string
) {
  if (value === null || value === undefined) return "-";
  if (Array.isArray(value)) {
    const labels = value
      .map(
        (entry) =>
          resolveLookupChainLabel(entry, options, meta, localeKey) ??
          formatLookupFallbackValue(entry)
      )
      .filter(Boolean);
    return labels.length > 0 ? formatList(labels, activeLocale) : "-";
  }
  const label = resolveLookupChainLabel(value, options, meta, localeKey);
  if (label) return label;
  return formatLookupFallbackValue(value) || "-";
}

function formatResourceLabel(
  value: unknown,
  meta: ResourceFormatMeta | undefined,
  renderType: string | null | undefined
): string | null {
  const options = meta?.formatOptions;
  if (hasLookupFormatting(renderType, options)) {
    const locale = resolveActiveLocale(meta?.locale);
    return formatLookupValue(value, options, meta, locale, resolveLocaleKey(locale));
  }
  if (renderType && NON_ENUM_RENDER_TYPES.has(renderType)) return null;
  if (typeof value !== "string" && !Array.isArray(value)) return null;

  // Plain cells need neither the public locale configuration nor token normalization.
  const categories = resolveCatalogCategories(meta);
  if (!categories.length) return null;
  const activeLocale = resolveActiveLocale(meta?.locale);
  const localeKey = resolveLocaleKey(activeLocale);
  if (Array.isArray(value)) {
    let matched = false;
    const labels = value
      .map((entry) => {
        const translated = resolveCatalogEnumLabel(entry, categories, localeKey);
        if (translated) {
          matched = true;
          return translated;
        }
        return typeof entry === "string" ? entry.trim() : String(entry ?? "");
      })
      .filter(Boolean);
    return matched && labels.length > 0 ? formatList(labels, activeLocale) : null;
  }
  return resolveCatalogEnumLabel(value, categories, localeKey);
}

function parseDate(value: unknown) {
  if (value instanceof Date) return value;
  if (typeof value === "number") return Number.isFinite(value) ? new Date(value) : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function serializeFormatOptions(options?: Record<string, unknown> | null) {
  if (!options) return "";
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(entries);
}

function resolveDateFormatter(
  locale: string,
  options?: Record<string, unknown> | null
) {
  const key = `${locale}:${serializeFormatOptions(options)}`;
  const cached = DATE_TIME_FORMATTER_CACHE.get(key);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat(
      locale,
      options as Intl.DateTimeFormatOptions
    );
    DATE_TIME_FORMATTER_CACHE.set(key, formatter);
    return formatter;
  } catch {
    return null;
  }
}

/**
 * The app's date and time formatter (DESIGN.md section 9): Gregorian calendar and 12-hour clock in the
 * given display time zone (the organization's, from resolveUiTimeZone), and the app locale when none is
 * given. Every web date, time and time range formats through it; null for an unusable locale or zone.
 */
export function resolveAppDateTimeFormatter(
  locale: string | null | undefined,
  fields: Intl.DateTimeFormatOptions,
  timeZone?: string | null
): Intl.DateTimeFormat | null {
  return resolveDateFormatter(resolveActiveLocale(locale), {
    ...fields,
    calendar: "gregory",
    hour12: true,
    timeZone: timeZone?.trim() || undefined,
  });
}

/**
 * A date or instant in the app's format, in the display time zone; `withTime: false` shows only the
 * date. A calendar date (YYYY-MM-DD) has no time of day, so it shows only its date, formatted in UTC to
 * keep its day. Null when unreadable.
 */
export function formatAppDateTime(
  value: unknown,
  locale?: string | null,
  timeZone?: string | null,
  withTime = true
): string | null {
  return formatDateValue(value, null, resolveActiveLocale(locale), withTime, timeZone);
}

function formatDateValue(
  value: unknown,
  options: Record<string, unknown> | null | undefined,
  locale: string,
  withTime: boolean,
  timeZone?: string | null
) {
  const date = parseDate(value);
  if (!date) return null;
  const dateOnly = isDateOnlyValue(value);
  const dateStyle = typeof options?.dateStyle === "string" ? options.dateStyle : "medium";
  const timeStyle = !withTime || dateOnly
    ? undefined
    : typeof options?.timeStyle === "string"
      ? options.timeStyle
      : "short";
  const displayZone =
    typeof options?.timeZone === "string" ? options.timeZone : timeZone;
  const formatter = resolveAppDateTimeFormatter(
    locale,
    {
      dateStyle: dateStyle as Intl.DateTimeFormatOptions["dateStyle"],
      timeStyle: timeStyle as Intl.DateTimeFormatOptions["timeStyle"],
    },
    dateOnly ? "UTC" : displayZone
  );
  return formatter ? formatter.format(date) : null;
}

function formatNumberValue(
  value: unknown,
  options?: Record<string, unknown> | null,
  locale = uiDefaults.locale
) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  try {
    const key = `${locale}:${serializeFormatOptions(options)}`;
    const cached = NUMBER_FORMATTER_CACHE.get(key);
    if (cached) return cached.format(value);
    // Intl.NumberFormat throws on null options; pass undefined so plain number columns format.
    const formatter = new Intl.NumberFormat(
      locale,
      (options ?? undefined) as Intl.NumberFormatOptions | undefined
    );
    NUMBER_FORMATTER_CACHE.set(key, formatter);
    return formatter.format(value);
  } catch {
    return String(value);
  }
}

function isUuidLike(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return UUID_PATTERN.test(trimmed);
}

function formatStructuredResourceValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") {
    return isUuidLike(value) ? formatReferenceValue(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => formatStructuredResourceValue(entry, depth + 1));
  }
  if (!value || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      formatStructuredResourceValue(entry, depth + 1),
    ])
  );
}

export function formatResourceValue(
  value: unknown,
  meta?: ResourceFormatMeta
): string {
  const renderType = (
    meta?.renderType?.trim() || inferFieldRenderType(meta?.fieldKey)
  )?.toLowerCase();
  const label = formatResourceLabel(value, meta, renderType);
  if (label !== null) return label;

  const options = meta?.formatOptions ?? null;
  if (renderType === "id") {
    if (value === null || value === undefined) return "-";
    const text = String(value);
    return isUuidLike(text) ? formatReferenceValue(text) : formatIdValue(text);
  }
  if (renderType === "uuid") {
    if (value === null || value === undefined) return "-";
    return formatReferenceValue(String(value));
  }

  if (renderType === "date") {
    return formatDateValue(value, options, resolveActiveLocale(meta?.locale), false, meta?.timeZone) ?? "-";
  }
  if (renderType === "datetime" || renderType === "timestamp") {
    return formatDateValue(value, options, resolveActiveLocale(meta?.locale), true, meta?.timeZone) ?? "-";
  }
  if (renderType === "number") {
    return formatNumberValue(value, options, resolveActiveLocale(meta?.locale)) ?? "-";
  }
  if (renderType === "currency") {
    // Without a currency the amount is shown on its own; a made-up one would be wrong.
    const currency = typeof options?.currency === "string" && options.currency ? options.currency : undefined;
    return formatNumberValue(value, {
      ...options,
      style: currency ? "currency" : "decimal",
      currency,
    }, resolveActiveLocale(meta?.locale)) ?? "-";
  }
  if (renderType === "boolean") {
    if (typeof value === "boolean") return value ? "true" : "false";
  }

  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return value.toISOString();
  try {
    return JSON.stringify(formatStructuredResourceValue(value));
  } catch {
    return String(value);
  }
}

export function formatResourceSearchValue(
  value: unknown,
  meta?: ResourceFormatMeta
): string {
  const renderType = meta?.renderType?.toLowerCase();
  const label = formatResourceLabel(value, meta, renderType);
  if (label !== null) return label;

  if (renderType === "id" || renderType === "uuid") {
    return value === null || value === undefined ? "" : String(value);
  }
  if (renderType === "date") {
    const date = parseDate(value);
    return date ? date.toISOString().split("T")[0] ?? "" : "";
  }
  if (renderType === "datetime" || renderType === "timestamp") {
    const date = parseDate(value);
    return date ? date.toISOString() : "";
  }
  if (renderType === "number" || renderType === "currency") {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return value === null || value === undefined ? "" : String(value);
  }
  if (renderType === "boolean") {
    if (typeof value === "boolean") return value ? "true" : "false";
  }
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatIdValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "-";
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function formatDisplayIdentifierValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "-";
  if (trimmed.length <= 18) return trimmed;
  const head = 10;
  const tail = 6;
  if (trimmed.length <= head + tail + 3) return trimmed;
  return `${trimmed.slice(0, head)}...${trimmed.slice(-tail)}`;
}

export function isUuidValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return UUID_PATTERN.test(trimmed);
}

export function formatReferenceValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "-";
  if (trimmed.length <= 12) return trimmed;
  const token = trimmed.replace(/[^a-z0-9]/gi, "").toUpperCase();
  if (!token) return formatIdValue(trimmed);
  if (isUuidValue(trimmed) && token.length >= 8) {
    return `REF-${token.slice(0, 4)}${token.slice(-4)}`;
  }
  if (token.length >= 6) {
    return `REF-${token.slice(0, 3)}${token.slice(-3)}`;
  }
  return `REF-${token}`;
}

export function resolveRecordLabel(
  item: Record<string, unknown>,
  labelKeys: string[] = uiDefaults.resourceLabelKeys
): string | null {
  for (const key of labelKeys) {
    const value = item[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

export function resolveRecordDescriptor(
  item: Record<string, unknown>,
  descriptorKeys: string[] = uiDefaults.resourceDescriptorKeys
): string | null {
  for (const key of descriptorKeys) {
    const value = item[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}
