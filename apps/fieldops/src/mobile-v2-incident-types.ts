// Mobile V2 incident-type registry — types + defensive parser for the
// `mobile_incident_policy.types[]` payload resolved through the settings
// ladder.
//
// Engineering audit B1 / I2: the incident sheet's type registry was
// only ever a PREVIEW/DEV fixture and the `submit_fieldops_incident_v1`
// write RPC had zero callers. This module is the RN-free home of the
// `MobileV2IncidentType` contract so both the RPC hooks layer
// (`useFieldopsIncidentTypesRpc`) and the sheet component
// (`mobile-v2-sheet-incident.tsx`) share one definition, and the
// resolver payload is shape-validated before it reaches the UI.
//
// React-free so the jest unit runner covers the parser directly.

import { EN_STRINGS, getStrings, resolveLocaleCode, type FieldOpsStrings, type LocaleCode } from "./i18n";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { MOBILE_V2_ICON_NAMES } from "./mobile-v2-icon-specs";

export type MobileV2IncidentSeverity = "high" | "med" | "low";

/**
 * Required artefacts a driver must capture / trigger before submitting
 * an incident report. Resolved from `mobile_incident_policy.types[].needs`.
 * `photo` / `statement` gate the submit CTA; `geo` / `call_112` /
 * `call_999` are dispatcher-side markers and do not gate.
 */
export type MobileV2IncidentNeed =
  | "photo"
  | "geo"
  | "statement"
  | "call_112"
  | "call_999";

export interface MobileV2IncidentTypeLabels {
  readonly en?: string;
  readonly ar?: string;
}

export interface MobileV2IncidentType {
  readonly id: string;
  readonly label: string;
  readonly labels?: MobileV2IncidentTypeLabels;
  readonly icon: MobileV2IconName;
  readonly severity: MobileV2IncidentSeverity;
  readonly needs: ReadonlyArray<MobileV2IncidentNeed>;
}

/**
 * Labels shipped by the global default `mobile_incident_policy` seed.
 * A built-in type still carrying its shipped label uses the app catalog;
 * a tenant-configured label or bilingual override is shown as configured.
 */
export const DEFAULT_MOBILE_V2_INCIDENT_POLICY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  collision: "Vehicle collision",
  medical: "Medical emergency",
  theft: "Theft / robbery",
  damage: "Vehicle damage (no incident)",
  complaint: "Customer complaint",
  breakdown: "Vehicle breakdown",
});

const ICON_NAME_SET = new Set<string>(MOBILE_V2_ICON_NAMES as ReadonlyArray<string>);
const SEVERITY_SET = new Set<string>(["high", "med", "low"]);
const NEED_SET = new Set<string>([
  "photo",
  "geo",
  "statement",
  "call_112",
  "call_999",
]);

function parseString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractLocaleMapLabel(
  map: Record<string, unknown> | null,
  locale: LocaleCode,
): string | null {
  if (map === null) return null;
  const direct = parseString(map[locale]);
  if (direct !== null) return direct;
  for (const [key, raw] of Object.entries(map)) {
    if (key.trim().toLowerCase().split(/[-_]/, 1)[0] === locale) {
      const parsed = parseString(raw);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/**
 * Parse a single incident-type row. Returns null when required fields
 * are missing / wrong-typed so a malformed policy row is dropped rather
 * than crashing the sheet. Supports legacy single-string `label` rows as
 * well as bilingual `labels: { en, ar }` and `label_en` / `label_ar` rows.
 * `icon` falls back to `alert` (always present in the catalog) when the
 * policy supplies an unknown glyph; severity falls back to `med`.
 */
export function parseMobileV2IncidentType(value: unknown): MobileV2IncidentType | null {
  const row = asPlainObject(value);
  if (row === null) return null;
  const id = parseString(row.id);
  const labelsMap = asPlainObject(row.labels) ?? asPlainObject(row.label);
  const labelEn =
    extractLocaleMapLabel(labelsMap, "en") ??
    parseString(row.label_en) ??
    parseString(row.labelEn);
  const labelAr =
    extractLocaleMapLabel(labelsMap, "ar") ??
    parseString(row.label_ar) ??
    parseString(row.labelAr);
  const label = parseString(row.label) ?? labelEn ?? labelAr;
  if (id === null || label === null) return null;
  const iconRaw = parseString(row.icon);
  const icon: MobileV2IconName =
    iconRaw !== null && ICON_NAME_SET.has(iconRaw)
      ? (iconRaw as MobileV2IconName)
      : "alert";
  const severityRaw = parseString(row.severity);
  const severity: MobileV2IncidentSeverity =
    severityRaw !== null && SEVERITY_SET.has(severityRaw)
      ? (severityRaw as MobileV2IncidentSeverity)
      : "med";
  const needs: MobileV2IncidentNeed[] = [];
  if (Array.isArray(row.needs)) {
    for (const n of row.needs) {
      if (typeof n === "string" && NEED_SET.has(n) && !needs.includes(n as MobileV2IncidentNeed)) {
        needs.push(n as MobileV2IncidentNeed);
      }
    }
  }
  const labels: MobileV2IncidentTypeLabels | undefined =
    labelEn !== null || labelAr !== null
      ? Object.freeze({
          ...(labelEn !== null ? { en: labelEn } : {}),
          ...(labelAr !== null ? { ar: labelAr } : {}),
        })
      : undefined;
  return Object.freeze({
    id,
    label,
    ...(labels !== undefined ? { labels } : {}),
    icon,
    severity,
    needs: Object.freeze(needs),
  });
}

/** Find a configured incident type by ID (exact match first, then case-insensitive). */
export function findMobileV2IncidentType(
  types: ReadonlyArray<MobileV2IncidentType> | undefined,
  typeId: string,
): MobileV2IncidentType | undefined {
  if (types === undefined || types.length === 0) return undefined;
  const trimmed = typeId.trim();
  if (trimmed.length === 0) return undefined;
  const exact = types.find((entry) => entry.id === trimmed);
  if (exact !== undefined) return exact;
  const lower = trimmed.toLowerCase();
  return types.find((entry) => entry.id.trim().toLowerCase() === lower);
}

/**
 * Select the display label for an incident type in the active session locale:
 * 1) Explicit locale label from `mobile_incident_policy` (`labels[locale]`),
 * 2) Built-in app catalog translation when a built-in type still carries its shipped label,
 * 3) Safe fallback to the policy's single/default `label` (or other available locale label).
 */
export function resolveMobileV2IncidentTypeLabel(
  type: MobileV2IncidentType,
  locale: string,
  strings?: FieldOpsStrings,
): string {
  const localeCode = resolveLocaleCode(locale);
  const explicit = parseString(type.labels?.[localeCode]);
  if (explicit !== null) return explicit;
  const resolvedStrings = strings ?? getStrings(localeCode);
  const key = type.id.trim().toLowerCase();
  const localizedGeneral: Readonly<Record<string, string>> = resolvedStrings.incident.types;
  const enGeneral: Readonly<Record<string, string>> = EN_STRINGS.incident.types;
  const rawLabel = parseString(type.label);
  if (
    rawLabel !== null &&
    Object.hasOwn(localizedGeneral, key) &&
    (DEFAULT_MOBILE_V2_INCIDENT_POLICY_LABELS[key] === rawLabel ||
      enGeneral[key] === rawLabel)
  ) {
    return localizedGeneral[key]!;
  }
  return rawLabel ?? parseString(type.labels?.en) ?? parseString(type.labels?.ar) ?? type.id;
}

/**
 * Parse the `mobile_incident_policy` resolver payload into a typed
 * incident-type list. Accepts either a bare array of rows or an object
 * envelope carrying a `types` array (the policy `value` shape). Returns
 * an empty array when the payload is malformed — callers fall back to
 * the fixture in that case.
 */
export function parseMobileV2IncidentTypeList(
  value: unknown,
): ReadonlyArray<MobileV2IncidentType> {
  const rows = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object" && Array.isArray((value as Record<string, unknown>).types)
      ? ((value as Record<string, unknown>).types as ReadonlyArray<unknown>)
      : null;
  if (rows === null) return Object.freeze([]);
  const out: MobileV2IncidentType[] = [];
  for (const r of rows) {
    const parsed = parseMobileV2IncidentType(r);
    if (parsed !== null) out.push(parsed);
  }
  return Object.freeze(out);
}
