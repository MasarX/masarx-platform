// labels.tsx — label_template_specs + label_jobs target-neutral print queue +
// reprint composer (reason capture → useReprintLabel). Adds a status filter on
// the print queue and presents reprint targets as a chip list.

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { LabelCanvas } from '@masarx/ui/label-designer/canvas';
import type { PageConfig, TemplateBlock } from '@masarx/ui/label-designer/canvas-types';
import { draftStatusName } from '@masarx/ui/label-designer/utils';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { UpgradeNotice } from '@/components/UpgradeNotice';
import { DeferredView } from '@/components/DeferredView';
import { pollWhileVisible } from '@/hooks/pollWhileVisible';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import {
  useArchiveLabelDesignDraft,
  useLabelDesignDrafts,
  useLabelRendererReadiness,
  useRecordLabelPrinterCertification,
  useResource,
  useResourceList,
  useRequestTargetLabel,
  useReprintLabel,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { readLegacyResourceFocus } from '@/lib/legacy-routes';
import { useUrlSource } from '@/lib/url-params';
import { pushToast } from '@/components/toastStore';
import { getLookups, lookupRow, resolve_resource_download_url_v1 } from '@/lib/api';
import type { LabelDesignDraft, LabelDesignScopeType } from '@/lib/api';
import { labelReprintReasonOptions } from '@/lib/label-reprint';
import { englishT, fill, NUMERIC_DATE_TIME, useI18n, type FmtList, type Translate } from '@/lib/i18n';
import {
  type LabelSpec,
  type LabelTypeOption,
  nonEmptyString,
  objectRecord,
  operatorTokenLabel,
  labelTargetTypeName,
  labelTokenName,
  specDisplayName,
  pageFromSpec,
  blocksFromSpec,
  formatJson,
  type LabelDesignTemplateSummary,
  labelDesignTemplateSummary,
  describeDraftError,
} from './label-design-template';
import { ToolTabPanel, ToolTabs } from './tool-tabs';

const loadLabelDesignComposer = () => import('./label-design-composer');

const LABEL_DATE_TIME: Intl.DateTimeFormatOptions = { ...NUMERIC_DATE_TIME, calendar: 'gregory', hour12: true };

type FormatNumber = (value: number) => string;

const LABEL_JOB_LIVE_REFRESH_MS = 2000;
const ACTIVE_LABEL_JOB_STATUSES = new Set(['pending', 'queued', 'in_progress', 'rendering']);

// SCHEMA-DRIFT NOTE (Wave 6 / W6-6, updated W13-3 + W14-7 — see
// __audit__/SCHEMA-DRIFT/PLATFORM.md §8-§9):
// LabelSpec is on canonical `label_template_specs` and LabelJob on
// canonical `label_jobs`. Many FE fields are JSONB extracts from
// `renderer_config` or polymorphic target rebases. W13-3 adds canonical
// column aliases (template_key, shipment_id, shipment_box_id,
// renderer_metadata, template_id, scheduled_at) as additive optional fields
// alongside the legacy FE names.
//
// W14-7 close-out — dropped FE-fictional fields:
//   • LabelSpec.active_version_id → canonical uses `version INT` directly;
//     the FE seed nests this projection under `renderer_config.active_version_id`
//     (paired projection view would surface highest-version per template_key).
//     `activeVersionIdOf(spec)` reads the canonical jsonb projection.
//   • LabelJob.target_type → canonical uses explicit `shipment_id` /
//     `shipment_box_id` (and `renderer_metadata` for non-shipment targets).
//     `targetTypeOf(job)` derives the polymorphic descriptor from the
//     canonical fields (`shipment_box_id ? 'shipment' (boxed)` etc.) so the
//     DataTable column UX is preserved without a fictional column.
// W28 — `LabelTemplateDirectoryRow` mirrors the SQL view
// `public.v_label_template_directory` (supabase/migrations/202604302610_v_label_template_directory.sql).
// Read-only projection; pairs with `LabelSpec` (canonical SSOT row interface)
// for derivation-heavy operator decorations (renderer_config jsonb-path
// projections + tenant_label / created_by_label + render_count + completed_count
// + failed_count + last_used_at + version_count + is_active_version).
interface LabelTemplateDirectoryRow extends Record<string, unknown> {
  id: string;
  template_key: string;
  version: number;
  // W28 derived projections
  dimensions: string | null;
  dpi: number | null;
  barcode_format: string | null;
  active_version_id: string | null;
  tenant_label: string | null;
  created_by_label: string | null;
  render_count: number;
  render_count_24h: number;
  last_used_at: string | null;
  completed_count: number;
  failed_count: number;
  version_count: number;
  is_active_version: boolean;
  asset_count: number;
}

interface LookupValueRegistryRow extends Record<string, unknown> {
  category?: string;
  value?: string;
  label?: string;
  rank?: number;
  sort_order?: number;
  is_default?: boolean;
  status?: string;
  metadata?: Record<string, unknown> | null;
}

interface LabelDesignClientScopeRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
  slug?: string | null;
  organization_id?: string | null;
  status?: string | null;
}

interface LabelDesignSenderScopeRow extends Record<string, unknown> {
  id?: string | null;
  sender_id?: string | null;
  name?: string | null;
  sender_name?: string | null;
  slug?: string | null;
  client_id?: string | null;
  client_label?: string | null;
  organization_id_resolved?: string | null;
  status?: string | null;
  sender_status?: string | null;
}

interface LabelDesignScopeOption {
  id: string;
  label: string;
  sub?: string;
}

interface LabelJob extends Record<string, unknown> {
  id: string;                          // SSOT: label_jobs.id
  label_id?: string | null;            // SSOT: label_jobs.label_id (shipment label identity after render)
  target_type?: string | null;          // SSOT: target-neutral projection when surfaced by canonical views
  target_id?: string;                  // Legacy alias for label_jobs.shipment_id (or polymorphic non-shipment id)
  shipment_id?: string;                // SSOT: label_jobs.shipment_id (canonical)
  target_box_id?: string;              // Legacy alias for label_jobs.shipment_box_id
  shipment_box_id?: string;            // SSOT: label_jobs.shipment_box_id (canonical)
  target_metadata?: string | Record<string, unknown>;  // Legacy alias for label_jobs.renderer_metadata
  renderer_metadata?: Record<string, unknown>;  // SSOT: label_jobs.renderer_metadata (canonical)
  spec_id?: string;                    // Legacy alias for label_jobs.template_id
  template_id?: string;                // SSOT: label_jobs.template_id (canonical)
  status?: string;                     // SSOT: label_jobs.status
  error_reason?: string | null;         // SSOT: label_jobs.error_reason
  attempts?: number | null;             // SSOT: label_jobs.attempts
  max_attempts?: number | null;         // SSOT: label_jobs.max_attempts
  retry_state?: unknown[] | null;       // SSOT: label_jobs.retry_state
  queued_at?: string;                  // Legacy alias for label_jobs.scheduled_at
  scheduled_at?: string;               // SSOT: label_jobs.scheduled_at (canonical)
  completed_at?: string;               // SSOT: label_jobs.completed_at
  updated_at?: string;                 // SSOT: label_jobs.updated_at
  file_url?: string | null;             // Legacy alias for label_jobs.output_file_url
  output_file_url?: string | null;      // SSOT: label_jobs.output_file_url
  source_label_version_id?: string | null; // SSOT: label_jobs.source_label_version_id for reprint lineage
}

interface ShipmentLabelRow extends Record<string, unknown> {
  id: string;
  shipment_id?: string | null;
  shipment_box_id?: string | null;
  target_box_id?: string | null;
  box_id?: string | null;
  active_version_id?: string | null;
  active_version_number?: number | null;
}

interface RouteRunDirectoryRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  run_display_id?: string | null;
  branch_label?: string | null;
  status?: string | null;
  stop_count?: number | null;
  planned_date?: string | null;
}

interface WarehouseTransferSummaryRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  transfer_code?: string | null;
  from_branch_id?: string | null;
  to_branch_id?: string | null;
  status?: string | null;
  item_count?: number | null;
}

interface HandlingUnitRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  code?: string | null;
  unit_type?: string | null;
  status?: string | null;
  branch_id?: string | null;
}

type TargetLabelTargetType = 'route_run' | 'warehouse_transfer' | 'handling_unit';

interface TargetLabelOption {
  type: TargetLabelTargetType;
  id: string;
  label: string;
  sub?: string;
}

interface LabelArtifactRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  target_type?: string | null;
  target_id?: string | null;
  target_box_id?: string | null;
  label_type?: string | null;
  file_url?: string | null;
  source_label_job_id?: string | null;
  generated_at?: string | null;
  print_count?: number | null;
}

interface LabelDownloadHandoff {
  resource: 'label_jobs' | 'label_artifacts';
  id: string;
  status: 'pending' | 'ready' | 'failed';
  label: string;
  expiresAt?: string | null;
  opened?: boolean;
  message?: string;
}

interface ReprintTarget {
  labelId: string;
  sourceJobId: string;
  targetLabel: string;
}

/** W14-7 — Resolve `active_version_id` for a label spec via canonical
 *  `renderer_config` jsonb (PLATFORM.md §8). Top-level FE alias dropped;
 *  canonical schema stores `version INT` directly and the seed nests the
 *  active-version pointer under `renderer_config.active_version_id` until a
 *  paired `v_label_template_spec_summary` projection view ships. */
function activeVersionIdOf(spec: LabelSpec): string | undefined {
  const topLevel = nonEmptyString(spec.active_version_id);
  if (topLevel) return topLevel;
  const v = spec.renderer_config?.['active_version_id'];
  return typeof v === 'string' ? v : undefined;
}

/** W14-7 — Derive `target_type` for a label job from canonical fields
 *  (PLATFORM.md §9). Canonical `public.label_jobs` uses explicit
 *  `shipment_id` / `shipment_box_id` columns plus `renderer_metadata`
 *  (which carries `manifest_kind` for non-shipment jobs). The FE used to
 *  carry a polymorphic `target_type` literal — we now derive it.
 *
 *  W-Cycle-E (P2 #11) — non-shipment manifest_kind → target_type mapping
 *  resolves through the canonical `manifest_kind` lookup metadata
 *  (`metadata.target_type`). Replaces the inline `kind === 'partner_handover'
 *  ? 'route_run' : ...` ternary so adding a new manifest kind is a lookup
 *  mutation, not a source change. Falls back to the raw `kind` string when
 *  the canonical row is missing so the gap surfaces visibly. */
function targetTypeOf(job: LabelJob): string {
  const explicitType = nonEmptyString(job.target_type);
  if (explicitType) return explicitType;
  if (job.shipment_box_id || job.target_box_id) return 'shipment';
  const meta = labelJobMetadata(job);
  const kind = meta?.['manifest_kind'];
  if (typeof kind === 'string') {
    const targetType = (lookupRow('manifest_kind', kind)?.metadata as
      | { target_type?: string }
      | undefined)?.target_type;
    return targetType ?? kind;
  }
  if (job.shipment_id || job.target_id) return 'shipment';
  return 'unknown';
}

function labelDesignClientLabel(row: LabelDesignClientScopeRow): string {
  return nonEmptyString(row.name) ?? nonEmptyString(row.slug) ?? row.id;
}

function labelDesignSenderId(row: LabelDesignSenderScopeRow): string | null {
  return nonEmptyString(row.sender_id) ?? nonEmptyString(row.id);
}

function labelDesignSenderLabel(row: LabelDesignSenderScopeRow, senderId: string): string {
  return nonEmptyString(row.sender_name) ?? nonEmptyString(row.name) ?? nonEmptyString(row.slug) ?? senderId;
}

function labelDesignScopeDisplay(t: Translate, scopeType: LabelDesignScopeType, scopeId: string | null, label?: string | null): string {
  const value = nonEmptyString(label) ?? nonEmptyString(scopeId) ?? t('platformLabels.labelsModule.scopeRequired');
  return fill(t(`platformLabels.labelDesign.scopeDisplay.${scopeType}`), { value });
}

// Picker rows always come from a loaded list, so each builder gets a row.
function routeRunTargetLabel(row: RouteRunDirectoryRow, t: Translate): string {
  const displayId = nonEmptyString(row.run_display_id) ?? row.id;
  const branch = nonEmptyString(row.branch_label);
  const status = nonEmptyString(row.status);
  return [displayId, branch, status && labelTokenName(t, 'statuses', status)].filter(Boolean).join(' - ');
}

function warehouseTransferTargetLabel(row: WarehouseTransferSummaryRow, t: Translate, tCount: (path: string, count: number) => string): string {
  const code = nonEmptyString(row.transfer_code) ?? row.id;
  const status = nonEmptyString(row.status);
  const itemCount = typeof row.item_count === 'number' ? tCount('platformLabels.labelDesign.itemCount', row.item_count) : null;
  return [code, status && labelTokenName(t, 'statuses', status), itemCount].filter(Boolean).join(' - ');
}

function handlingUnitTargetLabel(row: HandlingUnitRow, t: Translate): string {
  const code = nonEmptyString(row.code) ?? row.id;
  const unitType = nonEmptyString(row.unit_type);
  const status = nonEmptyString(row.status);
  return [code, unitType && labelTokenName(t, 'types', unitType), status && labelTokenName(t, 'statuses', status)].filter(Boolean).join(' - ');
}

function defaultLabelTypeForTarget(value: TargetLabelTargetType): string {
  if (value === 'warehouse_transfer') return 'transfer';
  if (value === 'handling_unit') return 'container';
  return 'route';
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => nonEmptyString(item)).filter((item): item is string => Boolean(item))
    : [];
}

function readinessStatus(value: unknown): string {
  return nonEmptyString(objectRecord(value).status) ?? 'missing';
}

function readinessValue(value: unknown): Record<string, unknown> {
  return objectRecord(objectRecord(value).value);
}


function labelPrintProfileSummary(value: unknown): string {
  const profile = readinessValue(value);
  const media = objectRecord(profile.media);
  const mediaKind = nonEmptyString(media.kind);
  const width = nonEmptyString(media.width_inch);
  const height = nonEmptyString(media.height_inch);
  return [
    nonEmptyString(profile.profile_key) ? `Profile ${operatorTokenLabel(nonEmptyString(profile.profile_key))}` : null,
    nonEmptyString(profile.dpi) ? `DPI ${nonEmptyString(profile.dpi)}` : null,
    mediaKind ? `Media ${operatorTokenLabel(mediaKind)}` : null,
    width && height ? `Size ${width}x${height} in` : null,
  ].filter(Boolean).join(' - ') || 'Print profile missing';
}

function labelRenderPolicySummary(value: unknown): string {
  const policy = readinessValue(value);
  const arabic = objectRecord(policy.arabic);
  const barcode = objectRecord(policy.barcode);
  return [
    nonEmptyString(policy.header_brand_mode) ? `Brand ${operatorTokenLabel(nonEmptyString(policy.header_brand_mode))}` : null,
    arabic.enabled !== undefined ? `Arabic ${arabic.enabled ? 'Enabled' : 'Disabled'}` : null,
    nonEmptyString(barcode.gate_mode) ? `Barcode ${operatorTokenLabel(nonEmptyString(barcode.gate_mode))}` : null,
  ].filter(Boolean).join(' - ') || 'Render policy missing';
}

function friendlyMissingList(value: unknown, t: Translate, fmtList: FmtList): string {
  const missing = arrayOfStrings(objectRecord(value).missing);
  return missing.length
    ? fill(t('platformLabels.labelRendererReadinessCard.missingItems'), { list: fmtList(missing.map(operatorTokenLabel)) })
    : t('platformLabels.labelRendererReadinessCard.nothingMissing');
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return objectRecord(parsed);
  } catch {
    return {};
  }
}

function labelJobMetadata(job: LabelJob): Record<string, unknown> {
  return {
    ...objectRecord(job.renderer_metadata),
    ...parseMetadata(job.target_metadata),
  };
}

function labelJobShipmentId(job: LabelJob): string | null {
  return nonEmptyString(job.shipment_id) ?? (targetTypeOf(job) === 'shipment' ? nonEmptyString(job.target_id) : null);
}

function labelJobBoxId(job: LabelJob): string | null {
  return nonEmptyString(job.shipment_box_id) ?? nonEmptyString(job.target_box_id);
}

function isCompletedLabelJob(job: LabelJob): boolean {
  const status = String(job.status ?? '').trim().toLowerCase();
  return status === 'completed' || status === 'succeeded' || status === 'success';
}

function labelJobOutputFileUrl(job: LabelJob): string | null {
  return nonEmptyString(job.output_file_url) ?? nonEmptyString(job.file_url);
}

function hasOpenablePrintArtifact(job: LabelJob): boolean {
  return isCompletedLabelJob(job) && Boolean(labelJobOutputFileUrl(job));
}

function labelJobCompletedAtMs(job: LabelJob): number {
  const ts = Date.parse(String(job.completed_at ?? job.scheduled_at ?? job.queued_at ?? ''));
  return Number.isFinite(ts) ? ts : 0;
}

function labelJobUpdatedAtMs(job: LabelJob): number {
  const ts = Date.parse(String(job.updated_at ?? job.completed_at ?? job.scheduled_at ?? job.queued_at ?? ''));
  return Number.isFinite(ts) ? ts : 0;
}

function labelJobNeedsLiveRefresh(job: LabelJob | null | undefined): boolean {
  const status = String(job?.status ?? '').trim().toLowerCase();
  return ACTIVE_LABEL_JOB_STATUSES.has(status);
}

function labelJobFailureReason(job: LabelJob): string | null {
  const direct = nonEmptyString(job.error_reason);
  const meta = labelJobMetadata(job);
  const error = objectRecord(meta.error);
  const message = nonEmptyString(error.message) ?? nonEmptyString(meta.error_message);
  const reason = direct
    ?? nonEmptyString(error.reason)
    ?? nonEmptyString(meta.failure_reason)
    ?? nonEmptyString(meta.reason)
    ?? nonEmptyString(meta.error_code);
  if (message) {
    return message
      .replace(/\blabel job\b/gi, 'print request')
      .replace(/\bartifact\b/gi, 'label');
  }
  return reason ? operatorTokenLabel(reason) : null;
}

function labelJobHasFailureReadback(job: LabelJob): boolean {
  const status = String(job.status ?? '').trim().toLowerCase();
  return status === 'failed' || Boolean(labelJobFailureReason(job));
}

function labelJobAttemptsLabel(job: LabelJob, fmtNumber: FormatNumber): string | null {
  const attempts = Number(job.attempts);
  const maxAttempts = Number(job.max_attempts);
  if (!Number.isFinite(attempts) && !Number.isFinite(maxAttempts)) return null;
  if (Number.isFinite(attempts) && Number.isFinite(maxAttempts)) return `${fmtNumber(attempts)}/${fmtNumber(maxAttempts)}`;
  if (Number.isFinite(attempts)) return fmtNumber(attempts);
  return `max ${fmtNumber(maxAttempts)}`;
}

function labelJobTargetId(job: LabelJob): string | null {
  if (targetTypeOf(job) === 'shipment') {
    return labelJobShipmentId(job) ?? nonEmptyString(job.target_id);
  }
  const meta = labelJobMetadata(job);
  const keys = [
    'target_id',
    'route_run_id',
    'route_id',
    'transfer_id',
    'warehouse_transfer_id',
    'container_id',
    'handling_unit_id',
    'basket_id',
    'driver_id',
    'vehicle_id',
    'shipment_id',
  ];
  for (const key of keys) {
    const value = nonEmptyString(meta[key]);
    if (value) return value;
  }
  return nonEmptyString(job.target_id);
}

function labelJobTargetSummary(job: LabelJob, t: Translate): string {
  const targetLabel = labelTargetTypeName(t, targetTypeOf(job));
  const targetId = labelJobTargetId(job);
  return targetId ? `${targetLabel} ${targetId}` : fill(t('platformLabels.labelDesign.targetPending'), { value: targetLabel });
}

function labelJobLineageSummary(job: LabelJob, t: Translate): string {
  const meta = labelJobMetadata(job);
  const sourceVersionId = nonEmptyString(job.source_label_version_id);
  if (sourceVersionId) return `Source version ${sourceVersionId}`;
  const fields = [
    ['source_label_artifact_id', 'Previous saved label'],
    ['source_label_job_id', 'Source print request'],
    ['reprint_reason', 'Reprint reason'],
    ['manifest_kind', 'Manifest'],
    ['box_index', 'Box'],
    ['workflow_run_id', 'Workflow run'],
    ['label_artifact_id', 'Saved label'],
    ['artifact_id', 'Saved label'],
    ['bundle_id', 'Bundle'],
    ['template_version_id', 'Template version'],
    ['target_type', 'Target'],
  ];
  const parts = fields
    .map(([key, label]) => {
      const value = nonEmptyString(meta[key]);
      const displayValue = key === 'target_type'
        ? labelTargetTypeName(t, value)
        : key === 'manifest_kind' || key === 'reprint_reason'
          ? operatorTokenLabel(value)
          : value;
      return value ? `${label} ${displayValue}` : null;
    })
    .filter((part): part is string => Boolean(part));
  if (parts.length) return parts.join(' - ');
  const labelId = nonEmptyString(job.label_id);
  if (labelId) return `Label ${labelId}`;
  return 'No lineage details';
}

export function resolveLabelReprintTarget(
  job: LabelJob,
  labels: ShipmentLabelRow[],
): ReprintTarget | null {
  const directLabelId = nonEmptyString(job.label_id);
  if (directLabelId) {
    const direct = labels.find((label) => label.id === directLabelId);
    if (!direct || !nonEmptyString(direct.active_version_id)) return null;
    return {
      labelId: directLabelId,
      sourceJobId: job.id,
      targetLabel: directLabelId,
    };
  }

  const shipmentId = labelJobShipmentId(job);
  if (!shipmentId) return null;
  const boxId = labelJobBoxId(job);
  const candidates = labels.filter((label) => {
    if (label.shipment_id !== shipmentId) return false;
    if (!boxId) return true;
    return label.shipment_box_id === boxId || label.target_box_id === boxId || label.box_id === boxId;
  });
  const active = candidates.find((label) => nonEmptyString(label.active_version_id));
  if (!active?.id) return null;
  return {
    labelId: active.id,
    sourceJobId: job.id,
    targetLabel: `${shipmentId}${boxId ? ` / ${boxId}` : ''}`,
  };
}

export function labelReprintDisabledReason(
  job: LabelJob,
  labels: ShipmentLabelRow[],
  t: Translate = englishT,
): string | null {
  if (resolveLabelReprintTarget(job, labels)) return null;

  const directLabelId = nonEmptyString(job.label_id);
  if (directLabelId) {
    const direct = labels.find((label) => label.id === directLabelId);
    if (!direct) return fill(t('platformLabels.reprint.notAvailable'), { id: directLabelId });
    return fill(t('platformLabels.reprint.noVersion'), { id: directLabelId });
  }

  const shipmentId = labelJobShipmentId(job);
  if (!shipmentId) return t('platformLabels.reprint.needsShipment');

  const boxId = labelJobBoxId(job);
  const candidates = labels.filter((label) => {
    if (label.shipment_id !== shipmentId) return false;
    if (!boxId) return true;
    return label.shipment_box_id === boxId || label.target_box_id === boxId || label.box_id === boxId;
  });

  const target = `${shipmentId}${boxId ? ` / ${boxId}` : ''}`;
  if (candidates.length === 0) return fill(t('platformLabels.reprint.notConfirmed'), { target });
  return fill(t('platformLabels.reprint.shipmentNoVersion'), { target });
}

function resolveLabelReprintTargets(
  jobs: LabelJob[],
  labels: ShipmentLabelRow[],
): { targets: ReprintTarget[]; skipped: LabelJob[] } {
  const seen = new Set<string>();
  const targets: ReprintTarget[] = [];
  const skipped: LabelJob[] = [];
  for (const job of jobs) {
    const target = resolveLabelReprintTarget(job, labels);
    if (!target) {
      skipped.push(job);
      continue;
    }
    if (seen.has(target.labelId)) continue;
    seen.add(target.labelId);
    targets.push(target);
  }
  return { targets, skipped };
}

// W50 — Print-queue status filter chips derive from the canonical
// `label_render_job_status` lookup (`getLookups('label_render_job_status')`)
// with an `'all'` sentinel prepended for the "show all" chip. No hardcoded
// status array; if the lookup is empty the chip toolbar surfaces a
// `<StateView kind="error" />` instead of degrading silently.
function normalizeLabelTypeOptions(rows: LabelTypeOption[]): LabelTypeOption[] {
  return rows
    .filter((row) => row.value)
    .sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || a.label.localeCompare(b.label));
}

function labelTypeOptionsFromRegistry(rows?: LookupValueRegistryRow[]): LabelTypeOption[] {
  return normalizeLabelTypeOptions((rows ?? [])
    .filter((row) => !row.category || row.category === 'label_type')
    .filter((row) => !row.status || row.status === 'active')
    .map((row) => ({
      value: String(row.value ?? ''),
      label: String(row.label ?? row.value ?? ''),
      rank: row.sort_order ?? row.rank,
      is_default: row.is_default,
      metadata: objectRecord(row.metadata),
    })));
}

function labelTypeOptionsFromLookupFallback() {
  return normalizeLabelTypeOptions([...(getLookups('label_type') ?? [])]);
}

function labelTypeSupportsTarget(option: LabelTypeOption, targetType: TargetLabelTargetType): boolean {
  const configured = option.metadata?.compatible_target_types ?? option.metadata?.target_types ?? option.metadata?.target_type;
  const values = Array.isArray(configured) ? configured : configured ? [configured] : [];
  if (values.length === 0) return option.value === defaultLabelTypeForTarget(targetType);
  return values.some((value) => String(value).trim() === targetType);
}

function labelDesignSummaryText(summary: LabelDesignTemplateSummary, t: Translate, fmtNumber: FormatNumber): string {
  return [
    fill(t('platformLabels.labelTemplateSpecDesignerPreview.blocks'), { length: fmtNumber(summary.blocks.length) }),
    fill(t('platformLabels.labelTemplateSpecDesignerPreview.assets'), { assetsCount: fmtNumber(summary.assetsCount) }),
    summary.firstBinding ? fill(t('platformLabels.labelDesign.sampleField'), { value: summary.firstBinding }) : null,
  ].filter(Boolean).join(' - ');
}

function LabelDesignReadOnlyCanvas({
  summary,
  compact = false,
  ariaLabel = 'Label design visual preview',
}: {
  summary: LabelDesignTemplateSummary | null;
  compact?: boolean;
  ariaLabel?: string;
}) {
  const { t, fmtNumber } = useI18n();
  if (!summary) {
    return (
      <div
        aria-label={ariaLabel}
        className="state__hint mono"
        data-testid="label-design-readonly-canvas-empty"
        style={{ marginTop: '10px', padding: compact ? '10px' : '16px', border: '1px solid var(--line)' }}
      >
        {t('platformLabels.labelDesignReadOnlyCanvas.designJsonNeedsA')}
      </div>
    );
  }
  const blocks = summary.blocks.map((block, index) => ({
    ...block,
    x: Number.isFinite(Number(block.x)) ? Number(block.x) : 10,
    y: Number.isFinite(Number(block.y)) ? Number(block.y) : 10 + index * 28,
    width: Number.isFinite(Number(block.width)) ? Number(block.width) : 150,
    height: Number.isFinite(Number(block.height)) ? Number(block.height) : 24,
  })) as TemplateBlock[];
  return (
    <div
      aria-label={ariaLabel}
      className="label-design-shared-preview label-designer-studio"
      data-testid="label-design-readonly-canvas"
      style={{ marginTop: '10px' }}
    >
      <LabelCanvas
        blocks={blocks}
        page={summary.page}
        readOnly
        formatNumber={fmtNumber}
        testIdPrefix="label-design-readonly-canvas"
      />
    </div>
  );
}

type StatusFilter = string;

interface LabelRenderStatusOption {
  value: string;
  label?: string;
  metadata?: Record<string, unknown>;
}

function renderStatusBackendValues(option?: LabelRenderStatusOption): string[] {
  if (!option) return [];
  const raw = option.metadata?.['backend_values'];
  if (Array.isArray(raw)) {
    const values = raw
      .map((value) => nonEmptyString(value))
      .filter((value): value is string => Boolean(value));
    if (values.length > 0) return values;
  }
  return [option.value];
}

function renderStatusOptionForJob(status: string | undefined | null, options: LabelRenderStatusOption[]): LabelRenderStatusOption | undefined {
  const normalized = nonEmptyString(status)?.toLowerCase();
  if (!normalized) return undefined;
  return options.find((option) =>
    renderStatusBackendValues(option).some((value) => value.toLowerCase() === normalized),
  );
}

function labelTemplateSpecPreviewSummary(spec: LabelSpec): LabelDesignTemplateSummary {
  const renderer = spec.renderer_config ?? {};
  const rawAssets = Array.isArray(renderer.assets)
    ? renderer.assets
    : Array.isArray(spec.asset_refs)
      ? spec.asset_refs
      : [];
  const blocks: Array<Record<string, unknown>> = blocksFromSpec(spec).map((block, index) => {
    const blockType = nonEmptyString(block.type) ?? 'text';
    const section = nonEmptyString(block.section_key);
    const binding =
      nonEmptyString(block.value_path) ??
      nonEmptyString(block.binding) ??
      nonEmptyString(block.text) ??
      section;
    return {
      ...block,
      type: blockType,
      name: nonEmptyString(block.name) ?? section ?? `${blockType} #${index + 1}`,
      fallback: blockType === 'text' ? (nonEmptyString(block.fallback) ?? binding ?? 'Text') : block.fallback,
    };
  });
  return (
    {
      templateKey: specDisplayName(spec),
      labelType: nonEmptyString(spec.template_key) ?? 'label',
      blocks,
      page: pageFromSpec(spec),
      assets: rawAssets.filter((asset): asset is Record<string, unknown> =>
        !!asset && typeof asset === 'object' && !Array.isArray(asset),
      ),
      assetsCount: rawAssets.length,
      firstBinding:
        nonEmptyString(blocks[0]?.['value_path']) ??
        nonEmptyString(blocks[0]?.['binding']) ??
        nonEmptyString(blocks[0]?.['fallback']),
    }
  );
}

function LabelTemplateSpecDesignerPreview({
  spec,
  canWrite,
  onOpenDesigner,
}: {
  spec: LabelSpec;
  canWrite: boolean;
  onOpenDesigner: () => void;
}) {
  const { t, fmtNumber } = useI18n();
  const summary = useMemo(() => labelTemplateSpecPreviewSummary(spec), [spec]);
  return (
    <div data-testid="label-template-spec-shared-preview">
      <p className="state__hint">
        {t('platformLabels.labelTemplateSpecDesignerPreview.templateRowsPreviewThrough')}
      </p>
      <LabelDesignReadOnlyCanvas
        summary={summary}
        ariaLabel={fill(t('platformLabels.labelTemplateSpecDesignerPreview.labelTemplateSharedCanvas'), { value: String(specDisplayName(spec)) })}
      />
      <div className="card mono" style={{ fontSize: '11px', marginTop: '12px' }}>
        {fill(t('platformLabels.labelTemplateSpecDesignerPreview.templateReferenceDpiBarcode'), { id: String(spec.id), value: String(spec.dpi ?? '-'), value2: String(spec.barcode_format ?? '-'), value3: String(activeVersionIdOf(spec) ?? '-') })}
      </div>
      <div className="dt-toolbar" style={{ marginTop: '12px' }}>
        <Chip label={fill(t('platformLabels.labelTemplateSpecDesignerPreview.blocks'), { length: fmtNumber(summary.blocks.length) })} size="xs" />
        <Chip label={fill(t('platformLabels.labelTemplateSpecDesignerPreview.assets'), { assetsCount: fmtNumber(summary.assetsCount) })} size="xs" />
        <span className="dt-tb-spacer" />
        <Button
          label={t('platformLabels.labelTemplateSpecDesignerPreview.editInFullDesigner')}
          iconName="edit"
          kind="primary"
          capability={CAP.LABEL_DESIGN_WRITE}
          disabled={!canWrite}
          onClick={onOpenDesigner}
        />
      </div>
    </div>
  );
}

function ReprintComposer({
  targets,
  skippedCount,
  onClose,
  onQueued,
}: {
  targets: ReprintTarget[];
  skippedCount: number;
  onClose: () => void;
  onQueued?: (result: { label_job_id?: string | null }, target: ReprintTarget) => void;
}) {
  const fieldId = useId();
  const { t, tCount, fmtNumber } = useI18n();
  const reprint = useReprintLabel();
  const reasonOptions = useMemo(() => labelReprintReasonOptions(), []);
  const [reason, setReason] = useState<string>(() => reasonOptions.find((option) => option.isDefault)?.value ?? reasonOptions[0]?.value ?? '');
  const [notes, setNotes] = useState<string>('');
  const jobIds = targets.map((target) => target.labelId);

  const submit = async () => {
    if (!reason) {
      pushToast(t('platformLabels.reprintComposer.noLabelReprintReason'), 'danger');
      return;
    }
    try {
      const results = await Promise.all(
        targets.map((target) => {
          const id = target.labelId;
          return reprint.mutateAsync({
            labelId: id,
            reason: notes ? `${reason} - ${notes}` : reason,
          });
        })
      );
      results.forEach((result, index) => onQueued?.(result, targets[index]));
      const firstQueuedJobId = (results[0] as { label_job_id?: string | null } | undefined)?.label_job_id ?? null;
      void firstQueuedJobId;
      pushToast(
        tCount('platformLabels.reprintComposer.reprintQueuedFor', jobIds.length),
        'good'
      );
      onClose();
    } catch (err) {
      void err;
      pushToast(t('platformLabels.reprintComposer.reprintCouldNotBe'), 'danger');
    }
  };

  return (
    <div data-testid="reprint-composer">
      <p className="state__hint">
        {t('platformLabels.reprintComposer.chooseAReasonFor')}
      </p>
      {targets.length === 0 ? (
        <StateView
          kind="error"
          title={t('platformLabels.reprintComposer.noLabelOrArtifact')}
          hint={t('platformLabels.reprintComposer.thisRowCouldNot')}
        />
      ) : null}
      {skippedCount > 0 ? (
        <StateView
          kind="empty"
          title={tCount('platformLabels.reprintComposer.printQueueRowSkipped', skippedCount)}
          hint={t('platformLabels.reprintComposer.onlyShipmentLabelsOr')}
        />
      ) : null}
      <div className="field">
        <label htmlFor={`${fieldId}-reason`} className="field__label">{t('platformLabels.reprintComposer.reason')}</label>
        <select
          id={`${fieldId}-reason`}
          className="field"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        >
          {reasonOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${fieldId}-notes-optional`} className="field__label">{t('platformLabels.reprintComposer.notesOptional')}</label>
        <input
          id={`${fieldId}-notes-optional`}
          type="text"
          placeholder={t('platformLabels.reprintComposer.customerReportedDamageDuring')}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>
      <div style={{ marginTop: '8px' }}>
        <div className="eyebrow" style={{ fontSize: '10.5px' }}>{fill(t('platformLabels.reprintComposer.targets'), { length: fmtNumber(jobIds.length) })}</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
          {jobIds.slice(0, 24).map((id) => (
            <Chip key={id} label={id} size="xs" />
          ))}
          {jobIds.length > 24 ? <Chip label={fill(t('platformLabels.reprintComposer.more'), { value: fmtNumber(jobIds.length - 24) })} size="xs" /> : null}
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
        <Button label={t('platformLabels.reprintComposer.cancel')} kind="ghost" onClick={onClose} />
        <Button
          label={t('platformLabels.reprintComposer.reprint')}
          iconName="refresh"
          kind="primary"
          capability={CAP.LABELS_REPRINT}
          disabled={targets.length === 0}
          onClick={submit}
        />
      </div>
    </div>
  );
}

function LabelDesignDraftsPanel({
  scopeType,
  scopeId,
  canWrite,
  onEditDraft,
}: {
  scopeType: LabelDesignScopeType;
  scopeId: string | null;
  canWrite: boolean;
  onEditDraft: (draft: LabelDesignDraft) => void;
}) {
  const { t, tCount, locale, fmtDateTime, fmtNumber } = useI18n();
  const draftsQuery = useLabelDesignDrafts(scopeType, scopeId);
  const archiveDraft = useArchiveLabelDesignDraft();
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const drafts = draftsQuery.data?.drafts ?? [];
  const visibleDrafts = drafts.slice(0, 6);
  const outOfDate = canWrite ? drafts.filter((draft) => nonEmptyString(draft.superseded_at)) : [];
  const archiveDraftRow = async (draft: LabelDesignDraft) => {
    setArchiveError(null);
    try {
      const result = await archiveDraft.mutateAsync({
        draft_id: draft.id,
        archive_reason: fill(t('platformLabels.labelDesign.archiveReason'), { value: draft.draft_name ?? draft.id }),
        scopeType,
        scopeId,
      });
      if (!result.ok || result.draft?.status !== 'archived') {
        const message = result.error ? describeDraftError(t, result.error) : t('platformLabels.labelDesign.errors.archiveNotConfirmed');
        setArchiveError(message);
        pushToast(message, 'danger', { durationMs: 12000 });
        return;
      }
      pushToast(fill(t('platformLabels.labelDesignDraftsPanel.labelDesignDraftArchived'), { id: String(result.draft.id) }), 'good');
    } catch (err) {
      const message = (err as Error).message || t('platformLabels.labelDesign.errors.archiveFailed');
      setArchiveError(message);
      pushToast(message, 'danger', { durationMs: 12000 });
    }
  };
  if (!scopeId) {
    return (
      <StateView
        kind="empty"
        title={t('platformLabels.labelDesignDraftsPanel.selectATenantScope')}
        hint={t('platformLabels.labelDesignDraftsPanel.labelDesignAuthoringNeeds')}
      />
    );
  }
  if (draftsQuery.isLoading) return <StateView kind="loading" />;
  if (draftsQuery.isError) return <StateView kind="error" onRetry={() => { void draftsQuery.refetch(); }} />;
  if (drafts.length === 0) {
    return (
      <StateView
        kind="empty"
        title={t('platformLabels.labelDesignDraftsPanel.noLabelDesignDrafts')}
        hint={t('platformLabels.labelDesignDraftsPanel.createAndPublishA')}
      />
    );
  }
  return (
    <div className="stack" data-testid="label-design-drafts-panel" style={{ gap: '8px' }}>
      <div className="dt-toolbar">
        <span className="eyebrow">{t('platformLabels.labelDesignDraftsPanel.recentDesigns')}</span>
        <span className="dt-tb-spacer" />
        <span className="dt-tb-count mono">{tCount('platformLabels.labelDesignDraftsPanel.draftCount', drafts.length)}</span>
      </div>
      <UpgradeNotice
        affected={outOfDate.length}
        title={tCount('upgradeNotice.labelDrafts.count', outOfDate.length)}
        why={t('upgradeNotice.labelDrafts.why')}
        testId="label-design-drafts-out-of-date"
        action={
          <Button label={t('upgradeNotice.labelDrafts.review')} size="sm" onClick={() => onEditDraft(outOfDate[0]!)} />
        }
      />
      {archiveError ? (
        <StateView kind="error" title={t('platformLabels.labelDesignDraftsPanel.draftArchiveFailed')} hint={archiveError} />
      ) : null}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' }}>
        {visibleDrafts.map((draft: LabelDesignDraft) => {
          const settingsVersionId = nonEmptyString(draft.published_settings_version_id);
          const publishedAt = nonEmptyString(draft.published_at);
          const archivedAt = nonEmptyString(draft.archived_at);
          const designSummary = labelDesignTemplateSummary(draft.draft_value, draft.label_type);
          return (
            <div
              key={draft.id}
              className="card"
              data-testid={`label-design-draft-${draft.id}`}
              style={{
                padding: '10px',
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                <Chip
                  label={draftStatusName(draft.status, locale)}
                  size="xs"
                  kind={draft.status === 'published' ? 'good' : draft.status === 'archived' ? 'warn' : 'neutral'}
                />
                <Chip label={labelTokenName(t, 'types', draft.label_type)} size="xs" />
              </div>
              <div className="mono" style={{ marginTop: '8px', fontSize: 12, overflowWrap: 'anywhere' }}>
                {draft.draft_name ?? draft.label_type}
              </div>
              <div className="state__hint mono" style={{ marginTop: '6px', fontSize: 11, overflowWrap: 'anywhere' }}>
                {settingsVersionId ? fill(t('platformLabels.labelDesignDraftsPanel.settings'), { settingsVersionId: String(settingsVersionId) }) : t('platformLabels.labelDesignDraftsPanel.settingsNotPublished')}
              </div>
              {designSummary ? (
                <div className="state__hint mono" style={{ marginTop: '4px', fontSize: 11, overflowWrap: 'anywhere' }}>
                  {labelDesignSummaryText(designSummary, t, fmtNumber)}
                </div>
              ) : null}
              <LabelDesignReadOnlyCanvas
                summary={designSummary}
                compact
                ariaLabel={fill(t('platformLabels.labelDesignDraftsPanel.labelDesignDraftPreview'), { value: String(draft.draft_name ?? draft.label_type) })}
              />
              {publishedAt ? (
                <div className="state__hint" style={{ marginTop: '4px', fontSize: 11 }}>
                  {fill(t('platformLabels.labelDesignDraftsPanel.published'), { value: fmtDateTime(publishedAt, LABEL_DATE_TIME) })}
                </div>
              ) : null}
              {archivedAt ? (
                <div className="state__hint" style={{ marginTop: '4px', fontSize: 11 }}>
                  {fill(t('platformLabels.labelDesignDraftsPanel.archived'), { value: fmtDateTime(archivedAt, LABEL_DATE_TIME), value2: String(draft.archive_reason ? ` - ${draft.archive_reason}` : '') })}
                </div>
              ) : null}
              {canWrite && draft.status === 'draft' ? (
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                  <Button
                    label={t('platformLabels.labelDesignDraftsPanel.editDraft')}
                    iconName="edit"
                    kind="ghost"
                    size="sm"
                    capability={CAP.LABEL_DESIGN_WRITE}
                    onClick={() => onEditDraft(draft)}
                  />
                  <Button
                    label={t('platformLabels.labelDesignDraftsPanel.archiveDraft')}
                    iconName="trash"
                    kind="danger"
                    size="sm"
                    capability={CAP.LABEL_DESIGN_WRITE}
                    disabled={archiveDraft.isPending}
                    testId={`label-design-archive-draft-${draft.id}`}
                    onClick={() => { void archiveDraftRow(draft); }}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LabelRendererReadinessCard({
  readiness,
  isLoading,
  isError,
  error,
  onRetry,
  canRecordCertification,
  isRecordingCertification,
  onRecordCertification,
}: {
  readiness?: Record<string, unknown> | null;
  isLoading: boolean;
  isError: boolean;
  error?: unknown;
  onRetry: () => void;
  canRecordCertification: boolean;
  isRecordingCertification: boolean;
  onRecordCertification: (args: {
    evidenceReference: string;
    printerModel: string;
    testArtifactRef?: string | null;
  }) => Promise<void>;
}) {
  const { t, fmtList } = useI18n();
  const [evidenceReference, setEvidenceReference] = useState('');
  const [printerModel, setPrinterModel] = useState('');
  const [testArtifactRef, setTestArtifactRef] = useState('');
  const [certificationError, setCertificationError] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="card" data-testid="label-renderer-readiness-card" style={{ padding: '12px', marginTop: '10px' }}>
        <StateView kind="loading" />
      </div>
    );
  }
  if (isError || readiness?.ok === false) {
    return (
      <div className="card" data-testid="label-renderer-readiness-card" style={{ padding: '12px', marginTop: '10px' }}>
        <StateView
          kind="error"
          title={t('platformLabels.labelRendererReadinessCard.rendererReadinessDidNot')}
          hint={t('platformLabels.labelRendererReadinessCard.theLabelRendererStatus')}
          onRetry={onRetry}
        />
      </div>
    );
  }

  const provider = objectRecord(readiness?.renderer_provider);
  const renderPolicy = objectRecord(readiness?.render_policy);
  const printProfile = objectRecord(readiness?.print_profile);
  const certification = objectRecord(readiness?.printer_certification);
  const providerStatus = readinessStatus(provider);
  const renderPolicyStatus = readinessStatus(renderPolicy);
  const printProfileStatus = readinessStatus(printProfile);
  const certificationStatus = readinessStatus(certification);
  const readinessStatusName = (status: string) => t(`platformLabels.labelRendererReadinessCard.statuses.${status}`, operatorTokenLabel(status));
  const providerError = Boolean(nonEmptyString(provider.error));
  const canSubmitCertification = canRecordCertification
    && Boolean(nonEmptyString(evidenceReference))
    && Boolean(nonEmptyString(printerModel))
    && !isRecordingCertification;

  return (
    <div
      className="card"
      data-testid="label-renderer-readiness-card"
      data-renderer-provider-status={providerStatus}
      data-render-policy-status={renderPolicyStatus}
      data-print-profile-status={printProfileStatus}
      data-printer-certification-status={certificationStatus}
      style={{ padding: '12px', marginTop: '10px' }}
    >
      <div className="dt-toolbar">
        <span className="eyebrow">{t('platformLabels.labelRendererReadinessCard.rendererAndPrinterReadiness')}</span>
        <Chip label={fill(t('platformLabels.labelRendererReadinessCard.provider'), { value: readinessStatusName(providerStatus) })} size="xs" kind={providerStatus === 'ready' ? 'good' : 'warn'} />
        <Chip label={fill(t('platformLabels.labelRendererReadinessCard.policy'), { value: readinessStatusName(renderPolicyStatus) })} size="xs" kind={renderPolicyStatus === 'ready' ? 'good' : 'warn'} />
        <Chip label={fill(t('platformLabels.labelRendererReadinessCard.profile'), { value: readinessStatusName(printProfileStatus) })} size="xs" kind={printProfileStatus === 'ready' ? 'good' : 'warn'} />
        <Chip label={fill(t('platformLabels.labelRendererReadinessCard.printerCertification'), { value: readinessStatusName(certificationStatus) })} size="xs" kind={certificationStatus === 'ready' ? 'good' : 'warn'} />
      </div>
      <div className="form-grid form-grid--2" style={{ marginTop: '8px' }}>
        <div className="field">
          <label className="field__label">{t('platformLabels.labelRendererReadinessCard.activeRendererProvider')}</label>
          <div className="mono" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px', minHeight: 74, overflowWrap: 'anywhere' }}>
            {providerStatus === 'ready' ? (
              <>
                <div>{fill(t('platformLabels.labelRendererReadinessCard.provider'), { value: String(operatorTokenLabel(nonEmptyString(provider.provider_name) ?? 'default')) })}</div>
                <div>{nonEmptyString(provider.invoke_url) ? t('platformLabels.labelRendererReadinessCard.endpointConfigured') : t('platformLabels.labelRendererReadinessCard.endpointMissing')}</div>
                <div>{nonEmptyString(provider.invoke_secret) ? t('platformLabels.labelRendererReadinessCard.secretRedacted') : t('platformLabels.labelRendererReadinessCard.secretMissing')}</div>
                <div>{fill(t('platformLabels.labelRendererReadinessCard.timeoutMs'), { value: String(nonEmptyString(provider.timeout_ms) ?? 'default') })}</div>
              </>
            ) : (
              <div>{providerError ? t('platformLabels.labelRendererReadinessCard.labelRendererProviderNeeds') : t('platformLabels.labelRendererReadinessCard.labelRendererProviderIs')}</div>
            )}
          </div>
        </div>
        <div className="field">
          <label className="field__label">{t('platformLabels.labelRendererReadinessCard.effectiveLabelPrintProfile')}</label>
          <div className="mono" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px', minHeight: 74, overflowWrap: 'anywhere' }}>
            <div>{labelPrintProfileSummary(printProfile)}</div>
            <div>{friendlyMissingList(printProfile, t, fmtList)}</div>
          </div>
        </div>
        <div className="field">
          <label className="field__label">{t('platformLabels.labelRendererReadinessCard.effectiveLabelRenderPolicy')}</label>
          <div className="mono" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px', minHeight: 74, overflowWrap: 'anywhere' }}>
            <div>{labelRenderPolicySummary(renderPolicy)}</div>
            <div>{friendlyMissingList(renderPolicy, t, fmtList)}</div>
          </div>
        </div>
        <div className="field">
          <label className="field__label">{t('platformLabels.labelRendererReadinessCard.printerCertificationReadiness')}</label>
          <div className="mono" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px', minHeight: 74, overflowWrap: 'anywhere' }}>
            <div>{fill(t('platformLabels.labelRendererReadinessCard.status'), { value: readinessStatusName(certificationStatus) })}</div>
            <div>{friendlyMissingList(certification, t, fmtList)}</div>
            {certificationStatus === 'ready' ? (
              <textarea
                aria-label={t('platformLabels.labelRendererReadinessCard.printerCertificationEvidence')}
                className="mono"
                rows={3}
                readOnly
                value={formatJson(objectRecord(certification.evidence))}
              />
            ) : (
              <div>{t('platformLabels.labelRendererReadinessCard.certificationPackEvidenceHas')}</div>
            )}
          </div>
        </div>
      </div>
      {certificationStatus !== 'ready' ? (
        <div
          data-testid="label-printer-certification-form"
          className="form-grid form-grid--3"
          style={{ marginTop: '10px' }}
        >
          <div className="field">
            <label className="field__label" htmlFor="label-printer-certification-model">{t('platformLabels.labelRendererReadinessCard.printerModel')}</label>
            <input
              id="label-printer-certification-model"
              aria-label={t('platformLabels.labelRendererReadinessCard.printerModel')}
              className="field"
              value={printerModel}
              onChange={(event) => setPrinterModel(event.target.value)}
              disabled={!canRecordCertification || isRecordingCertification}
              placeholder={t('platformLabels.labelRendererReadinessCard.zebraZd421')}
            />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="label-printer-certification-reference">{t('platformLabels.labelRendererReadinessCard.evidenceReference')}</label>
            <input
              id="label-printer-certification-reference"
              aria-label={t('platformLabels.labelRendererReadinessCard.printerCertificationEvidenceReference')}
              className="field"
              value={evidenceReference}
              onChange={(event) => setEvidenceReference(event.target.value)}
              disabled={!canRecordCertification || isRecordingCertification}
              placeholder={t('platformLabels.labelRendererReadinessCard.certificationPackOrArtifact')}
            />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="label-printer-certification-artifact">{t('platformLabels.labelRendererReadinessCard.testLabelReference')}</label>
            <input
              id="label-printer-certification-artifact"
              aria-label={t('platformLabels.labelRendererReadinessCard.printerCertificationTestLabel')}
              className="field"
              value={testArtifactRef}
              onChange={(event) => setTestArtifactRef(event.target.value)}
              disabled={!canRecordCertification || isRecordingCertification}
              placeholder={t('platformLabels.labelRendererReadinessCard.optional')}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: '8px' }}>
            <Button
              label={isRecordingCertification ? t('platformLabels.labelRendererReadinessCard.recording') : t('platformLabels.labelRendererReadinessCard.recordCertification')}
              iconName="check"
              kind="primary"
              capability={CAP.LABEL_DESIGN_WRITE}
              disabled={!canSubmitCertification}
              onClick={() => {
                const reference = nonEmptyString(evidenceReference);
                const model = nonEmptyString(printerModel);
                if (!reference || !model) {
                  setCertificationError(t('platformLabels.labelRendererReadinessCard.printerModelAndEvidence'));
                  return;
                }
                setCertificationError(null);
                void onRecordCertification({
                  evidenceReference: reference,
                  printerModel: model,
                  testArtifactRef: nonEmptyString(testArtifactRef),
                });
              }}
            />
          </div>
          {certificationError ? (
            <StateView kind="error" title={t('platformLabels.labelRendererReadinessCard.certificationEvidenceIsIncomplete')} hint={certificationError} />
          ) : !canRecordCertification ? (
            <StateView kind="denied" capability={CAP.LABEL_DESIGN_WRITE} hint={t('platformLabels.labelRendererReadinessCard.recordingPrinterCertificationRequires')} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type LabelTab = 'designer' | 'templates' | 'queue' | 'targets';

export function LabelsModule() {
  const fieldId = useId();
  const { t, tCount, fmtDateTime, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.LABELS_READ);
  const identity = useIdentity();
  const drawer = useDrawer();
  const modal = useModal();

  const urlSource = useUrlSource();
  const searchParams = new URLSearchParams(urlSource.search ?? '');
  const legacyFocus = readLegacyResourceFocus(searchParams, '/platform/labels');
  const jobId = legacyFocus?.resource === 'label_jobs' ? legacyFocus.id : undefined;
  const labelId = legacyFocus?.resource === 'labels' ? legacyFocus.id : undefined;
  const jobsListQuery = useResourceList<LabelJob>(
    'label_jobs',
    labelId ? { filter: { label_id: labelId } } : undefined,
    { enabled: canRead && !jobId },
  );
  const focusedJobQuery = useResource<LabelJob>('label_jobs', canRead ? jobId : undefined);
  const jobsQuery = jobId ? focusedJobQuery : jobsListQuery;
  const labelsQuery = useResourceList<ShipmentLabelRow>('labels', undefined, { enabled: canRead });
  const labelTypesQuery = useResourceList<LookupValueRegistryRow>('lookup_values', {
    filter: { category: 'label_type', status: 'active' },
    sort: { key: 'sort_order', dir: 'asc' },
    page_size: 100,
  }, { enabled: canRead });
  const activeTenantId = identity.currentTenantId() || null;
  const routeRunsQuery = useResourceList<RouteRunDirectoryRow>(
    'route_run_directory',
    activeTenantId
      ? {
        filter: { organization_id: activeTenantId },
        sort: { key: 'created_at', dir: 'desc' },
        page_size: 50,
      }
      : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  const warehouseTransfersQuery = useResourceList<WarehouseTransferSummaryRow>(
    'warehouse_transfer_summary',
    activeTenantId
      ? {
        filter: { organization_id: activeTenantId },
        sort: { key: 'updated_at', dir: 'desc' },
        page_size: 50,
      }
      : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  const handlingUnitsQuery = useResourceList<HandlingUnitRow>(
    'handling_units',
    activeTenantId
      ? {
        filter: { organization_id: activeTenantId },
        sort: { key: 'created_at', dir: 'desc' },
        page_size: 50,
      }
      : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  const artifactsQuery = useResourceList<LabelArtifactRow>(
    'label_artifacts',
    activeTenantId
      ? {
        filter: { organization_id: activeTenantId },
        sort: { key: 'generated_at', dir: 'desc' },
        page_size: 50,
      }
      : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  const clientScopeQuery = useResourceList<LabelDesignClientScopeRow>(
    'clients',
    activeTenantId ? { filter: { organization_id: activeTenantId }, page_size: 100 } : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  const senderScopeQuery = useResourceList<LabelDesignSenderScopeRow>(
    'sender_summary',
    activeTenantId ? { filter: { organization_id_resolved: activeTenantId }, page_size: 100 } : undefined,
    { enabled: canRead && Boolean(activeTenantId) },
  );
  // W28 — paired projection view `public.v_label_template_directory`
  // (supabase/migrations/202604302610_v_label_template_directory.sql) surfaces
  // FE-friendly per-spec derivations: dimensions / dpi / barcode_format /
  // active_version_id (renderer_config jsonb-path projections — closes
  // W10-5 §8 REMOVE deferral), tenant_label, created_by_label, render_count
  // + render_count_24h + last_used_at + completed_count + failed_count
  // (label_jobs aggregates), version_count + is_active_version per
  // (template_key, organization_id), asset_count. The Platform Labels screen
  // consumes this operator-facing directory instead of reading the raw SSOT
  // table key directly, while mutations still go through the label designer RPCs.
  const directoryQuery = useResourceList<LabelTemplateDirectoryRow>(
    'label_template_directory',
    undefined,
    { enabled: canRead },
  );
  const activeLabelJobRefreshRef = useRef({
    jobs: jobsQuery.refetch,
    labels: labelsQuery.refetch,
    artifacts: artifactsQuery.refetch,
    directory: directoryQuery.refetch,
  });

  useEffect(() => {
    activeLabelJobRefreshRef.current = {
      jobs: jobsQuery.refetch,
      labels: labelsQuery.refetch,
      artifacts: artifactsQuery.refetch,
      directory: directoryQuery.refetch,
    };
  }, [artifactsQuery.refetch, directoryQuery.refetch, jobsQuery.refetch, labelsQuery.refetch]);

  const jobs = useMemo(() => {
    if (!jobId) return jobsListQuery.data?.rows ?? [];
    return focusedJobQuery.data ? [focusedJobQuery.data] : [];
  }, [focusedJobQuery.data, jobId, jobsListQuery.data]);
  const labels = useMemo(() => labelsQuery.data?.rows ?? [], [labelsQuery.data]);
  const routeRuns = useMemo(() => routeRunsQuery.data?.rows ?? [], [routeRunsQuery.data]);
  const warehouseTransfers = useMemo(() => warehouseTransfersQuery.data?.rows ?? [], [warehouseTransfersQuery.data]);
  const handlingUnits = useMemo(() => handlingUnitsQuery.data?.rows ?? [], [handlingUnitsQuery.data]);
  const artifacts = useMemo(() => artifactsQuery.data?.rows ?? [], [artifactsQuery.data]);
  const directory = useMemo(() => directoryQuery.data?.rows ?? [], [directoryQuery.data]);
  const specs = useMemo(() => directory as unknown as LabelSpec[], [directory]);
  const labelTypes = useMemo(() => {
    const registryRows = labelTypeOptionsFromRegistry(labelTypesQuery.data?.rows);
    return registryRows.length > 0 ? registryRows : labelTypeOptionsFromLookupFallback();
  }, [labelTypesQuery.data]);
  const canReadDesign = identity.hasCapability(CAP.LABEL_DESIGN_READ);
  const canWriteDesign = identity.hasCapability(CAP.LABEL_DESIGN_WRITE);
  const [designScopeType, setDesignScopeType] = useState<LabelDesignScopeType>('tenant');
  const [designClientScopeId, setDesignClientScopeId] = useState('');
  const [designSenderScopeId, setDesignSenderScopeId] = useState('');
  const clientScopeOptions = useMemo<LabelDesignScopeOption[]>(() => (
    (clientScopeQuery.data?.rows ?? [])
      .map((row) => ({
        id: row.id,
        label: labelDesignClientLabel(row),
        sub: nonEmptyString(row.status) ? labelTokenName(t, 'statuses', row.status) : undefined,
      }))
      .filter((option) => Boolean(option.id))
  ), [clientScopeQuery.data, t]);
  const senderScopeOptions = useMemo<LabelDesignScopeOption[]>(() => (
    (senderScopeQuery.data?.rows ?? [])
      .flatMap((row) => {
        const id = labelDesignSenderId(row);
        if (!id) return [];
        const clientLabel = nonEmptyString(row.client_label);
        const senderStatus = nonEmptyString(row.sender_status) ?? nonEmptyString(row.status);
        return [{
          id,
          label: labelDesignSenderLabel(row, id),
          sub: clientLabel
            ? fill(t('platformLabels.labelDesign.senderOptionClient'), { value: clientLabel })
            : (senderStatus ? labelTokenName(t, 'statuses', senderStatus) : undefined),
        }];
      })
  ), [senderScopeQuery.data, t]);
  const selectedClientScopeId = designClientScopeId || clientScopeOptions[0]?.id || '';
  const selectedSenderScopeId = designSenderScopeId || senderScopeOptions[0]?.id || '';
  const selectedClientScope = clientScopeOptions.find((option) => option.id === selectedClientScopeId) ?? null;
  const selectedSenderScope = senderScopeOptions.find((option) => option.id === selectedSenderScopeId) ?? null;
  const [targetLabelType, setTargetLabelType] = useState<TargetLabelTargetType>('route_run');
  const targetLabelOptions = useMemo<TargetLabelOption[]>(() => {
    if (targetLabelType === 'warehouse_transfer') {
      return warehouseTransfers.map((row) => ({
        type: 'warehouse_transfer',
        id: row.id,
        label: warehouseTransferTargetLabel(row, t, tCount),
        sub: nonEmptyString(row.transfer_code) ?? undefined,
      }));
    }
    if (targetLabelType === 'handling_unit') {
      return handlingUnits.map((row) => ({
        type: 'handling_unit',
        id: row.id,
        label: handlingUnitTargetLabel(row, t),
        sub: nonEmptyString(row.code) ?? undefined,
      }));
    }
    return routeRuns.map((row) => ({
      type: 'route_run',
      id: row.id,
      label: routeRunTargetLabel(row, t),
      sub: nonEmptyString(row.run_display_id) ?? undefined,
    }));
  }, [handlingUnits, routeRuns, t, targetLabelType, tCount, warehouseTransfers]);
  const targetLabelDefaultType = defaultLabelTypeForTarget(targetLabelType);
  const targetLabelTypeOptions = useMemo(() => {
    const compatible = labelTypes.filter((option) => labelTypeSupportsTarget(option, targetLabelType));
    if (compatible.length > 0) return compatible;
    return labelTypes.filter((option) => directory.some((row) => row.template_key === option.value));
  }, [directory, labelTypes, targetLabelType]);
  const [targetLabelLabelType, setTargetLabelLabelType] = useState('route');
  const [selectedRouteRunId, setSelectedRouteRunId] = useState('');
  const [selectedWarehouseTransferId, setSelectedWarehouseTransferId] = useState('');
  const [selectedHandlingUnitId, setSelectedHandlingUnitId] = useState('');
  const [targetLabelJobId, setTargetLabelJobId] = useState<string | null>(null);
  const [targetLabelError, setTargetLabelError] = useState<string | null>(null);
  const [downloadHandoff, setDownloadHandoff] = useState<LabelDownloadHandoff | null>(null);
  const requestTargetLabel = useRequestTargetLabel();
  const selectedTargetId = targetLabelType === 'warehouse_transfer'
    ? (selectedWarehouseTransferId || targetLabelOptions[0]?.id || '')
    : targetLabelType === 'handling_unit'
      ? (selectedHandlingUnitId || targetLabelOptions[0]?.id || '')
      : (selectedRouteRunId || targetLabelOptions[0]?.id || '');
  const selectedTarget = useMemo(() => (
    targetLabelOptions.find((option) => option.id === selectedTargetId) ?? null
  ), [selectedTargetId, targetLabelOptions]);
  const targetLabelJob = useMemo(() => (
    targetLabelJobId ? jobs.find((job) => job.id === targetLabelJobId) ?? null : null
  ), [jobs, targetLabelJobId]);
  const targetLabelArtifact = useMemo(() => (
    targetLabelJobId
      ? artifacts.find((artifact) => nonEmptyString(artifact.source_label_job_id) === targetLabelJobId) ?? null
      : null
  ), [artifacts, targetLabelJobId]);
  const recentTargetArtifacts = useMemo(() => (
    artifacts.filter((artifact) => nonEmptyString(artifact.target_type) && !nonEmptyString(artifact.target_type)?.startsWith('shipment'))
  ), [artifacts]);
  useEffect(() => {
    if (targetLabelTypeOptions.length === 0) return;
    const preferred = targetLabelTypeOptions.some((option) => option.value === targetLabelDefaultType)
      ? targetLabelDefaultType
      : targetLabelTypeOptions[0].value;
    if (!targetLabelTypeOptions.some((option) => option.value === targetLabelLabelType)) {
      if (directoryQuery.isLoading && targetLabelLabelType === targetLabelDefaultType) return;
      setTargetLabelLabelType(preferred);
    }
  }, [directoryQuery.isLoading, targetLabelDefaultType, targetLabelLabelType, targetLabelTypeOptions]);
  const designScopeId = designScopeType === 'tenant'
    ? activeTenantId
    : designScopeType === 'client'
      ? (selectedClientScopeId || null)
      : (selectedSenderScopeId || null);
  const designScopeLabel = designScopeType === 'tenant'
    ? labelDesignScopeDisplay(t, 'tenant', activeTenantId, identity.scope.tenant?.label)
    : designScopeType === 'client'
      ? labelDesignScopeDisplay(t, 'client', designScopeId, selectedClientScope?.label)
      : labelDesignScopeDisplay(t, 'sender', designScopeId, selectedSenderScope?.label);
  const designScopeReady = Boolean(designScopeId);
  const rendererReadinessQuery = useLabelRendererReadiness(designScopeType, designScopeId, {
    enabled: canRead && designScopeReady,
  });
  const recordPrinterCertification = useRecordLabelPrinterCertification();
  const unsavedDesign = useRef(false);
  const reportUnsavedDesign = useCallback((unsaved: boolean) => {
    unsavedDesign.current = unsaved;
  }, []);
  const [designerComposer, setDesignerComposer] = useState<{ spec?: LabelSpec; draft?: LabelDesignDraft } | null>(null);
  const [autoOpenedDesignScopeKey, setAutoOpenedDesignScopeKey] = useState<string | null>(null);
  const designScopeLoading = designScopeType === 'client'
    ? clientScopeQuery.isLoading
    : designScopeType === 'sender'
      ? senderScopeQuery.isLoading
      : false;
  const designScopeQuery = designScopeType === 'client'
    ? clientScopeQuery
    : designScopeType === 'sender'
      ? senderScopeQuery
      : null;
  const designReadFailed = labelTypesQuery.isError || Boolean(designScopeQuery?.isError);
  const targetQuery = targetLabelType === 'warehouse_transfer'
    ? warehouseTransfersQuery
    : targetLabelType === 'handling_unit'
      ? handlingUnitsQuery
      : routeRunsQuery;
  const designScopeKey = designScopeReady && designScopeId ? `${designScopeType}:${designScopeId}` : null;
  const directoryById = useMemo(() => {
    const m = new Map<string, LabelTemplateDirectoryRow>();
    for (const r of directory) m.set(r.id, r);
    return m;
  }, [directory]);

  useEffect(() => {
    if (!canWriteDesign || !designScopeKey || designScopeLoading || labelTypesQuery.isLoading) return;
    if (autoOpenedDesignScopeKey === designScopeKey) return;
    setDesignerComposer((current) => current ?? {});
    setAutoOpenedDesignScopeKey(designScopeKey);
  }, [
    autoOpenedDesignScopeKey,
    canWriteDesign,
    designScopeKey,
    designScopeLoading,
    labelTypesQuery.isLoading,
  ]);

  // A link to one print job or label opens the queue; so does a reader who cannot see designs.
  const [tab, setTab] = useState<LabelTab>(legacyFocus || !canReadDesign ? 'queue' : 'designer');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  // W50 — Print-queue chips derive from canonical `label_render_job_status`
  // lookup. `'all'` sentinel prepends the canonical values; if the lookup is
  // empty, the chip toolbar renders a `<StateView kind="error"/>` instead of
  // a degraded chip set.
  const statusFilters = useMemo<string[]>(() => {
    const rows = (getLookups('label_render_job_status') ?? []) as Array<{ value: string }>;
    return ['all', ...rows.map((r) => r.value)];
  }, []);
  const statusOptions = useMemo<LabelRenderStatusOption[]>(() => (
    (getLookups('label_render_job_status') ?? []) as LabelRenderStatusOption[]
  ), []);
  const statusOptionsByValue = useMemo(() => {
    const m = new Map<string, LabelRenderStatusOption>();
    for (const option of statusOptions) m.set(option.value, option);
    return m;
  }, [statusOptions]);
  const filteredJobs = useMemo(() => {
    if (statusFilter === 'all') return jobs;
    const allowed = renderStatusBackendValues(statusOptionsByValue.get(statusFilter))
      .map((value) => value.toLowerCase());
    if (allowed.length === 0) return [];
    const includeFailureReadbacks = allowed.includes('failed');
    return jobs.filter((j) => (
      allowed.includes((j.status ?? '').toLowerCase())
      || (includeFailureReadbacks && labelJobHasFailureReadback(j))
    ));
  }, [jobs, statusFilter, statusOptionsByValue]);
  const latestOpenablePrintJob = useMemo(() => {
    const byId = new Map<string, LabelJob>();
    for (const row of [...filteredJobs, ...jobs]) {
      if (hasOpenablePrintArtifact(row)) byId.set(row.id, row);
    }
    return Array.from(byId.values())
      .sort((a, b) => labelJobCompletedAtMs(b) - labelJobCompletedAtMs(a))[0] ?? null;
  }, [filteredJobs, jobs]);
  const latestFailedPrintJob = useMemo(() => {
    const byId = new Map<string, LabelJob>();
    for (const row of [...filteredJobs, ...jobs]) {
      if (labelJobHasFailureReadback(row)) byId.set(row.id, row);
    }
    return Array.from(byId.values())
      .sort((a, b) => labelJobUpdatedAtMs(b) - labelJobUpdatedAtMs(a))[0] ?? null;
  }, [filteredJobs, jobs]);
  const latestFailedPrintAttempts = latestFailedPrintJob ? labelJobAttemptsLabel(latestFailedPrintJob, fmtNumber) : null;
  const latestReprintBlockedJob = useMemo(() => {
    if (labelsQuery.isLoading || labelsQuery.isError) return null;
    const byId = new Map<string, LabelJob>();
    for (const row of [...filteredJobs, ...jobs]) {
      if (labelReprintDisabledReason(row, labels)) byId.set(row.id, row);
    }
    return Array.from(byId.values())
      .sort((a, b) => labelJobUpdatedAtMs(b) - labelJobUpdatedAtMs(a))[0] ?? null;
  }, [filteredJobs, jobs, labels, labelsQuery.isError, labelsQuery.isLoading]);
  const hasActiveLabelJobWork = useMemo(() => jobs.some(labelJobNeedsLiveRefresh), [jobs]);
  useEffect(() => {
    if (!hasActiveLabelJobWork) return undefined;
    let disposed = false;
    const reconcile = async () => {
      if (disposed) return;
      const refresh = activeLabelJobRefreshRef.current;
      await Promise.all([
        refresh.jobs(),
        refresh.labels(),
        refresh.artifacts(),
        refresh.directory(),
      ]);
    };
    const stopPolling = pollWhileVisible(() => void reconcile(), LABEL_JOB_LIVE_REFRESH_MS);
    void reconcile();
    return () => {
      disposed = true;
      stopPolling();
    };
  }, [hasActiveLabelJobWork]);

  // W14-7 — `active_version_id` is no longer a top-level FE alias on
  // LabelSpec. Canonical `public.label_template_specs` stores `version INT`
  // directly; the FE projects the active-version pointer through canonical
  // `renderer_config.active_version_id` jsonb. The DataTable column reads it
  // via the `activeVersionIdOf` helper so the column UX is preserved without
  // a fictional column on the SSOT.
  // W28 — `Renders` and `Last used` columns surface the directory projection
  // (v_label_template_directory) so the operator can see job-lifecycle
  // aggregates without manual FE rollup.
  const SPEC_COLUMNS: DataTableColumn<LabelSpec>[] = [
    {
      key: 'template_key',
      label: t('platformLabels.labelsModule.spec'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <bdi dir="ltr">{specDisplayName(row)}</bdi>,
    },
    { key: 'dimensions', label: t('platformLabels.labelsModule.dimensions'), sortable: true, filterable: true, render: (raw) => <bdi dir="ltr">{String(raw ?? '—')}</bdi> },
    { key: 'dpi', label: 'DPI', align: 'right', sortable: true, type: 'number' },
    { key: 'barcode_format', label: t('platformLabels.labelsModule.barcode'), sortable: true, filterable: true },
    {
      key: 'renderer_config.active_version_id',
      label: t('platformLabels.labelsModule.activeVersion'),
      mono: true,
      render: (_raw, row) => activeVersionIdOf(row) ?? '—',
    },
    {
      key: 'render_count',
      label: t('platformLabels.labelsModule.renders'),
      mono: true,
      align: 'right',
      sortable: true,
      type: 'number',
      render: (_raw, row) => {
        const dir = directoryById.get(row.id);
        const total = dir?.render_count ?? 0;
        const completed = dir?.completed_count ?? 0;
        const failed = dir?.failed_count ?? 0;
        return (
          <span className="mono" style={{ fontSize: 11 }}>
            {fmtNumber(total)}
            {failed > 0 ? (
              <span style={{ color: 'var(--ink-3)' }}>{` (${fmtNumber(completed)}/${fmtNumber(failed)})`}</span>
            ) : null}
          </span>
        );
      },
    },
    {
      key: 'last_used_at',
      label: t('platformLabels.labelsModule.lastUsed'),
      sortable: true,
      render: (_raw, row) => {
        const dir = directoryById.get(row.id);
        const ts = dir?.last_used_at;
        if (!ts) return '—';
        return (
          <bdi style={{ fontSize: 11 }}>
            {fmtDateTime(ts, { calendar: 'gregory', year: 'numeric', month: 'numeric', day: 'numeric' })}
          </bdi>
        );
      },
    },
  ];

  // W14-7 — `target_type` is no longer a top-level FE alias on LabelJob.
  // Canonical `public.label_jobs` uses explicit `shipment_id` /
  // `shipment_box_id` plus `renderer_metadata.manifest_kind` for non-shipment
  // jobs; the polymorphic descriptor is derived through `targetTypeOf`.
  const JOB_COLUMNS: DataTableColumn<LabelJob>[] = [
    { key: 'id', label: t('platformLabels.labelsModule.job'), mono: true, sortable: true },
    {
      key: 'renderer_metadata.manifest_kind',
      label: t('platformLabels.labelsModule.targetType'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => labelTargetTypeName(t, targetTypeOf(row)),
    },
    {
      key: 'target_id',
      label: t('platformLabels.labelsModule.target'),
      mono: true,
      sortable: true,
      filterable: true,
      render: (_raw, row) => labelJobTargetSummary(row, t),
    },
    {
      key: 'spec_id',
      label: t('platformLabels.labelsModule.spec'),
      mono: true,
      sortable: true,
      filterable: true,
      reference: {
        items: specs as unknown as Record<string, unknown>[],
        display: (s: Record<string, unknown>) => specDisplayName(s as LabelSpec),
        value: (s: Record<string, unknown>) => (s as LabelSpec).id,
        sub: (s: Record<string, unknown>) => (s as LabelSpec).dimensions ?? '',
      },
    },
    {
      key: 'target_box_id',
      label: t('platformLabels.labelsModule.box'),
      mono: true,
      sortable: true,
      filterable: true,
      render: (_raw, row) => labelJobBoxId(row) ?? '—',
    },
    {
      key: 'target_metadata',
      label: t('platformLabels.labelsModule.lineage'),
      mono: true,
      filterable: true,
      render: (_raw, row) => labelJobLineageSummary(row, t),
    },
    {
      key: 'status',
      label: t('platformLabels.labelsModule.status'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => renderStatusOptionForJob(row.status, statusOptions)?.label ?? (row.status ? labelTokenName(t, 'statuses', row.status) : '—'),
    },
    {
      key: 'error_reason',
      label: t('platformLabels.labelsModule.failure'),
      filterable: true,
      render: (_raw, row) => {
        const reason = labelJobFailureReason(row);
        if (!reason) return '—';
        return (
          <span className="mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
            {reason}
          </span>
        );
      },
    },
    { key: 'queued_at', label: t('platformLabels.labelsModule.queued'), format: 'datetime', sortable: true },
    { key: 'completed_at', label: t('platformLabels.labelsModule.completed'), format: 'datetime', sortable: true },
  ];

  const openSpecDrawer = (spec: LabelSpec) => {
    drawer.open({
      title: specDisplayName(spec),
      size: 'lg',
      body: (
        <LabelTemplateSpecDesignerPreview
          spec={spec}
          canWrite={canWriteDesign}
          onOpenDesigner={() => {
            drawer.close();
            openDesignComposer(spec);
          }}
        />
      ),
    });
  };

  const openReprint = (selectedJobs: LabelJob[]) => {
    const { targets, skipped } = resolveLabelReprintTargets(selectedJobs, labels);
    modal.open({
      title: selectedJobs.length === 1 ? t('platformLabels.labelsModule.reprintLabel') : tCount('platformLabels.labelsModule.reprintLabels', selectedJobs.length),
      body: <ReprintComposer targets={targets} skippedCount={skipped.length} onClose={() => modal.close()} />,
    });
  };

  const openTargetArtifactReprint = (artifact: LabelArtifactRow) => {
    const artifactId = nonEmptyString(artifact.id);
    if (!artifactId) {
      pushToast(t('platformLabels.labelsModule.thisSavedLabelIs'), 'danger');
      return;
    }
    const targetType = nonEmptyString(artifact.target_type) ?? 'target';
    const targetId = nonEmptyString(artifact.target_id) ?? artifactId;
    modal.open({
      title: t('platformLabels.labelsModule.reprintSavedLabel'),
      body: (
        <ReprintComposer
          targets={[{
            labelId: artifactId,
            sourceJobId: nonEmptyString(artifact.source_label_job_id) ?? artifactId,
            targetLabel: `${labelTargetTypeName(t, targetType)} ${targetId}`,
          }]}
          skippedCount={0}
          onClose={() => modal.close()}
          onQueued={(result) => {
            const jobId = nonEmptyString(result.label_job_id);
            if (jobId) {
              setTargetLabelJobId(jobId);
              setStatusFilter('all');
            }
          }}
        />
      ),
    });
  };

  /** Runs a step that would close or replace the open label. Asks first when it has unsaved work. */
  const leaveDesign = (next: () => void) => {
    if (!unsavedDesign.current) {
      next();
      return;
    }
    modal.open({
      title: t('platformLabels.unsaved.title'),
      body: (
        <div data-testid="label-designer-unsaved">
          <p style={{ marginTop: 0 }}>{t('platformLabels.unsaved.hint')}</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
            <Button label={t('platformLabels.unsaved.keep')} kind="primary" onClick={() => modal.close()} />
            <Button
              label={t('platformLabels.unsaved.discard')}
              kind="danger"
              onClick={() => {
                modal.close();
                next();
              }}
            />
          </div>
        </div>
      ),
    });
  };
  const closeDesigner = () => leaveDesign(() => setDesignerComposer(null));

  const openDesignComposer = (spec?: LabelSpec) => {
    if (!designScopeId) {
      pushToast(t('platformLabels.labelsModule.selectATenantClient'), 'warn');
      return;
    }
    if (labelTypesQuery.isLoading) {
      pushToast(t('platformLabels.labelsModule.labelTypeLookupIs'), 'warn');
      return;
    }
    leaveDesign(() => {
      setDesignerComposer({ spec });
      setTab('designer');
    });
  };

  const openDraftComposer = (draft: LabelDesignDraft) => {
    if (!designScopeId) {
      pushToast(t('platformLabels.labelsModule.selectATenantClient2'), 'warn');
      return;
    }
    leaveDesign(() => {
      setDesignerComposer({ draft });
      setTab('designer');
    });
  };

  const requestRouteRunLabel = async () => {
    const targetId = selectedTarget?.id;
    if (!activeTenantId) {
      pushToast(t('platformLabels.labelsModule.selectAnActiveTenant'), 'warn');
      return;
    }
    if (!targetId) {
      pushToast(fill(t('platformLabels.labelsModule.noIsVisibleFor'), { value: String(labelTargetTypeName(t, targetLabelType).toLowerCase()) }), 'warn');
      return;
    }
    const labelType = targetLabelLabelType || targetLabelTypeOptions[0]?.value || targetLabelDefaultType;
    setTargetLabelError(null);
    try {
      const result = await requestTargetLabel.mutateAsync({
        organization_id: activeTenantId,
        target_type: targetLabelType,
        target_id: targetId,
        label_type: labelType,
        requested_source: 'console-v2-label-designer',
        job_purpose: 'primary',
      });
      setTargetLabelJobId(result.label_job_id);
      setStatusFilter('all');
      pushToast(fill(t('platformLabels.labelsModule.labelQueuedAndConfirmed'), { value: String(labelTargetTypeName(t, targetLabelType)) }), 'good');
    } catch (err) {
      void err;
      const message = t('platformLabels.labelsModule.targetRequestNotDone');
      setTargetLabelError(message);
      pushToast(message, 'danger', { durationMs: 15000 });
    }
  };

  const openLabelDownloadHandoff = async (
    args: { resource: 'label_jobs' | 'label_artifacts'; id: string; label: string },
  ) => {
    setDownloadHandoff({
      resource: args.resource,
      id: args.id,
      label: args.label,
      status: 'pending',
      message: t('platformLabels.labelsModule.preparingSecureLabelDownload'),
    });
    pushToast(t('platformLabels.labelsModule.preparingLabelArtifactDownload'), 'info', { durationMs: 8000 });
    try {
      const result = await resolve_resource_download_url_v1({
        resource: args.resource,
        id: args.id,
        expires_seconds: 900,
      });
      const opened = window.open(result.url, '_blank', 'noopener,noreferrer');
      setDownloadHandoff({
        resource: args.resource,
        id: args.id,
        label: args.label,
        status: 'ready',
        expiresAt: result.expires_at,
        opened: Boolean(opened),
        message: opened
          ? t('platformLabels.labelsModule.secureDownloadOpenedIn')
          : t('platformLabels.labelsModule.secureDownloadIsReady'),
      });
      if (opened) {
        pushToast(t('platformLabels.labelsModule.openingLabelArtifact'), 'good', { durationMs: 15000 });
        return;
      }
      pushToast(t('platformLabels.labelsModule.secureDownloadReadyBrowser'), 'warn', { durationMs: 15000 });
    } catch (err) {
      void err;
      const message = t('platformLabels.labelsModule.downloadNotReady');
      setDownloadHandoff({
        resource: args.resource,
        id: args.id,
        label: args.label,
        status: 'failed',
        message,
      });
      pushToast(message, 'danger', { durationMs: 15000 });
    }
  };

  const openPrintArtifact = async (job: LabelJob) => {
    if (!hasOpenablePrintArtifact(job)) {
      pushToast(t('platformLabels.labelsModule.theLabelIsNot'), 'warn');
      return;
    }
    await openLabelDownloadHandoff({
      resource: 'label_jobs',
      id: job.id,
      label: fill(t('platformLabels.labelsModule.printRequest'), { id: String(job.id) }),
    });
  };

  const renderDownloadHandoffReadback = (resource: LabelDownloadHandoff['resource']) => {
    if (!downloadHandoff || downloadHandoff.resource !== resource) return null;
    return (
      <div
        className="card"
        data-testid="label-download-handoff-readback"
        data-handoff-resource={resource}
        style={{ padding: '12px', marginBottom: '10px' }}
      >
        <div className="dt-toolbar">
          <span className="eyebrow">{t('platformLabels.labelsModule.downloadRequest')}</span>
          <Chip
            label={fill(t('platformLabels.labelsModule.status2'), { status: labelTokenName(t, 'statuses', downloadHandoff.status) })}
            size="xs"
            kind={downloadHandoff.status === 'ready' ? 'good' : downloadHandoff.status === 'failed' ? 'danger' : 'warn'}
          />
          <Chip label={downloadHandoff.resource === 'label_artifacts' ? t('platformLabels.labelsModule.savedLabel') : t('platformLabels.labelsModule.printRequest2')} size="xs" />
          <Chip label={fill(t('platformLabels.labelsModule.reference'), { id: String(downloadHandoff.id) })} size="xs" />
          <Chip
            label={downloadHandoff.status === 'ready' ? t('platformLabels.labelsModule.secureLinkReady') : t('platformLabels.labelsModule.secureLinkPending')}
            size="xs"
            kind={downloadHandoff.status === 'ready' ? 'good' : undefined}
          />
          {downloadHandoff.expiresAt ? (
            <Chip label={fill(t('platformLabels.labelsModule.expires'), { value: fmtDateTime(downloadHandoff.expiresAt, LABEL_DATE_TIME) })} size="xs" />
          ) : null}
          {typeof downloadHandoff.opened === 'boolean' ? (
            <Chip label={downloadHandoff.opened ? t('platformLabels.labelsModule.opened') : t('platformLabels.labelsModule.popUpBlocked')} size="xs" />
          ) : null}
        </div>
        <div className="mono" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
          {downloadHandoff.label}
        </div>
        {downloadHandoff.message ? (
          <p className="state__hint" style={{ marginTop: 6 }}>
            {downloadHandoff.message}
          </p>
        ) : null}
      </div>
    );
  };

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="labels"
          eyebrow={t('platformLabels.labelsModule.platform')}
          titleAccent={t('platformLabels.labelsModule.titleAccent')}
          titlePlain={t('platformLabels.labelsModule.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.LABELS_READ}
          hint={t('platformLabels.labelsModule.youDoNotHave')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="labels"
        eyebrow={t('platformLabels.labelsModule.platform')}
        titleAccent={t('platformLabels.labelsModule.titleAccent')}
        titlePlain={t('platformLabels.labelsModule.titlePlain')}
        // W38/W50 closure: header-level "Reprint (synthetic)" CTA stays
        // removed. Reprint runs only from selected print-queue rows and
        // resolves those jobs to canonical labels.id before calling
        // request_label_reprint.
        actions={[
          <Button
            key="new-design"
            label={t('platformLabels.labelsModule.newActiveLabelDesign')}
            iconName="plus"
            kind="primary"
            capability={CAP.LABEL_DESIGN_WRITE}
            disabled={!activeTenantId || !canWriteDesign || labelTypesQuery.isLoading}
            onClick={() => openDesignComposer()}
          />,
        ]}
      />

      <ToolTabs
        name="labels"
        ariaLabel={t('platformLabels.labelsModule.titleAccent')}
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'designer', label: t('platformLabels.tabs.designer') },
          { id: 'templates', label: t('platformLabels.tabs.templates'), count: directoryQuery.data ? specs.length : undefined },
          { id: 'queue', label: t('platformLabels.tabs.queue'), count: jobsQuery.data ? jobs.length : undefined },
          { id: 'targets', label: t('platformLabels.tabs.targets'), count: artifactsQuery.data ? recentTargetArtifacts.length : undefined },
        ]}
      />

      <ToolTabPanel name="labels" active={tab}>
      {/* Kept in the page while another tab is open, so an unsaved label is not lost. */}
      <div hidden={tab !== 'designer'}>
      <div data-testid="label-designer-workbench" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: '10px', padding: '10px 12px' }}>
      <div style={{ flex: '999 1 min(100%, 560px)', minWidth: 0 }}>
      <div className="card" style={{ padding: '12px', marginBottom: '10px' }}>
        <div className="dt-toolbar">
          <span className="eyebrow">{t('platformLabels.labelsModule.visualLabelDesigner')}</span>
          <Chip label={activeTenantId ? t('platformLabels.labelsModule.tenantScoped') : t('platformLabels.labelsModule.scopeRequired')} size="xs" kind={activeTenantId ? 'good' : 'warn'} />
          <Chip label={designScopeLabel} size="xs" kind={designScopeReady ? 'good' : 'warn'} />
          <Chip label={labelTypesQuery.isLoading ? t('platformLabels.labelsModule.loadingLabelTypes') : tCount('platformLabels.labelsModule.labelTypes', labelTypes.length)} size="xs" />
          <span className="dt-tb-spacer" />
          {designerComposer ? (
            <Chip label={t('platformLabels.labelsModule.designerOpen')} size="xs" kind="good" />
          ) : (
            <Button
              label={t('platformLabels.labelsModule.openLabelDesigner')}
              iconName="file"
              kind="primary"
              capability={CAP.LABEL_DESIGN_READ}
              disabled={!designScopeReady || !canReadDesign || labelTypesQuery.isLoading || designScopeLoading}
              onClick={() => openDesignComposer()}
            />
          )}
        </div>
        {canReadDesign && designerComposer && designScopeId ? (
          <div
            className="label-designer-studio"
            data-testid="label-designer-inline-studio"
          >
            <div className="dt-toolbar">
              <span className="eyebrow">
                {designerComposer.draft
                  ? fill(t('platformLabels.labelsModule.designerStudio'), { value: String(designerComposer.draft.draft_name ?? designerComposer.draft.label_type) })
                  : designerComposer.spec
                  ? fill(t('platformLabels.labelsModule.designerStudio'), { value: String(specDisplayName(designerComposer.spec)) })
                  : t('platformLabels.labelsModule.designerStudioActiveDesign')}
              </span>
              <Chip label={designScopeLabel} size="xs" kind="good" />
              <span className="dt-tb-spacer" />
              <Button
                label={t('platformLabels.labelsModule.closeDesigner')}
                iconName="x"
                kind="ghost"
                onClick={closeDesigner}
              />
            </div>
            <DeferredView load={loadLabelDesignComposer}>
              {({ LabelDesignComposer }) => (
                <LabelDesignComposer
                  key={`${designScopeType}:${designScopeId}:${designerComposer.draft?.id ?? designerComposer.spec?.id ?? 'active'}`}
                  baseSpec={designerComposer.spec}
                  initialDraft={designerComposer.draft}
                  scopeType={designScopeType}
                  scopeId={designScopeId}
                  scopeLabel={designScopeLabel}
                  labelTypes={labelTypes}
                  canWrite={canWriteDesign}
                  onClose={closeDesigner}
                  onUnsavedChange={reportUnsavedDesign}
                />
              )}
            </DeferredView>
          </div>
        ) : null}
      </div>
      <LabelDesignDraftsPanel
        scopeType={designScopeType}
        scopeId={designScopeId}
        canWrite={canWriteDesign}
        onEditDraft={openDraftComposer}
      />
      </div>
      <aside
        className="card"
        data-testid="label-designer-side"
        aria-label={t('platformLabels.tabs.side')}
        style={{ flex: '1 1 min(100%, 280px)', minWidth: 0, padding: '12px' }}
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor={`${fieldId}-publish-scope`} className="field__label">{t('platformLabels.labelsModule.publishScope')}</label>
            <select
              id={`${fieldId}-publish-scope`}
              aria-label={t('platformLabels.labelsModule.designPublishScope')}
              className="field"
              value={designScopeType}
              onChange={(event) => {
                const next = event.target.value as LabelDesignScopeType;
                leaveDesign(() => setDesignScopeType(next));
              }}
              disabled={!activeTenantId}
            >
              <option value="tenant">{t('platformLabels.labelDesign.scopes.tenant')}</option>
              <option value="client">{t('platformLabels.labelDesign.scopes.client')}</option>
              <option value="sender">{t('platformLabels.labelDesign.scopes.sender')}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-client-scope`} className="field__label">{t('platformLabels.labelsModule.clientScope')}</label>
            <select
              id={`${fieldId}-client-scope`}
              aria-label={t('platformLabels.labelsModule.clientLabelDesignScope')}
              className="field"
              value={selectedClientScopeId}
              onChange={(event) => {
                const next = event.target.value;
                leaveDesign(() => setDesignClientScopeId(next));
              }}
              disabled={!activeTenantId || designScopeType !== 'client' || clientScopeOptions.length === 0}
            >
              {clientScopeOptions.length === 0 ? (
                <option value="">{clientScopeQuery.isError ? t('states.error.title') : t('platformLabels.labelsModule.noClientsVisible')}</option>
              ) : clientScopeOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.sub ? `${option.label} - ${option.sub}` : option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-sender-scope`} className="field__label">{t('platformLabels.labelsModule.senderScope')}</label>
            <select
              id={`${fieldId}-sender-scope`}
              aria-label={t('platformLabels.labelsModule.senderLabelDesignScope')}
              className="field"
              value={selectedSenderScopeId}
              onChange={(event) => {
                const next = event.target.value;
                leaveDesign(() => setDesignSenderScopeId(next));
              }}
              disabled={!activeTenantId || designScopeType !== 'sender' || senderScopeOptions.length === 0}
            >
              {senderScopeOptions.length === 0 ? (
                <option value="">{senderScopeQuery.isError ? t('states.error.title') : t('platformLabels.labelsModule.noSendersVisible')}</option>
              ) : senderScopeOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.sub ? `${option.label} - ${option.sub}` : option.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        {designReadFailed ? (
          <StateView
            kind="error"
            onRetry={() => {
              if (labelTypesQuery.isError) void labelTypesQuery.refetch();
              if (designScopeQuery?.isError) void designScopeQuery.refetch();
            }}
          />
        ) : null}
        {designScopeReady ? (
          <LabelRendererReadinessCard
            readiness={rendererReadinessQuery.data ?? null}
            isLoading={rendererReadinessQuery.isLoading}
            isError={rendererReadinessQuery.isError}
            error={rendererReadinessQuery.error}
            onRetry={() => { void rendererReadinessQuery.refetch(); }}
            canRecordCertification={canWriteDesign}
            isRecordingCertification={recordPrinterCertification.isPending}
            onRecordCertification={async ({ evidenceReference, printerModel, testArtifactRef }) => {
              if (!designScopeId) return;
              try {
                const result = await recordPrinterCertification.mutateAsync({
                  scope_type: designScopeType,
                  scope_id: designScopeId,
                  evidence_reference: evidenceReference,
                  printer_model: printerModel,
                  test_artifact_ref: testArtifactRef,
                  result: 'passed',
                  change_reason: `Recorded printer certification evidence ${evidenceReference}`,
                });
                pushToast(
                  result.settings_version_id
                    ? fill(t('platformLabels.labelsModule.printerCertificationRecorded'), { settings_version_id: String(result.settings_version_id) })
                    : t('platformLabels.labelsModule.printerCertificationRecorded2'),
                  'good',
                  { durationMs: 15000 },
                );
              } catch (err) {
                pushToast((err as Error).message || t('platformLabels.labelsModule.printerCertificationRecordingFailed'), 'danger', { durationMs: 15000 });
              }
            }}
          />
        ) : null}
      </aside>
      </div>
      </div>

      {tab === 'targets' ? (
      <>
      <div className="card" data-testid="route-run-label-workbench" style={{ padding: '12px', marginBottom: '10px' }}>
        <div className="dt-toolbar">
          <span className="eyebrow">{t('platformLabels.labelsModule.targetLabelRequest')}</span>
          <Chip label={fill(t('platformLabels.labelsModule.target2'), { value: labelTargetTypeName(t, targetLabelType) })} size="xs" />
          <Chip
            label={targetLabelArtifact ? t('platformLabels.labelsModule.labelReady') : targetLabelJob ? t('platformLabels.labelsModule.printRequestQueued') : t('platformLabels.labelsModule.ready')}
            size="xs"
            kind={targetLabelArtifact ? 'good' : targetLabelJob ? 'warn' : undefined}
          />
          <span className="dt-tb-spacer" />
          <Button
            label={t('platformLabels.labelsModule.generateTargetLabel')}
            iconName="plus"
            kind="primary"
            capability={CAP.LABELS_REPRINT}
            disabled={!activeTenantId || !selectedTarget || requestTargetLabel.isPending}
            onClick={() => { void requestRouteRunLabel(); }}
          />
        </div>
        <div className="form-grid form-grid--3" style={{ marginTop: '10px' }}>
          <div className="field">
            <label htmlFor={`${fieldId}-target-type`} className="field__label">{t('platformLabels.labelsModule.targetType')}</label>
            <select
              id={`${fieldId}-target-type`}
              aria-label={t('platformLabels.labelsModule.labelTargetType')}
              className="field"
              value={targetLabelType}
              onChange={(event) => {
                const nextType = event.target.value as TargetLabelTargetType;
                setTargetLabelType(nextType);
                setTargetLabelLabelType(defaultLabelTypeForTarget(nextType));
                setTargetLabelError(null);
                setTargetLabelJobId(null);
              }}
              disabled={!activeTenantId || requestTargetLabel.isPending}
            >
              <option value="route_run">{labelTargetTypeName(t, 'route_run')}</option>
              <option value="warehouse_transfer">{labelTargetTypeName(t, 'warehouse_transfer')}</option>
              <option value="handling_unit">{labelTargetTypeName(t, 'handling_unit')}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-field`} className="field__label">{labelTargetTypeName(t, targetLabelType)}</label>
            <select
              id={`${fieldId}-field`}
              aria-label={t('platformLabels.labelsModule.labelTarget')}
              className="field"
              value={selectedTarget?.id ?? ''}
              onChange={(event) => {
                if (targetLabelType === 'warehouse_transfer') setSelectedWarehouseTransferId(event.target.value);
                else if (targetLabelType === 'handling_unit') setSelectedHandlingUnitId(event.target.value);
                else setSelectedRouteRunId(event.target.value);
                setTargetLabelError(null);
                setTargetLabelJobId(null);
              }}
              disabled={!activeTenantId || targetLabelOptions.length === 0 || requestTargetLabel.isPending}
            >
              {targetLabelOptions.length === 0 ? (
                <option value="">{targetQuery.isError ? t('states.error.title') : fill(t('platformLabels.labelsModule.noTargetsVisible'), { value: String(labelTargetTypeName(t, targetLabelType).toLowerCase()) })}</option>
              ) : targetLabelOptions.map((option) => (
                <option key={`${option.type}:${option.id}`} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-label-type`} className="field__label">{t('platformLabels.labelsModule.labelType')}</label>
            <select
              id={`${fieldId}-label-type`}
              aria-label={t('platformLabels.labelsModule.targetLabelType')}
              className="field"
              value={targetLabelLabelType}
              onChange={(event) => setTargetLabelLabelType(event.target.value)}
              disabled={targetLabelTypeOptions.length === 0 || requestTargetLabel.isPending}
            >
              {(targetLabelTypeOptions.length ? targetLabelTypeOptions : [{ value: targetLabelDefaultType, label: labelTargetTypeName(t, targetLabelType) }]).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field__label">{t('platformLabels.labelsModule.requestDetails')}</label>
            <div style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px', minHeight: '68px' }}>
              {targetLabelJob ? (
                <div style={{ display: 'grid', gap: 4 }}>
                  <span className="mono">{fill(t('platformLabels.labelsModule.printRequest'), { id: String(targetLabelJob.id) })}</span>
                  <span className="mono">{fill(t('platformLabels.labelsModule.target3'), { value: labelJobTargetId(targetLabelJob) ?? labelTokenName(t, 'statuses', 'pending') })}</span>
                  <span className="mono">{fill(t('platformLabels.labelsModule.status3'), { value: labelTokenName(t, 'statuses', targetLabelJob.status ?? 'pending') })}</span>
                  <span className="mono">{fill(t('platformLabels.labelsModule.savedLabel2'), { value: targetLabelArtifact?.id ?? labelTokenName(t, 'statuses', 'pending') })}</span>
                  {nonEmptyString(labelJobMetadata(targetLabelJob).source_label_artifact_id) ? (
                    <span className="mono">{fill(t('platformLabels.labelsModule.previousSavedLabel'), { value: String(nonEmptyString(labelJobMetadata(targetLabelJob).source_label_artifact_id)) })}</span>
                  ) : null}
                </div>
              ) : (
                <span className="mono">
                  {routeRunsQuery.isLoading || warehouseTransfersQuery.isLoading || handlingUnitsQuery.isLoading
                    ? t('platformLabels.labelsModule.loadingTargets')
                    : t('platformLabels.labelsModule.noRequestQueued')}
                </span>
              )}
            </div>
          </div>
        </div>
        {targetLabelError ? (
          <StateView kind="error" title={t('platformLabels.labelsModule.targetLabelRequestFailed')} hint={targetLabelError} />
        ) : null}
        {targetQuery.isError ? (
          <StateView kind="error" onRetry={() => { void targetQuery.refetch(); }} />
        ) : null}
        {artifactsQuery.isError ? (
          <StateView
            kind="error"
            title={t('platformLabels.labelsModule.targetLabelFilesDid')}
            hint={t('platformLabels.labelsModule.theLabelFileList')}
            onRetry={() => { void artifactsQuery.refetch(); }}
          />
        ) : null}
      </div>

      <div className="section-eyebrow">{t('platformLabels.labelsModule.targetLabelArtifacts')}</div>
      {renderDownloadHandoffReadback('label_artifacts')}
      {artifactsQuery.isLoading ? (
        <StateView kind="loading" />
      ) : artifactsQuery.isError ? null : recentTargetArtifacts.length === 0 ? (
        <StateView
          kind="empty"
          title={t('platformLabels.labelsModule.noTargetLabelArtifacts')}
          hint={t('platformLabels.labelsModule.awaitingRendererCompletion')}
        />
      ) : (
        <div
          data-testid="target-label-artifacts-readback"
          style={{
            display: 'grid',
            gap: 8,
            marginBottom: 10,
          }}
        >
          {recentTargetArtifacts.slice(0, 8).map((artifact) => (
            <div
              key={artifact.id}
              className="card"
              style={{
                display: 'grid',
                gap: 8,
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                alignItems: 'center',
                padding: 12,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="field__label">{t('platformLabels.labelsModule.savedLabel')}</div>
                <div className="mono" style={{ overflowWrap: 'anywhere' }}>{artifact.id}</div>
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="field__label">{t('platformLabels.labelsModule.target')}</div>
                <div className="mono" style={{ overflowWrap: 'anywhere' }}>
                  {`${labelTargetTypeName(t, nonEmptyString(artifact.target_type) ?? 'target')} ${nonEmptyString(artifact.target_id) ?? labelTokenName(t, 'statuses', 'pending')}`}
                </div>
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="field__label">{t('platformLabels.labelsModule.sourcePrintRequest')}</div>
                <div className="mono" style={{ overflowWrap: 'anywhere' }}>
                  {nonEmptyString(artifact.source_label_job_id) ?? t('platformLabels.labelsModule.pending')}
                </div>
              </div>
              <Button
                label={t('platformLabels.labelsModule.openLabel')}
                iconName="external-link"
                kind="ghost"
                capability={CAP.LABELS_DOWNLOAD}
                disabled={!nonEmptyString(artifact.file_url)}
                onClick={() => {
                  void openLabelDownloadHandoff({
                    resource: 'label_artifacts',
                    id: artifact.id,
                    label: fill(t('platformLabels.labelsModule.target3'), { value: nonEmptyString(artifact.target_id) ?? labelTokenName(t, 'statuses', 'pending') }),
                  });
                }}
              />
              <Button
                label={t('platformLabels.labelsModule.reprintLabel')}
                iconName="refresh"
                kind="primary"
                capability={CAP.LABELS_REPRINT}
                disabled={!nonEmptyString(artifact.file_url)}
                onClick={() => openTargetArtifactReprint(artifact)}
              />
            </div>
          ))}
        </div>
      )}
      </>
      ) : null}

      {tab === 'templates' ? (
      <>
      {directoryQuery.isLoading ? (
        <StateView kind="loading" />
      ) : directoryQuery.isError ? (
        <StateView
          kind="error"
          title={t('platformLabels.labelsModule.labelTemplateDirectoryDid')}
          hint={t('platformLabels.labelsModule.theTemplateDirectoryCould')}
          onRetry={() => { void directoryQuery.refetch(); }}
        />
      ) : (
        <DataTable<LabelSpec>
          columns={SPEC_COLUMNS}
          rows={specs}
          viewKey="label_template_directory"
          entityKind="label_template_directory"
          onRowClick={openSpecDrawer}
          rowActions={[
            {
              label: t('platformLabels.labelsModule.publishNewActiveDesign'),
              icon: 'plus',
              kind: 'primary',
              capability: CAP.LABEL_DESIGN_WRITE,
              onClick: (row) => openDesignComposer(row),
            },
          ]}
        />
      )}
      </>
      ) : null}

      {tab === 'queue' ? (
      <>
      {renderDownloadHandoffReadback('label_jobs')}
      {statusFilters.length <= 1 ? (
        <StateView
          kind="error"
          hint={t('platformLabels.labelsModule.printStatusOptionsAre')}
        />
      ) : (
        <div className="dt-toolbar">
          <span className="eyebrow">{t('platformLabels.labelsModule.status')}</span>
          {statusFilters.map((f) => (
            <button
              key={f}
              type="button"
              className={`dt-tb-view-tab ${statusFilter === f ? 'is-active' : ''}`}
              onClick={() => setStatusFilter(f)}
              data-testid={`labels-status-${f}`}
            >
              {labelTokenName(t, 'statuses', f)}
            </button>
          ))}
          <span className="dt-tb-spacer" />
          <span className="dt-tb-count mono">{`${fmtNumber(filteredJobs.length)}/${fmtNumber(jobs.length)}`}</span>
        </div>
      )}
      {jobsQuery.isLoading ? (
        <StateView kind="loading" />
      ) : jobsQuery.isError ? (
        <StateView
          kind="error"
          title={t('platformLabels.labelsModule.printQueueDidNot')}
          hint={t('platformLabels.labelsModule.thePrintQueueCould')}
          onRetry={() => { void jobsQuery.refetch(); }}
        />
      ) : (
        <>
        {labelsQuery.isError ? (
          <StateView
            kind="error"
            title={t('platformLabels.labelsModule.shipmentLabelsDidNot')}
            hint={t('platformLabels.labelsModule.reprintActionsRequireActive')}
            onRetry={() => { void labelsQuery.refetch(); }}
          />
        ) : null}
        {latestOpenablePrintJob ? (
          <div
            className="card"
            data-testid="label-print-handoff-latest-job"
            style={{ padding: '12px', marginBottom: '10px' }}
          >
            <div className="dt-toolbar">
              <span className="eyebrow">{t('platformLabels.labelsModule.latestCompletedLabel')}</span>
              <Chip label={fill(t('platformLabels.labelsModule.printRequest'), { id: String(latestOpenablePrintJob.id) })} size="xs" kind="good" />
              <Chip label={fill(t('platformLabels.labelsModule.status3'), { value: labelTokenName(t, 'statuses', latestOpenablePrintJob.status ?? 'completed') })} size="xs" />
              <Chip label={labelJobTargetSummary(latestOpenablePrintJob, t)} size="xs" />
              <span className="dt-tb-spacer" />
              <Button
                label={t('platformLabels.labelsModule.openLabel')}
                iconName="external-link"
                kind="ghost"
                capability={CAP.LABELS_DOWNLOAD}
                disabled={!hasOpenablePrintArtifact(latestOpenablePrintJob)}
                onClick={() => { void openPrintArtifact(latestOpenablePrintJob); }}
              />
            </div>
          </div>
        ) : null}
        {latestFailedPrintJob ? (
          <div
            className="card"
            data-testid="label-print-failure-readback"
            data-label-job-id={latestFailedPrintJob.id}
            data-label-job-status={latestFailedPrintJob.status ?? ''}
            data-label-job-error={labelJobFailureReason(latestFailedPrintJob) ?? ''}
            style={{ padding: '12px', marginBottom: '10px' }}
          >
            <div className="dt-toolbar">
              <span className="eyebrow">{t('platformLabels.labelsModule.latestLabelFailure')}</span>
              <Chip label={fill(t('platformLabels.labelsModule.printRequest'), { id: String(latestFailedPrintJob.id) })} size="xs" kind="danger" />
              <Chip label={fill(t('platformLabels.labelsModule.status3'), { value: labelTokenName(t, 'statuses', latestFailedPrintJob.status ?? 'unknown') })} size="xs" />
              {latestFailedPrintAttempts ? (
                <Chip label={fill(t('platformLabels.labelsModule.attempts'), { value: latestFailedPrintAttempts })} size="xs" kind="warn" />
              ) : null}
              <Chip label={labelJobTargetSummary(latestFailedPrintJob, t)} size="xs" />
            </div>
            <div className="mono" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
              {labelJobFailureReason(latestFailedPrintJob)}
            </div>
            {latestFailedPrintJob.scheduled_at ? (
              <p className="state__hint" style={{ marginTop: 6 }}>
                {fill(t('platformLabels.labelsModule.nextRetryIsScheduled'), { value: fmtDateTime(latestFailedPrintJob.scheduled_at, LABEL_DATE_TIME) })}
              </p>
            ) : null}
          </div>
        ) : null}
        {latestReprintBlockedJob ? (
          <div
            className="card"
            data-testid="label-reprint-blocked-readback"
            data-label-job-id={latestReprintBlockedJob.id}
            data-label-job-target={labelJobTargetSummary(latestReprintBlockedJob, t)}
            data-label-reprint-blocked-reason={labelReprintDisabledReason(latestReprintBlockedJob, labels, t) ?? ''}
            style={{ padding: '12px', marginBottom: '10px' }}
          >
            <div className="dt-toolbar">
              <span className="eyebrow">{t('platformLabels.labelsModule.latestBlockedReprint')}</span>
              <Chip label={fill(t('platformLabels.labelsModule.printRequest'), { id: String(latestReprintBlockedJob.id) })} size="xs" kind="warn" />
              <Chip label={fill(t('platformLabels.labelsModule.status3'), { value: labelTokenName(t, 'statuses', latestReprintBlockedJob.status ?? 'unknown') })} size="xs" />
              <Chip label={labelJobTargetSummary(latestReprintBlockedJob, t)} size="xs" />
            </div>
            <div className="mono" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
              {labelReprintDisabledReason(latestReprintBlockedJob, labels, t)}
            </div>
            <p className="state__hint" style={{ marginTop: 6 }}>
              {t('platformLabels.labelsModule.reprintStaysDisabledUntil')}
            </p>
          </div>
        ) : null}
        <DataTable<LabelJob>
          columns={JOB_COLUMNS}
          rows={filteredJobs}
          viewKey="label_jobs"
          entityKind="label_jobs"
          rowActions={[
            {
              label: t('platformLabels.labelsModule.openLabel'),
              icon: 'external-link',
              kind: 'ghost',
              capability: CAP.LABELS_DOWNLOAD,
              disabled: (row) => !hasOpenablePrintArtifact(row),
              disabledReason: 'Saved label is not completed or missing its download link',
              onClick: (row) => { void openPrintArtifact(row); },
            },
            {
              label: t('platformLabels.labelsModule.reprint'),
              icon: 'refresh',
              kind: 'primary',
              capability: CAP.LABELS_REPRINT,
              disabled: (row) => Boolean(labelReprintDisabledReason(row, labels)),
              disabledReason: (row) => labelReprintDisabledReason(row, labels, t) ?? t('platformLabels.reprint.needsShipment'),
              onClick: (r) => openReprint([r]),
            },
          ]}
          bulkActions={[
            {
              label: t('platformLabels.labelsModule.reprint'),
              icon: 'refresh',
              kind: 'primary',
              capability: CAP.LABELS_REPRINT,
              disabled: (rows) => rows.every((row) => !resolveLabelReprintTarget(row, labels)),
              disabledReason: (rows) => {
                const firstBlocked = rows.map((row) => labelReprintDisabledReason(row, labels, t)).find(Boolean);
                return firstBlocked ?? 'Select at least one job with an active shipment label';
              },
              onClick: openReprint,
            },
          ]}
        />
        </>
      )}
      </>
      ) : null}
      </ToolTabPanel>

      {drawer.node}
      {modal.node}
    </div>
  );
}
