// imports.tsx — W16-5. Operator import_jobs lifecycle surface.
//
// Replaces the legacy PREVIEW wizard with a canonical DataTable backed by
// the SSOT public.import_jobs table from
// supabase/migrations/202604301900_import_jobs.sql. The five-step canonical
// data flow is preserved end-to-end:
//
//   • Read seam — `useResourceList<ImportJobRow>('import_jobs')` mirrors the
//     canonical public.import_jobs projection (id, organization_id, kind,
//     source, status, submitted_at, started_at, completed_at,
//     submitted_by_user_id, row_count, error_count, error_summary jsonb,
//     correlation_id, cancelled_reason).
//   • Submit / Cancel write seams — useImportJobCreate / useImportJobCancel
//     route through the canonical RPCs `import_job_create_v1(p_args)` and
//     `import_job_cancel_v1(p_args)` per
//     supabase/migrations/202604301905_import_job_rpcs_v1.sql. Each RPC
//     returns the canonical envelope `{ ok, import_job_id, status,
//     correlation_id, settings_resolution_id }`. Capability gate is
//     `imports.write` (mirrors RLS policy on public.import_jobs).
//   • Read gate — `imports.read` denies the page entirely when missing.
//
// Operator UX:
//   • One list of import jobs and file runs, with where each came from, and tabs
//     for running, with errors and finished. A failed read of one never hides the other.
//   • KPI strip: total / queued / running / completed today / failed today.
//   • Page-header actions: Upload file (mappings.write) and New import (imports.write).
//   • Side panel: the errors first, with a file to work from, then the detail.
//
// SSOT comment: the FE row interface here mirrors the canonical column
// shape one-to-one (no FE-fictional columns). Production cutover is a
// single getSupabaseClient() branch flip in ui_list_resource_v1.

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { ScopePill } from '@/components/ScopePill';
import { Button } from '@/components/Button';
import { KPICard } from '@/components/KPICard';
import { StateView } from '@/components/StateView';
import { DeferredView } from '@/components/DeferredView';
import { DataTable, type DataTableColumn, type DataTableAction } from '@/components/DataTable';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { pollWhileVisible } from '@/hooks/pollWhileVisible';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import {
  useResourceList,
  useResource,
  useImportJobCreate,
  useImportJobCancel,
  useResourceImportStudioCancel,
} from '@/lib/queries';
import { catalogLabel } from '@/lib/decision-labels';
import { pushToast } from '@/components/toastStore';
import * as consoleApi from '@/lib/api';
import {
  getLookups,
  lookupRow,
  type ResourceImportStudioCancelResult,
} from '@/lib/api';
import { openShipmentContextDrawer } from '@/modules/operate/shipment-drawer';
import {
  openWorkflowRunContextDrawer,
  type WorkflowRunContextRecord,
  type WorkflowRunDomainEvent,
} from '@/modules/workflows/workflow-run-context';
import { Chip, type ChipKind } from '@/components/Chip';
import { ImportCancelReasonForm } from './imports-cancel';
import { ImportErrors } from './imports-errors';
import {
  importCodeLabel,
  inImportTab,
  jobErrorRows,
  jobListRow,
  runErrorRows,
  runListRow,
  type ImportListRow,
  type ImportTab,
} from './imports-list';
import {
  diagnosticText,
  displayNumber,
  importSummaryLabel,
  isPermissionDeniedError,
  kindOptions,
  normalizeMappingToken,
  objectRecord,
  sourceOptions,
  type FormatNumber,
  type TabularImportRunRow,
} from './imports-shared';
import { ToolTabPanel, ToolTabs } from './tool-tabs';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';

// The upload panel opens on demand, so its code loads on demand.
const loadImportsUpload = () => import('./imports-upload');

// ---------- Domain types (mirror SSOT 1:1) ----------

interface ImportJobRow extends Record<string, unknown> {
  id: string;
  organization_id?: string;
  kind: string;
  source: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  submitted_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  submitted_by_user_id?: string | null;
  row_count?: number | null;
  error_count?: number | null;
  error_summary?: Record<string, unknown> | null;
  correlation_id?: string | null;
  cancelled_reason?: string | null;
  created_at?: string;
  updated_at?: string;
}

// W28 — `ImportJobDirectoryRow` mirrors the SQL view
// `public.v_import_job_directory` (supabase/migrations/202604302620_v_import_job_directory.sql).
// Read-only projection; pairs with `ImportJobRow` (canonical SSOT) for
// derivation-heavy decorations: tenant_label, submitted_by_label/email,
// row_count_value/error_count_value (NULL-safe defaults), lifecycle flags
// (is_terminal/is_active/is_failed/has_errors), timing aggregates
// (duration_seconds/queue_wait_seconds/age_seconds), error_summary_count.
interface ImportJobDirectoryRow extends Record<string, unknown> {
  id: string;
  tenant_label: string | null;
  submitted_by_label: string | null;
  submitted_by_email: string | null;
  row_count_value: number;
  error_count_value: number;
  is_terminal: boolean;
  is_active: boolean;
  is_failed: boolean;
  has_errors: boolean;
  duration_seconds: number | null;
  queue_wait_seconds: number | null;
  age_seconds: number;
  error_summary_count: number;
}

interface TabularImportRunSampleRow extends Record<string, unknown> {
  row_number?: number | null;
  execution_status?: string | null;
  action?: string | null;
  diagnostics?: unknown[] | null;
  coercions?: unknown[] | null;
  mapped_row?: Record<string, unknown> | null;
  target_record_id?: string | null;
  workflow_run_id?: string | null;
  workflow_status?: string | null;
  primary_result?: Record<string, unknown> | null;
  reason_codes?: unknown[] | null;
  reason_messages?: unknown[] | null;
  related_nodes?: unknown[] | null;
}

interface TabularImportRunDetailRow extends TabularImportRunRow {
  artifacts?: unknown[] | null;
  rows?: TabularImportRunSampleRow[] | null;
  report?: Record<string, unknown> | null;
}

function importSummaryValue(value: unknown, t: Translate, fmtNumber: FormatNumber, tCount: TranslateCount): string {
  if (value == null || value === '') return '-';
  if (typeof value === 'boolean') return value ? t('platformImports.importSummary.yes') : t('platformImports.importSummary.no');
  if (typeof value === 'number') return Number.isFinite(value) ? fmtNumber(value) : '-';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return formatPayloadCount(value, tCount);
  return String(value);
}

function importSummaryRows(value: Record<string, unknown>, t: Translate, fmtNumber: FormatNumber, tCount: TranslateCount): KvRow[] {
  return Object.entries(value).map(([key, entry]) => ({
    key,
    label: catalogLabel(t, 'platformImports.codes.summary', key) ?? importSummaryLabel(key),
    value: importSummaryValue(entry, t, fmtNumber, tCount),
    editable: false,
  }));
}

function sourceRequiresPreparedFile(value: string): boolean {
  const row = lookupRow('import_job_source', value);
  return row?.metadata?.requires_prepared_file === true;
}

function directSubmitSourceOptions(t: Translate): Array<{ value: string; label: string }> {
  return sourceOptions(t).filter((option) => !sourceRequiresPreparedFile(option.value));
}

function importColumns(t: Translate, fmtNumber: FormatNumber): DataTableColumn<ImportListRow>[] {
  return [
    {
      key: 'kind_label',
      label: t('platformImports.list.what'),
      sortable: true,
      filterable: true,
      searchText: (row) => `${row.kind_label} ${row.file_name ?? ''}`,
      render: (_value, row) => (
        <span style={{ display: 'grid', minWidth: 0 }}>
          <span>{row.kind_label}</span>
          {row.file_name ? <bdi className="muted" style={{ overflowWrap: 'anywhere' }}>{row.file_name}</bdi> : null}
        </span>
      ),
    },
    { key: 'source_label', label: t('platformImports.list.cameFrom'), sortable: true, filterable: true },
    {
      key: 'rows_total',
      label: t('platformImports.importsModule.rows'),
      align: 'right',
      sortable: true,
      type: 'number',
      render: (_value, row) => {
        const total = row.rows_total == null ? '—' : fmtNumber(row.rows_total);
        return (
          <bdi className="mono" dir="ltr">
            {row.rows_done == null ? total : `${fmtNumber(row.rows_done)} / ${total}`}
          </bdi>
        );
      },
    },
    {
      key: 'errors',
      label: t('platformImports.importsModule.errors'),
      align: 'right',
      sortable: true,
      type: 'number',
      render: (_value, row) => (row.errors == null ? '—' : <bdi className="mono">{fmtNumber(row.errors)}</bdi>),
    },
    { key: 'started_by', label: t('platformImports.list.startedBy'), sortable: true, filterable: true },
    {
      key: 'status_label',
      phone: 'status',
      label: t('platformImports.importsModule.status'),
      sortable: true,
      filterable: true,
      render: (_value, row) => <Chip label={row.status_label} kind={row.status_tone as ChipKind} size="xs" />,
    },
    { key: 'added_at', label: t('platformImports.list.added'), format: 'datetime', sortable: true },
    { key: 'finished_at', label: t('platformImports.list.finished'), format: 'datetime', sortable: true, hidden: true },
  ];
}

function isCancellable(row: ImportJobRow): boolean {
  // W71-Platform (Cycle F-R-11) closure — cancellable gate resolves through
  // canonical `import_job_status.metadata.is_cancellable`
  // instead of inline `'queued'|'running'` literal compares. AGENTS.md §2
  // (ZERO HARDCODING) + §6 (row-driven by configuration).
  return lookupRow('import_job_status', row.status ?? '')?.metadata?.is_cancellable === true;
}

function isFileRunCancellable(row: TabularImportRunRow): boolean {
  return lookupRow('tabular_import_run_status', row.status ?? '')?.metadata?.is_cancellable === true;
}

function isFileRunTerminal(row: TabularImportRunRow): boolean {
  return lookupRow('tabular_import_run_status', row.status ?? '')?.metadata?.is_terminal === true;
}

function isFileRunAwaitingBackendProgress(row: TabularImportRunRow): boolean {
  return !isFileRunTerminal(row) && Boolean(row.task_id || row.started_at);
}

function firstNumeric(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function countValue(value: unknown, fmtNumber: FormatNumber): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? fmtNumber(parsed) : '-';
}

function mergeRunDetail(
  initial: TabularImportRunRow,
  detail: TabularImportRunDetailRow | null | undefined,
): TabularImportRunDetailRow {
  return { ...initial, ...(detail ?? {}) };
}

function runSummary(run: TabularImportRunDetailRow): Record<string, unknown> | null {
  const summary = objectRecord(run.summary);
  return Object.keys(summary).length > 0 ? summary : null;
}

function runCancellationReason(run: TabularImportRunDetailRow): string | null {
  const summary = objectRecord(run.summary);
  const cancellation = objectRecord(summary.cancellation);
  const reason = String(
    cancellation.reason
      ?? summary.cancel_reason
      ?? summary.cancellation_reason
      ?? '',
  ).trim();
  return reason || null;
}

function runReport(run: TabularImportRunDetailRow): Record<string, unknown> | null {
  const report = objectRecord(run.report);
  return Object.keys(report).length > 0 ? report : null;
}

function runRows(run: TabularImportRunDetailRow): TabularImportRunSampleRow[] {
  const summaryRows = objectRecord(run.summary).rows_preview;
  const rows: unknown[] = Array.isArray(run.rows) && run.rows.length > 0
    ? run.rows
    : Array.isArray(summaryRows)
      ? summaryRows
      : [];
  return rows.map((row) => objectRecord(row) as TabularImportRunSampleRow);
}

function relatedNodes(row: TabularImportRunSampleRow): Record<string, unknown>[] {
  return Array.isArray(row.related_nodes)
    ? row.related_nodes.map(objectRecord).filter((node) => Object.keys(node).length > 0)
    : [];
}

function rowWorkflowRunId(row: TabularImportRunSampleRow): string {
  const primaryResult = objectRecord(row.primary_result);
  return String(row.workflow_run_id ?? primaryResult.workflow_run_id ?? '').trim();
}

function rowWorkflowStatus(row: TabularImportRunSampleRow): string {
  const primaryResult = objectRecord(row.primary_result);
  return String(row.workflow_status ?? primaryResult.workflow_status ?? '').trim();
}

function importHandoffRows(run: TabularImportRunDetailRow, t: Translate): Array<{
  key: string;
  label: string;
  resource: string;
  id: string;
  rowNumber: string;
  status: string;
  workflowRunId: string;
  workflowStatus: string;
}> {
  const out: Array<{
    key: string;
    label: string;
    resource: string;
    id: string;
    rowNumber: string;
    status: string;
    workflowRunId: string;
    workflowStatus: string;
  }> = [];
  const seen = new Set<string>();
  const primaryResource = String(run.resource_key ?? '').trim();
  const add = (
    label: string,
    resource: string,
    id: unknown,
    rowNumber: unknown,
    status: unknown,
    workflowRunId: unknown = '',
    workflowStatus: unknown = '',
  ) => {
    const normalizedId = String(id ?? '').trim();
    const normalizedResource = String(resource ?? '').trim();
    if (!normalizedId || !normalizedResource) return;
    const key = `${normalizedResource}:${normalizedId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      key,
      label,
      resource: normalizedResource,
      id: normalizedId,
      rowNumber: String(rowNumber ?? '-'),
      status: String(status ?? '-'),
      workflowRunId: String(workflowRunId ?? '').trim(),
      workflowStatus: String(workflowStatus ?? '').trim(),
    });
  };

  for (const row of runRows(run)) {
    const workflowRunId = rowWorkflowRunId(row);
    const workflowStatus = rowWorkflowStatus(row);
    add(
      primaryResource === 'shipments'
        ? t('platformImports.importFileRunDrawerBody.shipmentRecord')
        : t('platformImports.importFileRunDrawerBody.targetRecord'),
      primaryResource,
      row.target_record_id,
      row.row_number,
      row.execution_status,
      isShipmentHandoffResource(primaryResource) ? workflowRunId : '',
      isShipmentHandoffResource(primaryResource) ? workflowStatus : '',
    );
    for (const node of relatedNodes(row)) {
      add(
        String(node.target_label ?? node.node_label ?? node.node_key ?? t('platformImports.importFileRunDrawerBody.relatedRecord')),
        String(node.target_resource ?? ''),
        node.target_record_id,
        row.row_number,
        node.execution_status ?? row.execution_status,
      );
    }
  }

  return out;
}

function isShipmentHandoffResource(resource: string): boolean {
  return normalizeMappingToken(resource) === 'shipments';
}

function rowDiagnostics(run: TabularImportRunDetailRow): unknown[] {
  const diagnostics: unknown[] = [];
  for (const row of runRows(run)) {
    if (Array.isArray(row.diagnostics)) {
      for (const diagnostic of row.diagnostics) diagnostics.push({ row: row.row_number, ...objectRecord(diagnostic) });
    }
    for (const node of relatedNodes(row)) {
      if (Array.isArray(node.diagnostics)) {
        for (const diagnostic of node.diagnostics) {
          diagnostics.push({
            row: row.row_number,
            node: node.node_key ?? node.target_resource,
            ...objectRecord(diagnostic),
          });
        }
      }
    }
  }
  return diagnostics;
}

function ImportFileRunDrawerBody({
  initialRun,
  onOpenShipment,
  onOpenWorkflowRun,
  onRunRefresh,
}: {
  initialRun: TabularImportRunRow;
  onOpenShipment: (shipmentId: string) => void;
  onOpenWorkflowRun: (workflowRunId: string, context: { importRunId: string; recordId: string; rowNumber: string }) => void;
  onRunRefresh?: () => Promise<unknown>;
}) {
  const { t, fmtNumber, fmtDateTime, tCount } = useI18n();
  const detailQuery = useResource<TabularImportRunDetailRow>('tabular_import_runs', initialRun.id);
  const cancelMutation = useResourceImportStudioCancel();
  const modal = useModal();
  const [cancelResult, setCancelResult] = useState<ResourceImportStudioCancelResult | null>(null);
  const detailRun = mergeRunDetail(initialRun, detailQuery.data);
  const run = cancelResult
    ? mergeRunDetail(detailRun, objectRecord(cancelResult.run) as TabularImportRunDetailRow)
    : detailRun;
  const summary = runSummary(run);
  const report = runReport(run);
  const rows = runRows(run);
  const diagnostics = rowDiagnostics(run);
  const handoffRows = importHandoffRows(run, t);
  const cancellationReason = runCancellationReason(run);
  const canCancelRun = isFileRunCancellable(run);
  const awaitingBackendProgress = isFileRunAwaitingBackendProgress(run);
  const refetchRun = detailQuery.refetch;
  const processedCount = [
    run.created_count,
    run.updated_count,
    run.skipped_count,
    run.failed_count,
  ].reduce<number>((total, value) => total + (firstNumeric(value) ?? 0), 0);
  const createdCount = firstNumeric(run.created_count) ?? 0;
  const updatedCount = firstNumeric(run.updated_count) ?? 0;
  const skippedCount = firstNumeric(run.skipped_count) ?? 0;
  const failedCount = firstNumeric(run.failed_count) ?? 0;
  const blockedCount = firstNumeric(run.blocked_count) ?? 0;
  const mixedOutcome = (createdCount + updatedCount + skippedCount) > 0 && (failedCount + blockedCount) > 0;
  const runStatusLabel = importCodeLabel('runStatus', run.status, t);
  const errorRows = runErrorRows(rows);

  const kvRows: KvRow[] = [
    { key: 'id', label: t('platformImports.importFileRunDrawerBody.runReference'), value: run.id ? t('platformImports.importFileRunDrawerBody.recorded') : '-', editable: false },
    { key: 'resource_key', label: t('platformImports.importFileRunDrawerBody.resource'), value: importCodeLabel('kind', run.resource_key, t), editable: false },
    { key: 'relation_name', label: t('platformImports.importFileRunDrawerBody.destination'), value: run.relation_name ? t('platformImports.importFileRunDrawerBody.configured') : '-', editable: false },
    { key: 'write_mode', label: t('platformImports.importFileRunDrawerBody.writeMode'), value: importCodeLabel('writeMode', run.write_mode, t), editable: false },
    { key: 'status', label: t('platformImports.importFileRunDrawerBody.status'), value: runStatusLabel, editable: false },
    { key: 'source_file_name', label: t('platformImports.importFileRunDrawerBody.sourceFile'), value: run.source_file_name ?? '-', editable: false },
    { key: 'source_format', label: t('platformImports.importFileRunDrawerBody.sourceFormat'), value: run.source_format ?? '-', editable: false },
    { key: 'sheet_name', label: t('platformImports.importFileRunDrawerBody.sheet'), value: run.sheet_name ?? '-', editable: false },
    { key: 'total_rows', label: t('platformImports.importFileRunDrawerBody.rows'), value: countValue(run.total_rows, fmtNumber), editable: false },
    { key: 'will_create', label: t('platformImports.importFileRunDrawerBody.willCreate'), value: countValue(run.will_create, fmtNumber), editable: false },
    { key: 'will_update', label: t('platformImports.importFileRunDrawerBody.willUpdate'), value: countValue(run.will_update, fmtNumber), editable: false },
    { key: 'will_skip', label: t('platformImports.importFileRunDrawerBody.willSkip'), value: countValue(run.will_skip, fmtNumber), editable: false },
    { key: 'processed_count', label: t('platformImports.importFileRunDrawerBody.processedRows'), value: fmtNumber(processedCount), editable: false },
    { key: 'created_count', label: t('platformImports.importFileRunDrawerBody.created'), value: countValue(run.created_count, fmtNumber), editable: false },
    { key: 'updated_count', label: t('platformImports.importFileRunDrawerBody.updated'), value: countValue(run.updated_count, fmtNumber), editable: false },
    { key: 'skipped_count', label: t('platformImports.importFileRunDrawerBody.skipped'), value: countValue(run.skipped_count, fmtNumber), editable: false },
    { key: 'failed_count', label: t('platformImports.importFileRunDrawerBody.failed'), value: countValue(run.failed_count, fmtNumber), editable: false },
    { key: 'blocked_count', label: t('platformImports.importFileRunDrawerBody.blocked'), value: countValue(run.blocked_count, fmtNumber), editable: false },
    { key: 'warning_count', label: t('platformImports.importFileRunDrawerBody.warnings'), value: countValue(run.warning_count, fmtNumber), editable: false },
    { key: 'profile_name', label: t('platformImports.importFileRunDrawerBody.mappingProfile'), value: run.profile_name ?? '-', editable: false },
    { key: 'mapping_config_id', label: t('platformImports.importFileRunDrawerBody.mappingProfileLink'), value: run.mapping_config_id ? t('platformImports.importFileRunDrawerBody.linked') : '-', editable: false },
    { key: 'task_id', label: t('platformImports.importFileRunDrawerBody.taskLink'), value: run.task_id ? t('platformImports.importFileRunDrawerBody.linked') : '-', editable: false },
    { key: 'report_id', label: t('platformImports.importFileRunDrawerBody.reportLink'), value: run.report_id ? t('platformImports.importFileRunDrawerBody.linked') : '-', editable: false },
    { key: 'created_at', label: t('platformImports.importFileRunDrawerBody.preparedAt'), value: run.created_at ? fmtDateTime(run.created_at) : '-', editable: false },
    { key: 'started_at', label: t('platformImports.importFileRunDrawerBody.startedAt'), value: run.started_at ? fmtDateTime(run.started_at) : '-', editable: false },
    { key: 'completed_at', label: t('platformImports.importFileRunDrawerBody.completedAt'), value: run.completed_at ? fmtDateTime(run.completed_at) : '-', editable: false },
    { key: 'cancel_reason', label: t('platformImports.importFileRunDrawerBody.cancelReason'), value: cancellationReason ?? '-', editable: false },
  ];

  function openCancelFileRunModal() {
    modal.open({
      title: t('platformImports.importFileRunDrawerBody.cancelFileImportRun'),
      body: (
        <ImportCancelReasonForm
          jobId={run.id}
          jobStatus={runStatusLabel}
          entityLabel={t('platformImports.importFileRunDrawerBody.run')}
          bodyText={t('platformImports.importFileRunDrawerBody.cancellingStopsTheActive')}
          onClose={() => modal.close()}
          onSubmit={async (reason) => {
            const result = await cancelMutation.mutateAsync({ run_id: run.id, reason });
            setCancelResult(result);
            await detailQuery.refetch();
            await onRunRefresh?.();
            pushToast(t('platformImports.importFileRunDrawerBody.fileImportRunCanceled'), 'warn');
            modal.close();
          }}
        />
      ),
    });
  }

  useEffect(() => {
    if (!awaitingBackendProgress) return undefined;
    return pollWhileVisible(() => {
      void refetchRun();
      void onRunRefresh?.();
    }, 4000);
  }, [awaitingBackendProgress, onRunRefresh, refetchRun]);

  return (
    <div data-testid="imports-file-run-drawer">
      {modal.node}
      {detailQuery.isLoading ? (
        <div className="state__hint" style={{ padding: '0 14px 8px' }}>
          {t('platformImports.importFileRunDrawerBody.loadingRunDetails')}
        </div>
      ) : detailQuery.error ? (
        <StateView
          kind={isPermissionDeniedError(detailQuery.error) ? 'denied' : 'error'}
          capability={isPermissionDeniedError(detailQuery.error) ? CAP.MAPPINGS_READ : undefined}
          title={t('platformImports.importFileRunDrawerBody.runDetailsUnavailable')}
          hint={(detailQuery.error as Error).message}
        />
      ) : (
        <div className="sr-only" role="status" data-testid="imports-file-run-readback">
          {t('platformImports.importFileRunDrawerBody.runDetailsLoaded')}
        </div>
      )}
      <div
                data-testid="imports-file-run-outcome"
        style={{ padding: '10px 14px' }}
      >
        <strong>{mixedOutcome ? t('platformImports.importFileRunDrawerBody.partialImportSummary') : fill(t('platformImports.importFileRunDrawerBody.importSummary'), { runStatusLabel: String(runStatusLabel) })}</strong>
        {' - '}
        {fill(t('platformImports.importFileRunDrawerBody.outcomeCounts'), { createdCount: fmtNumber(createdCount), updatedCount: fmtNumber(updatedCount), skippedCount: fmtNumber(skippedCount), failedCount: fmtNumber(failedCount), blockedCount: fmtNumber(blockedCount) })}
      </div>
      <ImportErrors
        errors={errorRows}
        total={failedCount + blockedCount}
        fileName={`${(run.source_file_name ?? 'import').replace(/\.[^.]+$/, '')}-errors.csv`}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '0 14px 10px' }}>
        {canCancelRun ? (
          <Button
            size="sm"
            kind="danger"
            iconName="close"
            label={cancelMutation.isPending ? t('platformImports.importFileRunDrawerBody.cancelingRun') : t('platformImports.importFileRunDrawerBody.cancelRun')}
            capability={CAP.MAPPINGS_WRITE}
            disabled={cancelMutation.isPending}
            onClick={openCancelFileRunModal}
          />
        ) : isFileRunTerminal(run) ? null : (
          <span className="state__hint">{t('platformImports.importFileRunDrawerBody.thisFileRunIs')}</span>
        )}
        {cancelResult ? (
          <span className="state__hint" data-testid="imports-file-run-cancel-readback">
            {fill(t('platformImports.importFileRunDrawerBody.cancelConfirmedWithStatus'), { value: runStatusLabel })}
          </span>
        ) : null}
      </div>
      {isFileRunTerminal(run) ? (
        <div
          className="state__hint"
          data-testid="imports-file-run-terminal-guard"
          style={{ padding: '0 14px 8px' }}
        >
          {t('platformImports.importFileRunDrawerBody.terminalFileRunsCannot')}
        </div>
      ) : null}
      {awaitingBackendProgress ? (
        <div className="state__hint" data-testid="imports-file-run-live-watch" style={{ padding: '0 14px 8px' }}>
          {t('platformImports.importFileRunDrawerBody.watchingImportProgressThis')}
        </div>
      ) : null}
      {cancelMutation.error ? (
        <StateView
          kind="error"
          title={t('platformImports.importFileRunDrawerBody.fileRunCancelFailed')}
          hint={(cancelMutation.error as Error).message}
        />
      ) : null}
      <div className="section-eyebrow" style={{ marginTop: 12 }}>
        {t('platformImports.importFileRunDrawerBody.shipmentRecipientAddressHandoff')}
      </div>
      {handoffRows.length > 0 ? (
        <div style={{ margin: '4px 14px', overflow: 'auto' }}>
          <table className="dt__table" data-testid="imports-file-run-handoff">
            <thead>
              <tr>
                <th>{t('platformImports.importFileRunDrawerBody.record')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.resource')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.id')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.row')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.status')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.workflow')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.workflowStatus')}</th>
                <th>{t('platformImports.importFileRunDrawerBody.action')}</th>
              </tr>
            </thead>
            <tbody>
              {handoffRows.map((handoff) => {
                const canOpenShipment = isShipmentHandoffResource(handoff.resource);
                return (
                  <tr key={handoff.key}>
                    <td>{handoff.label}</td>
                    <td>{importCodeLabel('kind', handoff.resource, t)}</td>
                    <td><bdi className="mono">{handoff.id}</bdi></td>
                    <td className="mono">{displayNumber(handoff.rowNumber, fmtNumber)}</td>
                    <td>{importCodeLabel('rowStatus', handoff.status, t)}</td>
                    <td><bdi className="mono">{handoff.workflowRunId || '—'}</bdi></td>
                    <td>{importCodeLabel('rowStatus', handoff.workflowStatus, t)}</td>
                    <td>
                      {canOpenShipment ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          <Button
                            size="sm"
                            kind="ghost"
                            iconName="eye"
                            label={t('platformImports.importFileRunDrawerBody.openShipment')}
                            capability={CAP.SHIPMENTS_READ}
                            ariaLabel={fill(t('platformImports.importFileRunDrawerBody.openShipmentContext'), { id: String(handoff.id) })}
                            onClick={() => onOpenShipment(handoff.id)}
                          />
                          {handoff.workflowRunId ? (
                            <Button
                              size="sm"
                              kind="ghost"
                              iconName="trace_tree"
                              label={t('platformImports.importFileRunDrawerBody.openWorkflow')}
                              capability={CAP.WORKFLOWS_READ}
                              ariaLabel={fill(t('platformImports.importFileRunDrawerBody.openImportWorkflowContext'), { workflowRunId: String(handoff.workflowRunId) })}
                              onClick={() => onOpenWorkflowRun(handoff.workflowRunId, {
                                importRunId: run.id,
                                recordId: handoff.id,
                                rowNumber: handoff.rowNumber,
                              })}
                            />
                          ) : null}
                        </div>
                      ) : (
                        <span className="state__hint">{t('platformImports.importFileRunDrawerBody.shownInShipmentContext')}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="state__hint" style={{ padding: '6px 14px' }}>
          {t('platformImports.importFileRunDrawerBody.noShipmentRecipientOr')}
        </div>
      )}

      <div className="section-eyebrow" style={{ marginTop: 12 }}>
        {t('platformImports.importFileRunDrawerBody.rowChecks')}
      </div>
      {diagnostics.length > 0 ? (
        <ul
          className="wf-code-block"
          data-testid="imports-file-run-diagnostics"
          style={{ margin: '4px 14px', maxHeight: 220, overflow: 'auto' }}
        >
          {diagnostics.slice(0, 20).map((diagnostic, index) => (
            <li key={index}>{diagnosticText(objectRecord(diagnostic), index, t, fmtNumber)}</li>
          ))}
        </ul>
      ) : rows.length > 0 ? (
        <div className="state__hint" style={{ padding: '6px 14px' }}>
          {t('platformImports.importFileRunDrawerBody.noRowIssuesWere')}
        </div>
      ) : (
        <div className="state__hint" style={{ padding: '6px 14px' }}>
          {t('platformImports.importFileRunDrawerBody.rowChecksAreNot')}
        </div>
      )}

      <details style={{ marginTop: 12 }}>
        <summary className="section-eyebrow" style={{ cursor: 'pointer' }}>
          {t('platformImports.list.allDetails')}
        </summary>
        <KvGrid rows={kvRows} />

      <div className="section-eyebrow" style={{ marginTop: 12 }}>
        {t('platformImports.importFileRunDrawerBody.mappingAndValidationSummary')}
      </div>
      {summary ? (
        <div data-testid="imports-file-run-summary" style={{ margin: '4px 14px' }}>
          <KvGrid rows={importSummaryRows(summary, t, fmtNumber, tCount)} />
        </div>
      ) : (
        <div className="state__hint" style={{ padding: '6px 14px' }}>
          {t('platformImports.importFileRunDrawerBody.noMappingOrValidation')}
        </div>
      )}

      <div className="section-eyebrow" style={{ marginTop: 12 }}>
        {t('platformImports.importFileRunDrawerBody.operationReport')}
      </div>
      {report ? (
        <div data-testid="imports-file-run-report" style={{ margin: '4px 14px' }}>
          <KvGrid rows={importSummaryRows(report, t, fmtNumber, tCount)} />
        </div>
      ) : (
        <div className="state__hint" style={{ padding: '6px 14px' }}>
          {t('platformImports.importFileRunDrawerBody.noMappingOperationReport')}
        </div>
      )}
      </details>
    </div>
  );
}

// ---------- Module ----------

export function ImportsModule() {
  const fieldId = useId();
  const { t, fmtNumber, fmtDateTime, tCount } = useI18n();
  const listColumns = useMemo(() => importColumns(t, fmtNumber), [t, fmtNumber]);
  const [tab, setTab] = useState<ImportTab>('all');
  const drawer = useDrawer();
  const modal = useModal();
  const { scope } = useIdentity();

  const canRead = useCapability(CAP.IMPORTS_READ);
  const canWrite = useCapability(CAP.IMPORTS_WRITE);
  const canReadMappings = useCapability(CAP.MAPPINGS_READ);
  const canWriteMappings = useCapability(CAP.MAPPINGS_WRITE);
  const tenantId = scope.tenant?.id ?? null;
  const tenantListOpts = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  const importReadQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);
  const fileRunReadQueryOptions = useMemo(
    () => ({ enabled: canRead && canReadMappings }),
    [canRead, canReadMappings],
  );

  const jobsQuery = useResourceList<ImportJobRow>('import_jobs', tenantListOpts, importReadQueryOptions);
  const fileRunsQuery = useResourceList<TabularImportRunRow>(
    'tabular_import_runs',
    tenantListOpts,
    fileRunReadQueryOptions,
  );
  // W28 — paired projection view `public.v_import_job_directory`
  // (supabase/migrations/202604302620_v_import_job_directory.sql) surfaces
  // FE-friendly per-job derivations: tenant_label, submitted_by_label,
  // row_count_value/error_count_value (NULL-safe), lifecycle flags,
  // timing aggregates, error_summary_count. Consumed additively as a
  // decoration source — the canonical SSOT seam stays
  // useResourceList<ImportJobRow>('import_jobs') so existing
  // Submit/Cancel mutations don't change shape.
  const directoryQuery = useResourceList<ImportJobDirectoryRow>(
    'import_job_directory',
    tenantListOpts,
    importReadQueryOptions,
  );

  const createMutation = useImportJobCreate();
  const cancelMutation = useImportJobCancel();

  const rows = useMemo<ImportJobRow[]>(
    () => jobsQuery.data?.rows ?? [],
    [jobsQuery.data],
  );
  const fileRuns = useMemo<TabularImportRunRow[]>(
    () => fileRunsQuery.data?.rows ?? [],
    [fileRunsQuery.data],
  );
  const directory = useMemo(
    () => directoryQuery.data?.rows ?? [],
    [directoryQuery.data],
  );
  const directoryById = useMemo(() => {
    const m = new Map<string, ImportJobDirectoryRow>();
    for (const r of directory) m.set(r.id, r);
    return m;
  }, [directory]);
  const listRows = useMemo<ImportListRow[]>(
    () =>
      [
        ...rows.map((job) =>
          jobListRow(
            job,
            directoryById.get(job.id)?.submitted_by_label ??
              (job.submitted_by_user_id ? t('platformImports.importsModule.recordedAccount') : '—'),
            t,
          ),
        ),
        ...fileRuns.map((run) => runListRow(run, t)),
      ].sort((a, b) => String(b.added_at ?? '').localeCompare(String(a.added_at ?? ''))),
    [directoryById, fileRuns, rows, t],
  );
  const tabRows = useMemo(() => listRows.filter((row) => inImportTab(row, tab)), [listRows, tab]);

  const kpis = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const finishedToday = (row: ImportListRow) =>
      Boolean(row.finished_at) && Date.parse(row.finished_at ?? '') >= today.getTime();
    const total = listRows.length;
    const queued = listRows.filter((row) => row.phase === 'waiting').length;
    const running = listRows.filter((row) => row.phase === 'running').length;
    const completedToday = listRows.filter((row) => row.phase === 'done' && finishedToday(row)).length;
    const failedToday = listRows.filter((row) => row.phase === 'failed' && finishedToday(row)).length;
    return [
      { key: 'total',     label: t('platformImports.importsModule.totalImports'),  value: total,          tone: 'neutral' as const },
      { key: 'queued',    label: t('platformImports.importsModule.queued'),         value: queued,         tone: 'info'    as const },
      { key: 'running',   label: t('platformImports.importsModule.running'),        value: running,        tone: 'warn'    as const },
      { key: 'done',      label: t('platformImports.importsModule.completedToday'),value: completedToday, tone: 'good'    as const },
      { key: 'failed',    label: t('platformImports.importsModule.failedToday'),   value: failedToday,    tone: failedToday > 0 ? 'danger' as const : 'neutral' as const },
    ];
  }, [listRows, t]);

  async function refetchImportJobViews() {
    await Promise.all([
      jobsQuery.refetch({ throwOnError: true }),
      directoryQuery.refetch({ throwOnError: true }),
    ]);
  }

  async function requireCancelledJobReadback(
    result: unknown,
    originalJob: ImportJobRow,
    reason: string,
  ): Promise<{ job: ImportJobRow; directory: ImportJobDirectoryRow }> {
    const resultId = (result as { import_job_id?: unknown })?.import_job_id;
    const importJobId = typeof resultId === 'string' && resultId.trim()
      ? resultId.trim()
      : originalJob.id;
    const [job, directory] = await Promise.all([
      consoleApi.ui_get_resource_v1<ImportJobRow>('import_jobs', importJobId),
      consoleApi.ui_get_resource_v1<ImportJobDirectoryRow>('import_job_directory', importJobId),
    ]);

    if (!job?.id) {
      throw new Error(fill(t('platformImports.importsModule.cancelledNotReadable'), { id: importJobId }));
    }
    if (!directory?.id) {
      throw new Error(t('platformImports.importsModule.cancelledNotConfirmed'));
    }
    if (job.status !== 'cancelled') {
      throw new Error(fill(t('platformImports.importsModule.cancelledStatusMismatch'), { status: String(job.status) }));
    }
    if (job.cancelled_reason !== reason) {
      throw new Error(t('platformImports.importsModule.cancelledReasonMismatch'));
    }
    if (tenantId && job.organization_id && job.organization_id !== tenantId) {
      throw new Error(t('platformImports.importsModule.cancelledOutsideScope'));
    }

    return { job, directory };
  }

  function openCancelJobModal(job: ImportJobRow, opts?: { refreshDrawerOnSuccess?: boolean }) {
    if (!isCancellable(job)) {
      pushToast(
        fill(t('platformImports.importsModule.importJobCannotBe'), { id: String(job.id), status: importCodeLabel('jobStatus', job.status, t) }),
        'warn',
      );
      return;
    }

    modal.open({
      title: fill(t('platformImports.importsModule.cancelImportJob'), { id: String(job.id) }),
      body: (
        <ImportCancelReasonForm
          jobId={job.id}
          jobStatus={importCodeLabel('jobStatus', job.status, t)}
          onClose={() => modal.close()}
          onSubmit={async (reason) => {
            const result = await cancelMutation.mutateAsync({ import_job_id: job.id, reason });
            const readback = await requireCancelledJobReadback(result, job, reason);
            await refetchImportJobViews();
            modal.close();
            if (opts?.refreshDrawerOnSuccess) openJobDrawer(readback.job, readback.directory);
            pushToast(fill(t('platformImports.importsModule.importJobCancelled'), { id: String(job.id) }), 'warn');
          }}
        />
      ),
    });
  }

  // ---- Drawer ----

  function openJobDrawer(job: ImportJobRow, directoryOverride?: ImportJobDirectoryRow | null) {
    // W28 — pull projected derivations for the drawer (submitted_by_label,
    // tenant_label, duration_seconds, queue_wait_seconds, error_summary_count).
    const dir = directoryOverride ?? directoryById.get(job.id);
    const formatSeconds = (s: number | null | undefined): string => {
      if (s == null) return '—';
      const unit = { style: 'unit', unitDisplay: 'narrow' } as const;
      if (s < 60) return fmtNumber(Math.round(s), { ...unit, unit: 'second' });
      if (s < 3600) return fmtNumber(Math.round(s / 60), { ...unit, unit: 'minute' });
      return fmtNumber(s / 3600, { ...unit, unit: 'hour', minimumFractionDigits: 1, maximumFractionDigits: 1 });
    };
    const kvRows: KvRow[] = [
      { key: 'id',                   label: t('platformImports.importsModule.jobReference'),   value: job.id ? t('platformImports.importsModule.recorded') : '—', editable: false },
      { key: 'kind',                 label: t('platformImports.importsModule.kind'),            value: importCodeLabel('kind', job.kind, t), editable: false },
      { key: 'source',               label: t('platformImports.importsModule.source'),          value: importCodeLabel('source', job.source, t), editable: false },
      { key: 'status',               label: t('platformImports.importsModule.status'),          value: importCodeLabel('jobStatus', job.status, t), editable: false },
      { key: 'row_count',            label: t('platformImports.importsModule.rows'),            value: job.row_count == null ? '—' : fmtNumber(job.row_count), editable: false },
      { key: 'error_count',          label: t('platformImports.importsModule.errors'),          value: job.error_count == null ? '—' : fmtNumber(job.error_count), editable: false },
      { key: 'submitted_at',         label: t('platformImports.importsModule.submitted'),       value: job.submitted_at ? fmtDateTime(job.submitted_at) : '—', editable: false },
      { key: 'started_at',           label: t('platformImports.importsModule.started'),         value: job.started_at ? fmtDateTime(job.started_at) : '—', editable: false },
      { key: 'completed_at',         label: t('platformImports.importsModule.completed'),       value: job.completed_at ? fmtDateTime(job.completed_at) : '—', editable: false },
      // W28 directory projections (non-editable; surfaced to operator drawer).
      { key: 'submitted_by_label',   label: t('platformImports.importsModule.submittedBy'),    value: dir?.submitted_by_label ?? (job.submitted_by_user_id ? t('platformImports.importsModule.recordedAccount') : '—'), editable: false },
      { key: 'tenant_label',         label: t('platformImports.importsModule.tenant'),          value: dir?.tenant_label ?? (job.organization_id ? t('platformImports.importsModule.activeTenant') : '—'), editable: false },
      { key: 'duration_seconds',     label: t('platformImports.importsModule.duration'),        value: formatSeconds(dir?.duration_seconds), editable: false },
      { key: 'queue_wait_seconds',   label: t('platformImports.importsModule.queueWait'),      value: formatSeconds(dir?.queue_wait_seconds), editable: false },
      { key: 'error_summary_count',  label: t('platformImports.importsModule.errorEntries'),   value: fmtNumber(dir?.error_summary_count ?? 0), editable: false },
      { key: 'submitted_by_user_id', label: t('platformImports.importsModule.submittedAccount'), value: job.submitted_by_user_id ? t('platformImports.importsModule.recorded') : '—', mono: false, editable: false },
      { key: 'correlation_id',       label: t('platformImports.importsModule.confirmation'),  value: job.correlation_id ? t('platformImports.importsModule.recorded') : '—', mono: false, editable: false },
      { key: 'cancelled_reason',     label: t('platformImports.importsModule.cancelledReason'),value: job.cancelled_reason ?? '—', editable: false },
    ];

    const errSummary = job.error_summary && Object.keys(job.error_summary).length > 0
      ? job.error_summary
      : null;

    drawer.open({
      title: t('platformImports.importsModule.importRunDetails'),
      size: 'lg',
      body: (
        <div data-testid="imports-job-drawer">
          <ImportErrors
            errors={jobErrorRows(errSummary)}
            total={job.error_count ?? 0}
            fileName={`${job.kind}-errors.csv`}
          />
          <div className="section-eyebrow">{t('platformImports.importsModule.importJobDetail')}</div>
          <KvGrid rows={kvRows} />
          <div className="section-eyebrow" style={{ marginTop: 12 }}>
            {t('platformImports.importsModule.errorSummary')}
          </div>
          {errSummary ? (
            <div data-testid="imports-job-error-summary" style={{ margin: '4px 14px' }}>
              <KvGrid rows={importSummaryRows(errSummary, t, fmtNumber, tCount)} />
            </div>
          ) : (
            <div className="state__hint" style={{ padding: '6px 14px' }}>
              {t('platformImports.importsModule.noErrorsReported')}
            </div>
          )}
        </div>
      ),
      footer: isCancellable(job) ? (
        <div style={{ display: 'flex', gap: 8 }}>
          <Button
            label={t('platformImports.importsModule.cancelJob')}
            iconName="close"
            kind="danger"
            capability={CAP.IMPORTS_WRITE}
            onClick={() => openCancelJobModal(job, { refreshDrawerOnSuccess: true })}
          />
        </div>
      ) : null,
    });
  }

  // ---- New Job modal ----

  async function requireSubmittedJobReadback(
    result: unknown,
    submittedKind: string,
    submittedSource: string,
  ): Promise<{ job: ImportJobRow; directory: ImportJobDirectoryRow }> {
    const importJobId = (result as { import_job_id?: unknown })?.import_job_id;
    if (typeof importJobId !== 'string' || !importJobId.trim()) {
      throw new Error(t('platformImports.importsModule.submittedNotConfirmed'));
    }

    const [job, directory] = await Promise.all([
      consoleApi.ui_get_resource_v1<ImportJobRow>('import_jobs', importJobId),
      consoleApi.ui_get_resource_v1<ImportJobDirectoryRow>('import_job_directory', importJobId),
    ]);

    if (!job?.id) {
      throw new Error(fill(t('platformImports.importsModule.submittedNotReadable'), { id: importJobId }));
    }
    if (!directory?.id) {
      throw new Error(t('platformImports.importsModule.submittedDetailsUnavailable'));
    }
    if (job.kind !== submittedKind || job.source !== submittedSource) {
      throw new Error(t('platformImports.importsModule.submittedDetailsMismatch'));
    }
    if (tenantId && job.organization_id && job.organization_id !== tenantId) {
      throw new Error(t('platformImports.importsModule.submittedOutsideScope'));
    }

    return { job, directory };
  }

  function openSubmitModal() {
    let kind: string = 'shipments';
    const directSources = directSubmitSourceOptions(t);
    let source: string = directSources[0]?.value ?? '';
    let rowCountRaw: string = '';

    modal.open({
      title: t('platformImports.importsModule.submitNewImport'),
      body: (
        <div data-testid="imports-submit-modal">
          <p className="state__hint">
            {t('platformImports.importsModule.submitsANonFile')}
          </p>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '120px 1fr',
              gap: 10,
              alignItems: 'center',
              padding: '0 4px',
              marginTop: 8,
            }}
          >
            <label htmlFor={`${fieldId}-kind`} className="mono">{t('platformImports.importsModule.kind')}</label>
            <select
              id={`${fieldId}-kind`}
              className="dt-inline-input"
              defaultValue={kind}
              onChange={(e) => {
                kind = e.target.value;
              }}
            >
              {kindOptions(t).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <label htmlFor={`${fieldId}-source`} className="mono">{t('platformImports.importsModule.source')}</label>
            <select
              id={`${fieldId}-source`}
              className="dt-inline-input"
              defaultValue={source}
              onChange={(e) => {
                source = e.target.value;
              }}
            >
              {directSources.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <label htmlFor={`${fieldId}-row-count`} className="mono">{t('platformImports.importsModule.rowCount')}</label>
            <input
              id={`${fieldId}-row-count`}
              className="dt-inline-input"
              type="number"
              min={0}
              placeholder={t('platformImports.importsModule.optional')}
              onChange={(e) => {
                rowCountRaw = e.target.value;
              }}
            />
          </div>
        </div>
      ),
      footer: (
        <div style={{ display: 'flex', gap: 8 }}>
          <Button label={t('platformImports.importsModule.cancel')} kind="ghost" onClick={() => modal.close()} />
          <Button
            label={t('platformImports.importsModule.submit')}
            iconName="upload"
            kind="primary"
            capability={CAP.IMPORTS_WRITE}
            disabled={directSources.length === 0}
            onClick={async () => {
              if (!source || sourceRequiresPreparedFile(source)) {
                pushToast(t('platformImports.importsModule.fileImportsMustBe'), 'warn');
                return;
              }
              const args: Record<string, unknown> = {
                kind,
                source,
                ...(tenantId ? { organization_id: tenantId } : {}),
              };
              const parsed = Number.parseInt(rowCountRaw, 10);
              if (!Number.isNaN(parsed) && parsed >= 0) args.row_count = parsed;
              try {
                const result = await createMutation.mutateAsync(args);
                const { job, directory } = await requireSubmittedJobReadback(result, kind, source);
                await refetchImportJobViews();
                modal.close();
                openJobDrawer(job, directory);
                pushToast(fill(t('platformImports.importsModule.importJobSubmitted'), { kind: importCodeLabel('kind', kind, t), source: importCodeLabel('source', source, t), id: String(job.id) }), 'good');
              } catch (err) {
                const message = err instanceof Error ? err.message : t('platformImports.importsModule.unknownSubmitError');
                pushToast(fill(t('platformImports.importsModule.importJobSubmitFailed'), { message: String(message) }), 'danger');
              }
            }}
          />
        </div>
      ),
    });
  }

  function openFileRunDrawer(run: TabularImportRunRow) {
    async function openImportWorkflowRun(
      workflowRunId: string,
      context: { importRunId: string; recordId: string; rowNumber: string },
    ) {
      let latestRun: WorkflowRunContextRecord | null = null;
      let latestEvents: WorkflowRunDomainEvent[] = [];
      try {
        const runReadback = await consoleApi.ui_list_resource_complete<WorkflowRunContextRecord>('workflow_run_directory', {
          filter: { id: workflowRunId },
          page_size: 1,
        });
        latestRun = runReadback.rows?.[0] ?? null;
      } catch (err) {
        pushToast((err as Error)?.message ?? t('platformImports.importsModule.workflowRunDetailsUnavailable'), 'danger');
      }
      if (!latestRun?.id) {
        pushToast(t('platformImports.importsModule.workflowRunDetailsAre'), 'danger');
        return;
      }
      try {
        const eventReadback = await consoleApi.ui_list_resource_complete<WorkflowRunDomainEvent>('domain_events', {
          filter: { workflow_run_id: workflowRunId },
          page_size: 25,
        });
        latestEvents = eventReadback.rows ?? [];
      } catch (err) {
        pushToast((err as Error)?.message ?? t('platformImports.importsModule.workflowEventDetailsUnavailable'), 'warn');
      }
      openWorkflowRunContextDrawer(drawer, {
        workflowRunId,
        run: latestRun,
        events: latestEvents,
        contextRows: [
          { label: t('platformImports.importsModule.importRun'), value: context.importRunId ? t('platformImports.importsModule.recorded') : '-' },
          { label: t('platformImports.importsModule.shipment'), value: context.recordId ? t('platformImports.importsModule.recorded') : '-' },
          { label: t('platformImports.importsModule.importRow'), value: displayNumber(context.rowNumber, fmtNumber) },
        ],
        deepLink: `/workflows/runs?focus=${encodeURIComponent(workflowRunId)}`,
        onOpenWorkflowModule: () => {
          window.history.pushState(null, '', `/workflows/runs?focus=${encodeURIComponent(workflowRunId)}`);
          window.dispatchEvent(new PopStateEvent('popstate'));
        },
      });
    }

    drawer.open({
      title: fill(t('platformImports.importsModule.fileImport'), { id: run.source_file_name ?? run.id }),
      size: 'lg',
      body: (
        <ImportFileRunDrawerBody
          initialRun={run}
          onOpenShipment={(shipmentId) => openShipmentContextDrawer(drawer, shipmentId)}
          onOpenWorkflowRun={(workflowRunId, context) => {
            void openImportWorkflowRun(workflowRunId, context);
          }}
          onRunRefresh={async () => {
            await Promise.all([
              fileRunsQuery.refetch(),
              jobsQuery.refetch(),
              directoryQuery.refetch(),
            ]);
          }}
        />
      ),
    });
  }

  function openFileUploadModal() {
    modal.open({
      title: t('platformImports.importsModule.uploadImportFile'),
      body: (
        <DeferredView load={loadImportsUpload}>
          {({ ImportSubmitPanel }) => (
            <ImportSubmitPanel
              onClose={modal.close}
              organizationId={tenantId}
              onRunStarted={(run) => {
                modal.close();
                openFileRunDrawer(run);
              }}
            />
          )}
        </DeferredView>
      ),
    });
  }

  // ---- Per-row actions ----
  const jobById = (id: string) => rows.find((job) => job.id === id);
  const rowActions: DataTableAction<ImportListRow>[] = [
    {
      label: t('platformImports.importsModule.cancelJob'),
      icon: 'close',
      kind: 'danger',
      capability: CAP.IMPORTS_WRITE,
      // A file run is cancelled in its side panel, under its own permission.
      hidden: (row) => row.from !== 'job',
      disabled: (row) => {
        const job = jobById(row.id);
        return !job || !isCancellable(job);
      },
      disabledReason: () => t('platformImports.list.cannotCancel'),
      onClick: (row) => {
        const job = jobById(row.id);
        if (job) openCancelJobModal(job);
      },
    },
  ];

  function openListRow(row: ImportListRow) {
    if (row.from === 'job') {
      const job = jobById(row.id);
      if (job) openJobDrawer(job);
      return;
    }
    const run = fileRuns.find((entry) => entry.id === row.id);
    if (run) openFileRunDrawer(run);
  }

  // ---- Page render ----

  if (!canRead) {
    return (
      <div className="page" data-testid="imports-page">
        <PageHeader
          eyebrow={t('platformImports.importsModule.platform')}
          titleAccent={t('platformImports.importsModule.titleAccent')}
          titlePlain={t('platformImports.importsModule.titlePlain')}
          pills={[
            <span key="cap" className="chip chip--xs mono">
              {t('platformImports.importsModule.importsReadImportsWrite')}
            </span>,
          ] as ReactNode[]}
        />
        <StateView
          kind="denied"
          capability={CAP.IMPORTS_READ}
          hint={t('platformImports.importsModule.importJobsManagementRequires')}
        />
      </div>
    );
  }

  const jobsError = jobsQuery.error;

  return (
    <div className="page" data-testid="imports-page">
      <PageHeader
        moduleKey="imports"
        eyebrow={t('platformImports.importsModule.platform')}
        titleAccent={t('platformImports.importsModule.titleAccent')}
        titlePlain={t('platformImports.importsModule.titlePlain')}
        pills={[
          <ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />,
        ] as ReactNode[]}
        actions={[
          <Button
            key="new"
            label={t('platformImports.importsModule.newImport')}
            iconName="plus"
            kind="ghost"
            capability={CAP.IMPORTS_WRITE}
            disabled={!canWrite}
            onClick={openSubmitModal}
          />,
          <Button
            key="upload-file"
            label={t('platformImports.importsModule.uploadFile')}
            iconName="upload"
            kind="primary"
            capabilities={[CAP.MAPPINGS_READ, CAP.MAPPINGS_WRITE]}
            disabled={!canReadMappings || !canWriteMappings}
            onClick={openFileUploadModal}
          />,
        ] as ReactNode[]}
      />

      <div className="kpi-strip" data-testid="imports-kpi-strip">
        {kpis.map((k) => (
          <KPICard key={k.key} label={k.label} value={fmtNumber(k.value)} tone={k.tone} />
        ))}
      </div>

      <ToolTabs
        name="imports"
        ariaLabel={t('platformImports.importsModule.titleAccent')}
        active={tab}
        onChange={setTab}
        tabs={(['all', 'running', 'errors', 'finished'] as const).map((id) => ({
          id,
          label: t(`platformImports.list.tab_${id}`),
          count: listRows.filter((row) => inImportTab(row, id)).length,
        }))}
      />

      <ToolTabPanel name="imports" active={tab}>
        {canReadMappings ? null : (
          <p role="note" className="state__hint" style={{ padding: '8px 14px', margin: 0 }}>
            {t('platformImports.importsModule.fileImportRunHistory')}
          </p>
        )}
        {jobsError ? (
          <StateView
            kind={isPermissionDeniedError(jobsError) ? 'denied' : 'error'}
            title={t('platformImports.importsModule.importJobsUnavailable')}
            capability={isPermissionDeniedError(jobsError) ? CAP.IMPORTS_READ : undefined}
            hint={(jobsError as Error).message}
            onRetry={() => void jobsQuery.refetch()}
          />
        ) : null}
        {canReadMappings && fileRunsQuery.error ? (
          <StateView
            kind={isPermissionDeniedError(fileRunsQuery.error) ? 'denied' : 'error'}
            title={t('platformImports.importsModule.fileImportRunsUnavailable')}
            capability={isPermissionDeniedError(fileRunsQuery.error) ? CAP.MAPPINGS_READ : undefined}
            hint={(fileRunsQuery.error as Error).message}
            onRetry={() => void fileRunsQuery.refetch()}
          />
        ) : null}
        {jobsQuery.isLoading || (canReadMappings && fileRunsQuery.isLoading) ? (
          <StateView kind="loading" />
        ) : listRows.length > 0 ? (
          <div
            data-testid="imports-table-wrap"
            style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}
          >
            <DataTable<ImportListRow>
              columns={listColumns}
              rows={tabRows}
              viewKey="platform.imports.v1"
              entityKind="import_jobs"
              onRowClick={openListRow}
              rowActions={rowActions}
              getRowClass={(row) => (inImportTab(row, 'errors') ? 'is-risk' : undefined)}
              emptyText={t('platformImports.list.emptyTab')}
            />
          </div>
        ) : jobsError || fileRunsQuery.error ? null : (
          <StateView kind="empty" hint={t('platformImports.list.empty')} />
        )}
      </ToolTabPanel>

      {drawer.node}
      {modal.node}
    </div>
  );
}
