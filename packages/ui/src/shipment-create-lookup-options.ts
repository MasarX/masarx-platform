import type { UiScopeOption } from "@masarx/api";
import { resolveUiMessages } from "@masarx/config";
import { buildLookupFallbackValue, isRawLookupReferenceLabel } from "./lookup-friendly-label";
import { STATUS_CREATED, STATUS_PENDING } from "./status-defaults";

export type LookupValueRow = {
  value: string;
  label?: string | null;
  sort_order?: number | null;
  is_default?: boolean | null;
};

export type LookupOption = {
  value: string;
  label: string;
  sortOrder: number | null;
  isDefault: boolean;
};

function trimLookupValue(value: string | null | undefined) {
  return String(value ?? "").trim();
}

function formatContextFallbackValue(value: string | null | undefined) {
  return buildLookupFallbackValue(value);
}

export const SHIPMENT_CREATE_STATUS_VALUES: ReadonlySet<string> = new Set([
  STATUS_PENDING,
  STATUS_CREATED,
]);

export function humanizeLookupValue(value: string) {
  return value
    .split(/[_-]+/)
    .filter(Boolean)
    .map((token) => token.charAt(0).toUpperCase() + token.slice(1))
    .join(" ");
}

export function sortLookupOptions(left: LookupOption, right: LookupOption) {
  const leftOrder = left.sortOrder ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.sortOrder ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
}

let regionDisplayNames: Intl.DisplayNames | null | undefined;

function getRegionDisplayNames() {
  if (regionDisplayNames !== undefined) {
    return regionDisplayNames;
  }
  try {
    regionDisplayNames = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    regionDisplayNames = null;
  }
  return regionDisplayNames;
}

export function formatCountryCodeLabel(value: string) {
  const normalized = trimLookupValue(value).toUpperCase();
  if (!normalized) return "";
  if (!/^[A-Z]{2}$/.test(normalized)) {
    return humanizeLookupValue(normalized);
  }
  try {
    return getRegionDisplayNames()?.of(normalized) ?? normalized;
  } catch {
    return normalized;
  }
}

export function buildSeedLookupOptions(params: {
  values: readonly (string | null | undefined)[];
  fallback?: readonly LookupOption[];
  resolveLabel?: (value: string) => string;
}) {
  const {
    values,
    fallback = [],
    resolveLabel = humanizeLookupValue,
  } = params;
  const options = new Map<string, LookupOption>();
  for (const option of fallback) {
    const normalized = trimLookupValue(option.value);
    if (!normalized) continue;
    options.set(normalized, {
      ...option,
      value: normalized,
    });
  }
  for (const value of values) {
    const normalized = trimLookupValue(value);
    if (!normalized || options.has(normalized)) continue;
    options.set(normalized, {
      value: normalized,
      label: resolveLabel(normalized) || normalized,
      sortOrder: null,
      isDefault: false,
    });
  }
  return Array.from(options.values()).sort(sortLookupOptions);
}

export function mergeLookupOptions(
  options: readonly LookupOption[],
  seedOptions: readonly LookupOption[],
) {
  const merged = new Map<string, LookupOption>();
  for (const option of options) {
    const normalized = trimLookupValue(option.value);
    if (!normalized) continue;
    merged.set(normalized, {
      ...option,
      value: normalized,
    });
  }
  for (const option of seedOptions) {
    const normalized = trimLookupValue(option.value);
    if (!normalized || merged.has(normalized)) continue;
    merged.set(normalized, {
      ...option,
      value: normalized,
    });
  }
  return Array.from(merged.values()).sort(sortLookupOptions);
}

export function buildLookupOptions(params: {
  rows: LookupValueRow[] | null | undefined;
  fallback: readonly LookupOption[];
  allowedValues?: ReadonlySet<string>;
}) {
  const { rows, fallback, allowedValues } = params;
  const filteredRows = Array.isArray(rows)
    ? rows.filter((row) => {
        const value = String(row?.value ?? "").trim();
        if (!value) return false;
        if (allowedValues && !allowedValues.has(value)) return false;
        return true;
      })
    : [];

  if (filteredRows.length === 0) {
    return [...fallback];
  }

  const options = filteredRows.map((row) => {
    const value = String(row.value ?? "").trim();
    return {
      value,
      label: String(row.label ?? "").trim() || humanizeLookupValue(value),
      sortOrder:
        typeof row.sort_order === "number" && Number.isFinite(row.sort_order)
          ? row.sort_order
          : null,
      isDefault: row.is_default === true,
    } satisfies LookupOption;
  });

  options.sort(sortLookupOptions);
  return options;
}

export function resolveLookupSelection(
  currentValue: string,
  options: readonly LookupOption[],
  fallbackValue = "",
) {
  const normalizedCurrent = currentValue.trim();
  if (normalizedCurrent && options.some((option) => option.value === normalizedCurrent)) {
    return normalizedCurrent;
  }
  return options.find((option) => option.isDefault)?.value ?? options[0]?.value ?? fallbackValue;
}

function resolveRegistryScopeLabel(
  scope: {
    scope_type?: string | null;
    scope_id?: string | null;
  } | null | undefined,
  scopeOptions?: UiScopeOption[] | null,
) {
  if (!Array.isArray(scopeOptions)) return "";
  const scopeType = String(scope?.scope_type ?? "").trim().toLowerCase();
  const scopeId = String(scope?.scope_id ?? "").trim();
  if (!scopeType || !scopeId) return "";

  for (const option of scopeOptions) {
    const optionScopeType = String(option?.scope_type ?? "").trim().toLowerCase();
    const optionScopeId = String(option?.scope_id ?? "").trim();
    if (optionScopeType !== scopeType || optionScopeId !== scopeId) continue;
    const optionLabel = String(option?.scope_label ?? "").trim();
    if (optionLabel && !isRawLookupReferenceLabel(optionLabel)) return optionLabel;
  }

  return "";
}

export function resolveScopeDisplayLabel(
  scope: {
    scope_type?: string | null;
    scope_id?: string | null;
    scope_label?: string | null;
  } | null | undefined,
  scopeOptions?: UiScopeOption[] | null,
) {
  const label = typeof scope?.scope_label === "string" ? scope.scope_label.trim() : "";
  if (label && !isRawLookupReferenceLabel(label)) return label;
  const registryLabel = resolveRegistryScopeLabel(scope, scopeOptions);
  if (registryLabel) return registryLabel;
  return formatContextFallbackValue(scope?.scope_id);
}

export function resolveOrganizationDisplayLabel(params: {
  organizationId?: string | null;
  organizationName?: string | null;
  scopeOptions?: UiScopeOption[] | null;
}) {
  const name = trimLookupValue(params.organizationName);
  if (name && !isRawLookupReferenceLabel(name)) return name;
  const registryLabel = resolveRegistryScopeLabel(
    { scope_type: "tenant", scope_id: params.organizationId },
    params.scopeOptions,
  );
  if (registryLabel) return registryLabel;
  return formatContextFallbackValue(params.organizationId);
}

let cachedServiceTypeLabelToKey: Map<string, string> | null = null;

function getServiceTypeLabelToKeyMap(): Map<string, string> {
  if (cachedServiceTypeLabelToKey) return cachedServiceTypeLabelToKey;
  const map = new Map<string, string>();
  for (const locale of ["en", "ar"]) {
    try {
      const messages = resolveUiMessages(locale) as {
        ui?: { resourceDetail?: { values?: { service_type?: Record<string, unknown> } } };
      };
      const entries = messages?.ui?.resourceDetail?.values?.service_type;
      if (!entries || typeof entries !== "object") continue;
      for (const [key, label] of Object.entries(entries)) {
        const normalizedKey = key.trim().toLowerCase();
        if (normalizedKey && !map.has(normalizedKey)) {
          map.set(normalizedKey, key.trim());
        }
        if (typeof label === "string") {
          const normalizedLabel = label.trim().toLowerCase();
          if (normalizedLabel && !map.has(normalizedLabel)) {
            map.set(normalizedLabel, key.trim());
          }
        }
      }
    } catch {
      // Keep canonical value passthrough if catalog messages are unavailable.
    }
  }
  cachedServiceTypeLabelToKey = map;
  return map;
}

export function resolveCanonicalServiceType(value: string) {
  const trimmed = trimLookupValue(value);
  if (!trimmed) return "";
  return getServiceTypeLabelToKeyMap().get(trimmed.toLowerCase()) ?? trimmed;
}
