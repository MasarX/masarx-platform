// imports-list.ts: one list of imports. Import jobs (API and by hand) and file runs
// come from two reads; here they become the same kind of row. Also the plain names
// for stored codes and the errors file an operator can fix and upload again.
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import type { Translate } from '@/lib/i18n';

export type ImportTab = 'all' | 'running' | 'errors' | 'finished';
export type ImportCodeKind = 'kind' | 'source' | 'jobStatus' | 'runStatus' | 'writeMode' | 'rowStatus';

const CODE_LOOKUPS: Partial<Record<ImportCodeKind, string>> = {
  kind: 'import_job_kind',
  source: 'import_job_source',
  jobStatus: 'import_job_status',
  runStatus: 'tabular_import_run_status',
  writeMode: 'tabular_import_write_mode',
};

/** Plain name for a stored code, in the active language when the catalog has one. */
export function importCodeLabel(kind: ImportCodeKind, value: unknown, t: Translate): string {
  const lookup = CODE_LOOKUPS[kind];
  return (
    catalogLabel(t, `platformImports.codes.${kind}`, value) ??
    (lookup ? lookupRow(lookup, String(value ?? ''))?.label : undefined) ??
    humanizeToken(value, '—')
  );
}

export interface ImportListRow extends Record<string, unknown> {
  id: string;
  /** Which read the row came from, and so which side panel opens. */
  from: 'job' | 'file';
  kind_label: string;
  file_name: string | null;
  source: string;
  source_label: string;
  rows_done: number | null;
  rows_total: number | null;
  errors: number | null;
  started_by: string;
  status: string;
  status_label: string;
  status_tone: string;
  phase: 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';
  added_at: string | null;
  finished_at: string | null;
}

interface JobInput extends Record<string, unknown> {
  id: string;
  kind: string;
  source: string;
  status: string;
  submitted_at: string;
  completed_at?: string | null;
  row_count?: number | null;
  error_count?: number | null;
}

interface RunInput extends Record<string, unknown> {
  id: string;
  resource_key?: string | null;
  source_file_name?: string | null;
  status?: string | null;
  total_rows?: number | null;
  created_count?: number | null;
  updated_count?: number | null;
  skipped_count?: number | null;
  failed_count?: number | null;
  blocked_count?: number | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at?: string | null;
}

function jobPhase(status: string): ImportListRow['phase'] {
  const meta = lookupRow('import_job_status', status)?.metadata;
  if (meta?.is_running === true) return 'running';
  if (meta?.is_completed === true) return 'done';
  if (meta?.is_failed === true) return 'failed';
  if (meta?.is_queued === true) return 'waiting';
  return /cancel/.test(status) ? 'cancelled' : 'running';
}

function runPhase(run: RunInput): ImportListRow['phase'] {
  const status = run.status ?? '';
  if (lookupRow('tabular_import_run_status', status)?.metadata?.is_terminal === true) {
    if (/cancel/.test(status)) return 'cancelled';
    return /fail/.test(status) ? 'failed' : 'done';
  }
  return run.started_at || status === 'processing' ? 'running' : 'waiting';
}

export function jobListRow(job: JobInput, startedBy: string, t: Translate): ImportListRow {
  return {
    id: job.id,
    from: 'job',
    kind_label: importCodeLabel('kind', job.kind, t),
    file_name: null,
    source: job.source,
    source_label: importCodeLabel('source', job.source, t),
    // The job read has no count of finished rows, only how many it holds.
    rows_done: null,
    rows_total: job.row_count ?? null,
    errors: job.error_count ?? null,
    started_by: startedBy,
    status: job.status,
    status_label: importCodeLabel('jobStatus', job.status, t),
    status_tone: lookupRow('import_job_status', job.status)?.tone ?? 'neutral',
    phase: jobPhase(job.status),
    added_at: job.submitted_at,
    finished_at: job.completed_at ?? null,
  };
}

export function runListRow(run: RunInput, t: Translate): ImportListRow {
  const count = (value: unknown) => Number(value) || 0;
  const status = run.status ?? '';
  return {
    id: run.id,
    from: 'file',
    kind_label: importCodeLabel('kind', run.resource_key, t),
    file_name: run.source_file_name ?? null,
    source: 'file_upload',
    source_label: importCodeLabel('source', 'file_upload', t),
    rows_done:
      count(run.created_count) +
      count(run.updated_count) +
      count(run.skipped_count) +
      count(run.failed_count),
    rows_total: run.total_rows ?? null,
    errors: count(run.failed_count) + count(run.blocked_count),
    // The file run read does not say who uploaded the file.
    started_by: '—',
    status,
    status_label: importCodeLabel('runStatus', status, t),
    status_tone: lookupRow('tabular_import_run_status', status)?.tone ?? 'neutral',
    phase: runPhase(run),
    added_at: run.created_at ?? null,
    finished_at: run.completed_at ?? null,
  };
}

export function inImportTab(row: ImportListRow, tab: ImportTab): boolean {
  if (tab === 'running') return row.phase === 'running' || row.phase === 'waiting';
  if (tab === 'errors') return row.phase === 'failed' || (row.errors ?? 0) > 0;
  if (tab === 'finished') return row.phase === 'done' || row.phase === 'failed' || row.phase === 'cancelled';
  return true;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export interface ImportErrorRow {
  row: string;
  problem: string;
  /** The row as it was in the uploaded file, when the read returns it. */
  original: Record<string, unknown>;
}

const NOT_AN_ERROR = ['warn', 'warning', 'info'];

/** Rows of a file run that did not go in, with the problem and the original values. */
export function runErrorRows(rows: Array<Record<string, unknown>>): ImportErrorRow[] {
  return rows.flatMap((row) => {
    const diagnostics = [
      ...list(row.diagnostics),
      ...list(row.related_nodes).flatMap((node) => list(record(node).diagnostics)),
    ].map(record);
    const errors = diagnostics.filter(
      (entry) => !NOT_AN_ERROR.includes(String(entry.level ?? entry.severity ?? '').toLowerCase()),
    );
    const failed = /fail|block|error/.test(String(row.execution_status ?? ''));
    if (!failed && errors.length === 0) return [];
    const problems = errors.length
      ? errors.map((entry) => String(entry.message ?? '') || humanizeToken(entry.code))
      : (list(row.reason_messages).length ? list(row.reason_messages) : list(row.reason_codes)).map(String);
    const original = record(row.original_row);
    return [
      {
        row: String(row.row_number ?? ''),
        problem: [...new Set(problems.filter(Boolean))].join('; '),
        original: Object.keys(original).length ? original : record(row.mapped_row),
      },
    ];
  });
}

/** Sample errors an import job recorded, when it recorded any. */
export function jobErrorRows(summary: unknown): ImportErrorRow[] {
  return list(record(summary).sample_errors)
    .map(record)
    .map((entry) => ({
      row: String(entry.row ?? ''),
      problem: [entry.field, entry.reason]
        .filter(Boolean)
        .map((part) => humanizeToken(part))
        .join(': '),
      original: {},
    }));
}

function csvCell(value: unknown): string {
  const raw = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // A cell from an uploaded file must not run as a formula when the errors file is opened.
  const text = /^[=@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The original columns first, so the fixed file can be uploaded again, then row and problem. */
export function importErrorsCsv(errors: ImportErrorRow[], labels: { row: string; problem: string }): string {
  const columns = [...new Set(errors.flatMap((entry) => Object.keys(entry.original)))];
  return [
    [...columns, labels.row, labels.problem],
    ...errors.map((entry) => [...columns.map((key) => entry.original[key]), entry.row, entry.problem]),
  ]
    .map((cells) => cells.map(csvCell).join(','))
    .join('\n');
}
