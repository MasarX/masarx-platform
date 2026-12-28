// imports-shared.ts: helpers used by both the imports page and the upload panel.
import { getLookups } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, type Translate, type useI18n } from '@/lib/i18n';
import { importCodeLabel } from './imports-list';

export type FormatNumber = ReturnType<typeof useI18n>['fmtNumber'];

export interface TabularImportRunRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  resource_key?: string | null;
  relation_name?: string | null;
  write_mode?: string | null;
  status?: string | null;
  source_format?: string | null;
  source_file_name?: string | null;
  total_rows?: number | null;
  will_create?: number | null;
  will_update?: number | null;
  will_skip?: number | null;
  blocked_count?: number | null;
  warning_count?: number | null;
  created_count?: number | null;
  updated_count?: number | null;
  skipped_count?: number | null;
  failed_count?: number | null;
  task_id?: string | null;
  report_id?: string | null;
  mapping_config_id?: string | null;
  profile_name?: string | null;
  header_fingerprint?: string | null;
  sheet_name?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  summary?: Record<string, unknown> | null;
}

export function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function importSummaryLabel(key: string): string {
  return key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

export function normalizeMappingToken(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// A numeric data value in the app's digits; a dash, code or other text stays as it is.
export function displayNumber(value: unknown, fmtNumber: FormatNumber): string {
  const text = String(value ?? '').trim();
  return text !== '' && Number.isFinite(Number(text)) ? fmtNumber(Number(text)) : text;
}

// W54-D — kind / source option lists derive from canonical lookups SSOT
// (`import_job_kind` / `import_job_source`, seeded by imports.js
// Object.assign extension). Modules call `getLookups(...)` instead of
// declaring inline TS literal arrays so adding a new kind / source is a
// row mutation, not a code change. AGENTS.md §2 (ZERO HARDCODING) +
// §4 (SSOT). The result is a plain readonly array (no `as const`); the
// downstream form state types are unaffected since DataTable + the modal
// use `string` for value.
export function kindOptions(t: Translate): Array<{ value: string; label: string }> {
  return getLookups('import_job_kind')
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((r) => ({ value: r.value, label: importCodeLabel('kind', r.value, t) }));
}

export function sourceOptions(t: Translate): Array<{ value: string; label: string }> {
  return getLookups('import_job_source')
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((r) => ({ value: r.value, label: importCodeLabel('source', r.value, t) }));
}

/** The server refuses a table in English only; the reader gets the same sentence in the app language. */
export function importErrorText(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/only platform staff can import it/i.test(message))
    return t('platformImports.codes.refusal.platformOnly');
  if (/it belongs to the whole organization/i.test(message))
    return t('platformImports.codes.refusal.organizationOnly');
  return message;
}

export function isPermissionDeniedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /42501|permission denied|requires .*permission|requires .*capability/i.test(message);
}

export function diagnosticText(
  diagnostic: Record<string, unknown>,
  index: number,
  t: Translate,
  fmtNumber: FormatNumber,
): string {
  const message = String(diagnostic.message ?? '').trim();
  const code = String(diagnostic.code ?? '').trim();
  const field = String(diagnostic.fieldPath ?? diagnostic.field_path ?? diagnostic.field ?? '').trim();
  const row = displayNumber(diagnostic.row ?? diagnostic.row_number, fmtNumber);
  const body =
    catalogLabel(t, 'platformImports.codes.problem', code) ||
    message ||
    (code
      ? importSummaryLabel(code)
      : fill(t('platformImports.importSummary.issue'), { number: fmtNumber(index + 1) }));
  const parts = [row ? fill(t('platformImports.importSummary.row'), { row }) : '', field, body].filter(
    Boolean,
  );
  return parts.join(' - ');
}
