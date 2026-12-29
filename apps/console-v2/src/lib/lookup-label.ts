import { extractLookupLabelMaps, resolveLookupValueLabel } from '@masarx/ui/resource-utils';
import { getConsoleCatalog } from '@/lib/i18n-catalog';

export type LookupTone = 'good' | 'warn' | 'danger' | 'info' | 'neutral' | 'ink';

const VALID_LOOKUP_TONES = new Set<LookupTone>(['good', 'warn', 'danger', 'info', 'neutral', 'ink']);

/**
 * Presentation tone defaults for canonical lookup values when a live `lookup_values` row omits
 * `tone` / `metadata.tone` (keeps mobile `LookupChip`, `DataTable`, and Dispatch aligned).
 */
const CATEGORY_LOOKUP_TONES: Record<string, Record<string, LookupTone>> = {
  driver_status: {
    active: 'good',
    inactive: 'neutral',
    suspended: 'danger',
  },
  vehicle_status: {
    active: 'good',
    in_service: 'good',
    on_shift: 'info',
    reserve: 'neutral',
    in_maintenance: 'warn',
    out_of_service: 'danger',
    inactive: 'neutral',
    retired: 'neutral',
  },
  driver_application_status: {
    submitted: 'info',
    pending: 'info',
    pending_review: 'warn',
    approved: 'good',
    rejected: 'danger',
    withdrawn: 'neutral',
  },
  basket_state: {
    forming: 'info',
    ready: 'good',
    reserved: 'info',
    dispatched: 'good',
    closed: 'neutral',
    cancelled: 'neutral',
    canceled: 'neutral',
  },
  route_run_status: {
    planned: 'info',
    pending: 'info',
    pending_review: 'warn',
    awaiting: 'info',
    in_progress: 'info',
    at_risk: 'warn',
    completed: 'good',
    cancelled: 'neutral',
    canceled: 'neutral',
  },
  constraint_check_status: {
    pass: 'good',
    warn: 'warn',
    danger: 'danger',
    failed: 'danger',
  },
};

const GENERIC_VALUE_TONES: Record<string, LookupTone> = {
  active: 'good',
  approved: 'good',
  completed: 'good',
  delivered: 'good',
  pass: 'good',
  ready: 'good',
  succeeded: 'good',
  verified: 'good',
  in_progress: 'info',
  pending: 'info',
  planned: 'info',
  at_risk: 'warn',
  pending_review: 'warn',
  warn: 'warn',
  breached: 'danger',
  danger: 'danger',
  failed: 'danger',
  out_of_service: 'danger',
  rejected: 'danger',
  suspended: 'danger',
};

const KNOWN_LOOKUP_FALLBACK_TONES: Record<string, Record<string, LookupTone>> = {
  route_run_status: {
    planned: 'info',
    pending: 'info',
    pending_review: 'warn',
    awaiting: 'info',
    in_progress: 'info',
    at_risk: 'warn',
    completed: 'good',
    cancelled: 'neutral',
    canceled: 'neutral',
  },
};

function catalogLookupLabel(category: string, key: string, locale: string): string | null {
  const catalog = getConsoleCatalog(locale === 'ar' ? 'ar' : 'en');
  const labels = catalog?.lookupLabel;
  if (!labels || typeof labels !== 'object') return null;
  const map = labels as Record<string, unknown>;
  const hit = map[`${category}__${key}`] ?? map[key];
  return typeof hit === 'string' && hit.trim() ? hit : null;
}

/**
 * Shared semantic tone resolver for lookup chips across `DataTable`, `LookupChip`, and Dispatch.
 * Explicit row tones always win; known presentation tones fill in when live `lookup_values` rows
 * omit `tone`; an existing row without a tone falls back to `neutral` (never `danger`).
 */
export function resolveLookupTone(
  category: string,
  value: unknown,
  row?: { tone?: string | null; metadata?: Record<string, unknown> | null } | null,
): LookupTone {
  const direct = row?.tone ?? (typeof row?.metadata?.tone === 'string' ? row.metadata.tone : undefined);
  if (direct && VALID_LOOKUP_TONES.has(direct as LookupTone)) {
    return direct as LookupTone;
  }
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  const byCategory = CATEGORY_LOOKUP_TONES[category]?.[normalized];
  if (byCategory) return byCategory;
  if (row) {
    return GENERIC_VALUE_TONES[normalized] ?? 'neutral';
  }
  return 'danger';
}

/**
 * Resolves known canonical lookup values (e.g. `route_run_status/pending_review`) when a live
 * `lookup_values` table omits the row, using the active EN/AR catalog while keeping unknown values
 * fail-closed (`null`).
 */
export function resolveKnownLookupFallback(
  category: string,
  value: unknown,
  locale: string,
): { label: string; tone: LookupTone } | null {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const tone = KNOWN_LOOKUP_FALLBACK_TONES[category]?.[normalized];
  if (!tone) return null;
  const label =
    catalogLookupLabel(category, normalized, locale) ??
    catalogLookupLabel(category, normalized, 'en') ??
    resolveLookupValueLabel(normalized, {
      locale: locale === 'ar' ? 'ar' : 'en',
      formatOptions: { lookup_category: category },
    });
  if (!label) return null;
  return { label, tone };
}

/**
 * A lookup row's label in the active language. English shows the row's own label. Arabic uses the row's Arabic label,
 * then the shared lookup-value catalog for its category, as the signed-in role label does (#2261), and falls back to
 * the row's label so a value a tenant added without an Arabic name still reads as a name.
 */
export function localizedLookupLabel(
  category: string,
  row: { value: unknown; label: string; label_ar?: string | null; metadata?: Record<string, unknown> | null },
  locale: string,
): string {
  if (locale !== 'ar') return row.label;
  const value = String(row.value ?? '');
  const { lookupLabels, lookupLabelsAr } = extractLookupLabelMaps([{ ...row, value }]);
  return (
    resolveLookupValueLabel(value, {
      locale,
      formatOptions: {
        lookup_category: category,
        lookup_labels: lookupLabels,
        lookup_labels_ar: lookupLabelsAr,
      },
    }) ?? row.label
  );
}
