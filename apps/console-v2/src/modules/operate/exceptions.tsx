// exceptions.tsx — TS/React port of demo-v2/assets/js/modules/op-exceptions.js
// NDR resolution canonical seam (AGENTS.md line 38).
// Backed by tasks (task_type='dispatch_exception_review') +
//   ui_execute_dispatch_exception_resolution_v1 (preview/apply) +
//   preview_dispatch_exception_resolution_v1 + ndr_policy.
//
// CLAIM C hardening sweep:
//   • removed synthetic Attempts + Comms tabs (fabricated rows breached
//     "no synthetic data" rule; replaced with task_events-derived Attempts)
//   • removed orphan Notes textarea (no save handler)
//   • removed duplicate top "Bulk reschedule" button (DataTable bulk covers it)
//   • wired Escalate button to transition_task_v1
//   • per-row Apply now uses the chip-selected resolution from drawer state,
//     and is hidden if the row's allowed_actions does not include 'reschedule'
//   • added relative SLA countdown chip to each row (Linear/Stripe pattern)
//   • bulk dry-run now opens a summary modal with per-row results
//     (ShipStation pattern), then a single Confirm to apply

import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { CapabilityLock } from '@/components/CapabilityLock';
import { Chip } from '@/components/Chip';
import { ScopePill } from '@/components/ScopePill';
import { PageHeader } from '@/components/PageHeader';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Icon } from '@/components/Icon';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { RelatedRail, type RelatedTab } from '@/components/RelatedRail';
import { StateView } from '@/components/StateView';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import {
  useTasks,
  useTransitionTask,
  useDispatchExceptionResolution,
  useCompleteResourceList,
  useResolveSettings,
  useNdrBranchNextAction,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { lookupRow } from '@/lib/api';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { openShipmentContextDrawer } from '@/modules/operate/shipment-drawer';
import { decisionScopeName } from '@/lib/decision-labels';
import { humanizeToken, isInternalId } from '@/lib/display-text';
import { compactReference, compactReferenceToken } from './shipment-display';
import { recommendationLabel } from './recovery-labels';
import { ExceptionQueueTabs, isSortQueue, isTaskQueue, useExceptionQueue, type ExceptionQueue } from './exception-queue-tabs';
import { useClaimExceptionTasks, useExceptionQueueTasks } from '@/lib/exception-queue-queries';
import './exceptions.css';
import { HOUR_MINUTE, NUMERIC_DATE_TIME, englishT, fill, useI18n, useT, useTCount, type Translate } from '@/lib/i18n';

// Wave 6 schema-drift remediation (OPERATIONS Section 4):
// FE TaskRow annotated against canonical `public.tasks` (registry projection
// at supabase/migrations/202602041430_ui_read_registry_tasks_v1.sql:16-53).
// See __audit__/SCHEMA-DRIFT/OPERATIONS.md §4.
const EXCEPTIONS_LEGACY_COLUMN_KEYS: Record<string, string> = {
  task_id: 'id',
};

interface TaskRow extends Record<string, unknown> {
  id: string;                       // SSOT: tasks.id
  reference?: string | null;        // SSOT: api.tasks_controls_v1.reference
  task_id?: string;
  task_type: string;                // SSOT: tasks.task_type_id (FK to task_types); registry projection NOT yet exposing task_type_key (deferred — paired registry projection task)
  subject?: string;                 // SSOT: api.tasks_controls_v1.subject
  dispatch_exception_reason?: string | null; // SSOT: api.tasks_controls_v1.dispatch_exception_reason
  attempt_count?: number;           // SSOT: REMOVE — projection (compute via task_events)
  sla_due_at: string;               // SSOT: tasks.sla_due_at (W14-3 rename applied)
  status: string;                   // SSOT: tasks.status
  shipment_id?: string;             // SSOT: tasks.resource_id (when resource_type='shipment') — RENAME deferred W7
  allowed_actions?: string[];       // SSOT: api.tasks_controls_v1.allowed_actions
  evidence_required?: boolean;      // SSOT: api.tasks_controls_v1.evidence_required
  metadata?: Record<string, unknown> | null; // SSOT: tasks.metadata jsonb (carries dispatch_exception_reason)
}

interface ExceptionActionButtonProps {
  label: ReactNode;
  iconName?: string;
  kind?: 'primary' | 'ghost' | 'danger';
  disabled?: boolean;
  title?: string;
  size?: 'sm' | 'md';
  canWrite: boolean;
  onClick: () => void;
}

function ExceptionActionButton({
  label,
  iconName,
  kind = 'ghost',
  disabled,
  title,
  size = 'md',
  canWrite,
  onClick,
}: ExceptionActionButtonProps) {
  const t = useT();
  const isDisabled = !!disabled || !canWrite;
  const classes = ['btn', kind ? `btn--${kind}` : '', size === 'sm' ? 'btn--sm' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type="button"
      className={classes}
      disabled={isDisabled}
      aria-disabled={isDisabled || undefined}
      title={!canWrite ? t('exceptions.requiresTasksWrite') : title}
      onClick={() => {
        if (isDisabled) return;
        onClick();
      }}
    >
      {iconName ? <Icon name={iconName} size={12} /> : null}
      <span>{label}</span>
      {!canWrite ? <CapabilityLock capability={CAP.TASKS_WRITE} /> : null}
    </button>
  );
}

/** The number people quote; a task without one shows a short reference, never the full id. */
function taskReference(task: Pick<TaskRow, 'id' | 'reference' | 'task_id'>, t: Translate): string {
  const text = task.reference ?? task.task_id ?? task.id;
  return isInternalId(text) ? compactReferenceToken(text, t('exceptions.columns.task'), t) : text;
}

function shipmentReference(id: unknown, t: Translate): string {
  return isInternalId(id) ? compactReferenceToken(id, t('exceptions.columns.shipment'), t) : String(id || '—');
}

export type ExceptionSlaFilter = 'all' | 'overdue' | 'due_soon';

export function parseExceptionSlaFilter(raw: string | null | undefined): ExceptionSlaFilter {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'overdue' || normalized === 'due_soon' || normalized === 'all') {
    return normalized;
  }
  return 'all';
}

export function classifySlaTone(
  iso: string | null | undefined,
  warnMinutesBeforeBreach: number | undefined,
  nowMs: number = Date.now(),
): 'good' | 'warn' | 'danger' | null {
  if (!iso) return null;
  const dueMs = new Date(iso).getTime();
  if (!Number.isFinite(dueMs)) return null;
  const ms = dueMs - nowMs;
  if (ms < 0) return 'danger';
  if (warnMinutesBeforeBreach == null) return null;
  const warnMs = warnMinutesBeforeBreach * 60_000;
  return ms < warnMs ? 'warn' : 'good';
}

function parseDueTimeMs(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

export function sortTasksBySlaDueAsc<T extends { sla_due_at?: string | null }>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({ row, index, dueMs: parseDueTimeMs(row.sla_due_at) }))
    .sort((a, b) => (a.dueMs !== b.dueMs ? a.dueMs - b.dueMs : a.index - b.index))
    .map((entry) => entry.row);
}

// Local helpers (no shared primitive churn). Mirrors the relative-time
// formatter pattern already used by workflows/review-queue.tsx.
//
// AGENTS.md §2 (ZERO HARDCODING) + §3 (ROW-DRIVEN): the warn-window
// boundary is sourced from canonical `task_sla_thresholds.sla_warn_minutes_before_breach`
// (W30 policy seed); callers pass the resolved threshold so a single
// row mutation flips the chip behavior across every consumer.
function formatSlaCountdown(
  iso: string,
  warnMinutesBeforeBreach: number,
  t: Translate = englishT,
  nowMs: number = Date.now(),
): { label: string; tone: 'good' | 'warn' | 'danger' } {
  const tone = classifySlaTone(iso, warnMinutesBeforeBreach, nowMs) ?? 'good';
  const ms = new Date(iso).getTime() - nowMs;
  if (tone === 'danger') {
    const m = Math.max(1, Math.floor(-ms / 60000));
    return { label: fill(t('exceptions.sla.overdue'), { n: m }), tone };
  }
  if (tone === 'warn') return { label: fill(t('exceptions.sla.inMinutes'), { n: Math.floor(ms / 60000) }), tone };
  if (ms < 3_600_000) return { label: fill(t('exceptions.sla.inMinutes'), { n: Math.floor(ms / 60000) }), tone };
  if (ms < 86_400_000) return { label: fill(t('exceptions.sla.inHours'), { n: Math.floor(ms / 3_600_000) }), tone };
  return { label: fill(t('exceptions.sla.inDays'), { n: Math.floor(ms / 86_400_000) }), tone };
}

type FmtNumber = (value: number, options?: Intl.NumberFormatOptions) => string;

/** "20 min late", "5 hr late", "3 days late": the unit a person would say. Null while the task is on time. */
export function lateLabel(iso: string, fmtNumber: FmtNumber, t: Translate = englishT, nowMs: number = Date.now()): string | null {
  const minutes = Math.floor((nowMs - new Date(iso).getTime()) / 60_000);
  if (!(nowMs > new Date(iso).getTime())) return null;
  const [value, unit] =
    minutes < 60 ? [Math.max(1, minutes), 'minute'] : minutes < 48 * 60 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return fill(t('exceptions.sla.late'), {
    time: fmtNumber(value as number, { style: 'unit', unit: unit as string, unitDisplay: 'short' }),
  });
}

/** How long is left or how late it is, as a chip. Shared by the queue and the task panel. */
function DueChip({ iso, warnMinutes }: { iso: string; warnMinutes: number }) {
  const { t, fmtNumber } = useI18n();
  const { label, tone } = formatSlaCountdown(iso, warnMinutes, t);
  return <Chip size="xs" kind={tone} label={lateLabel(iso, fmtNumber, t) ?? label} />;
}

interface BulkSummaryRow extends Record<string, unknown> {
  task_id: string;
  shipment_id?: string;
  outcome: 'ok' | 'blocked' | 'error';
  reason?: string;
}

interface ExceptionResolutionReadback {
  taskId: string;
  taskLabel: string;
  subject: string;
  action: string;
  rpc: string;
  canonicalEntrypoint: string;
  settingsResolutionId: string;
  applyStatus: string;
  taskEventId: string;
  workflowRunId: string;
  shipmentActionId: string;
  rowStatus: string;
  queueCount: number;
  rowVisible: boolean;
}

interface ExceptionResolutionPreviewReadback {
  taskLabel: string;
  action: string;
  canonicalEntrypoint: string;
  settingsResolutionId: string;
  policy: string;
  applyStatus: string;
  resultCount: number;
}

// W81-Operate (Cycle F-R-21 P1) closure — `next_status` for transition
// payloads resolves through canonical `task_action_kind.next_status` /
// `task_action_kind.metadata.next_status` SSOT instead of inline
// `'escalated'` literals. Mirrors the W79 pattern in amend-cancel.tsx.
// Adding/renaming a terminal status (e.g., a future `paused` action) is a
// single seed update. Strict no-fallback: if the canonical row is missing
// `next_status`, the empty string surfaces as a loud RPC error instead
// of silently masking the gap. AGENTS.md §2 (ZERO HARDCODING) + §4 (SSOT)
// + §6 (row-driven by configuration).
function taskActionNextStatus(kind: string): string {
  const row = lookupRow('task_action_kind', kind) as
    | { next_status?: string; metadata?: { next_status?: string } }
    | null;
  return row?.next_status ?? row?.metadata?.next_status ?? '';
}

const NDR_RETURN_TO_BRANCH_ACTION = 'hold_at_branch';

function ndrActionLabel(action: string, t: Translate = englishT): string {
  if (action === NDR_RETURN_TO_BRANCH_ACTION) return t('exceptions.returnToBranch');
  const row = lookupRow('ndr_action', action) as { label?: string } | null;
  return row?.label ?? recommendationLabel(action, t, action.replace(/_/g, ' '));
}

/** Open and without an owner; `assigned_to` missing altogether means the read did not say. */
function isUnowned(task: TaskRow): boolean {
  return task.assigned_to === null && !['completed', 'canceled', 'cancelled', 'exception'].includes(task.status);
}

// CLAIM-OPERATIONS-WIRING (Phase C1) — recommendation chip per task row.
// Reads through the canonical `resolve_ndr_branch_next_action_v1` RPC
// (supabase/migrations/202604101380_b09_return_to_branch_intake_visibility_replay_v1.sql:271)
// so the operator sees the policy-resolved next action without leaving the
// queue. Falls back to a `(metadata missing)` chip when the row carries no
// canonical `tasks.metadata.dispatch_exception_reason` so operators see
// the gap rather than a silent neutral default.
//
// W54-C closure — subject-substring inference removed. The previous
// inline switch hardcoded a brittle keyword → reason mapping that would
// silently misroute when the operator/portal subject text drifted. We
// now read the canonical `dispatch_exception_reason` directly,
// and the chip tone resolves via the canonical `ndr_branch_next_action`
// lookup_values metadata.tone (NO inline ternary).
function RecommendedChip({ task }: { task: TaskRow }) {
  const t = useT();
  const { scope } = useIdentity();
  const meta = (task.metadata ?? {}) as { dispatch_exception_reason?: string };
  const reason = task.dispatch_exception_reason ?? meta.dispatch_exception_reason ?? null;
  const orgId = scope.tenant?.id ?? null;
  const { data, isLoading } = useNdrBranchNextAction(
    {
      organization_id: orgId,
      dispatch_exception_reason: reason,
      task_type_key: task.task_type,
      allowed_ndr_actions: task.allowed_actions ?? null,
    },
    !!orgId && !!reason,
  );
  if (!reason) {
    return <Chip size="xs" kind="warn" label={t('exceptions.metadataMissing')} />;
  }
  if (!orgId) {
    return <span className="state__hint" style={{ fontSize: '11px' }}>—</span>;
  }
  if (isLoading || !data) {
    return <span className="state__hint" style={{ fontSize: '11px' }}>{t('exceptions.resolving')}</span>;
  }
  const row = lookupRow('ndr_branch_next_action', data) as { tone?: string; label?: string } | null;
  const tone = (row?.tone as 'good' | 'warn' | 'danger' | 'info' | undefined) ?? 'danger';
  return <Chip size="xs" kind={tone} label={recommendationLabel(data, t)} />;
}

const SortExceptions = lazy(() => import('./sort-exceptions').then((m) => ({ default: m.SortExceptions })));

export function ExceptionsModule() {
  const queue = useExceptionQueue();
  if (!isSortQueue(queue)) return <TaskExceptions queue={queue} />;
  return (
    <Suspense fallback={<StateView kind="loading" />}>
      <SortExceptions queue={queue} />
    </Suspense>
  );
}

function TaskExceptions({ queue }: { queue: ExceptionQueue }) {
  const fieldId = useId();
  const t = useT();
  const tCount = useTCount();
  const { dir, fmtDateTime, fmtNumber, fmtTime } = useI18n();
  const { scope } = useIdentity();
  const router = useRouter({ warn: false });
  const canReadShipments = useCapability(CAP.SHIPMENTS_READ);
  const canReadTasks = useCapability(CAP.TASKS_READ);
  const taskQueue = isTaskQueue(queue) ? queue : null;
  const readCapability = taskQueue ? CAP.TASKS_READ : CAP.SHIPMENTS_READ;
  const canRead = taskQueue ? canReadTasks : canReadShipments;
  const canWriteTasks = useCapability(CAP.TASKS_WRITE);
  const drawer = useDrawer();
  const modal = useModal();
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);
  const transition = useTransitionTask();
  const resolveExc = useDispatchExceptionResolution();
  const tasksQuery = useTasks({ task_type: 'dispatch_exception_review' }, readQueryOptions);
  const { data: tasksData, isLoading: tasksLoading } = tasksQuery;
  const queueQuery = useExceptionQueueTasks(taskQueue ?? 'unassigned_exceptions', canReadTasks && taskQueue !== null);
  const listQuery = taskQueue ? queueQuery : tasksQuery;
  const claim = useClaimExceptionTasks();
  const [resolutionReadback, setResolutionReadback] = useState<ExceptionResolutionReadback | null>(null);
  // AGENTS.md §2/§3: SLA-warn boundary resolves strictly from canonical
  // `task_sla_thresholds.sla_warn_minutes_before_breach` (W30 policy seed).
  const slaPolicy = useResolveSettings('task_sla_thresholds', undefined, readQueryOptions);
  const slaWarnMinutes = (slaPolicy.data?.value as { sla_warn_minutes_before_breach?: number } | undefined)?.sla_warn_minutes_before_breach;

  const tasks = (tasksData ?? []) as TaskRow[];
  const openedFocusRef = useRef<string | null>(null);

  const columns: Array<DataTableColumn<TaskRow>> = useMemo(
    () => [
      {
        key: 'id',
        label: t('exceptions.columns.task'),
        mono: true,
        sortable: true,
        render: (_raw, row) => taskReference(row, t),
      },
      { key: 'subject', label: t('exceptions.columns.subject'), sortable: true, filterable: true },
      { key: 'attempt_count', label: t('exceptions.columns.attempts'), align: 'right', sortable: true, type: 'number' },
      {
        key: 'sla_due_at',
        label: t('exceptions.columns.sla'),
        sortable: true,
        // Render the absolute timestamp + a relative countdown chip so operators
        // can scan urgency without doing the math. Datatype stays datetime so
        // sort works correctly.
        render: (raw) => {
          const iso = String(raw ?? '');
          if (!iso) return <span className="state__hint">—</span>;
          if (slaWarnMinutes == null) {
            return <span className="state__hint" title={t('exceptions.sla.unavailable')}>—</span>;
          }
          return (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
                {fmtTime(iso, HOUR_MINUTE)}
              </span>
              <DueChip iso={iso} warnMinutes={slaWarnMinutes} />
            </span>
          );
        },
      },
      // CLAIM-OPERATIONS-WIRING (Phase C1) — render a "Recommended" chip
      // sourced from the canonical resolve_ndr_branch_next_action_v1 RPC
      // (per __audit__/CROSSWALK/OPERATIONS.md gap row). The chip shows the
      // operator the policy-resolved next action so they don't have to guess.
      {
        key: 'recommended',
        phone: 'more',
        label: t('exceptions.columns.recommended'),
        sortable: false,
        filterable: false,
        render: (_raw, row) => <RecommendedChip task={row} />,
      },
      { key: 'status', label: t('exceptions.columns.status'), lookup: 'task_status', sortable: true, filterable: true, editable: true },
    ],
    [fmtTime, slaWarnMinutes, t],
  );

  function openShipmentContext(shipmentId: string) {
    openShipmentContextDrawer(drawer, shipmentId);
  }

  async function recordExceptionResolutionReadback(
    task: TaskRow,
    action: string,
    result: unknown,
  ): Promise<ExceptionResolutionReadback> {
    const refreshed = await tasksQuery.refetch();
    const nextTasks = (refreshed.data ?? []) as TaskRow[];
    const refreshedTask = nextTasks.find((candidate) => candidate.id === task.id);
    const rec = result as {
      canonical_entrypoint?: string;
      settings_resolution_id?: string;
      apply_status?: string;
      results?: Array<Record<string, unknown>>;
    };
    const firstResult = rec.results?.[0] ?? {};
    const readback: ExceptionResolutionReadback = {
      taskId: task.id,
      taskLabel: taskReference(task, t),
      subject: task.subject ?? '',
      action,
      rpc: 'ui_execute_dispatch_exception_resolution_v1',
      canonicalEntrypoint: rec.canonical_entrypoint ?? '',
      settingsResolutionId: rec.settings_resolution_id ?? '',
      applyStatus: rec.apply_status ?? '',
      taskEventId: String(firstResult.task_event_id ?? firstResult.resolution_task_event_id ?? ''),
      workflowRunId: String(firstResult.workflow_run_id ?? firstResult.resolution_workflow_run_id ?? ''),
      shipmentActionId: String(firstResult.shipment_action_id ?? firstResult.resolution_direct_shipment_action_id ?? ''),
      rowStatus: refreshedTask?.status ?? 'not visible',
      queueCount: nextTasks.length,
      rowVisible: Boolean(refreshedTask),
    };
    const terminalStatus = String(readback.rowStatus).toLowerCase();
    if (!readback.rowVisible || !['completed', 'resolved', 'closed'].includes(terminalStatus)) {
      throw new Error(
        `Exception resolution status is not current for ${readback.taskLabel}: ${readback.rowStatus}`,
      );
    }
    setResolutionReadback(readback);
    return readback;
  }

  async function applyExceptionResolutionWithReadback(task: TaskRow, resolution: unknown) {
    const action =
      typeof resolution === 'string'
        ? resolution
        : resolution && typeof resolution === 'object'
          ? String((resolution as Record<string, unknown>).resolution_action ?? '')
          : '';
    if (!action) throw new Error('resolution_action is required');
    const result = await resolveExc.mutateAsync({ taskId: task.id, resolution });
    return recordExceptionResolutionReadback(task, action, result);
  }

  function notifyExceptionResolutionError(err: unknown) {
    pushToast(t('exceptions.errors.resolution'), 'danger');
  }

  async function takeTasks(rows: TaskRow[]): Promise<boolean> {
    try {
      const { claimed, alreadyMine, conflicts } = await claim.mutateAsync(rows.map((row) => row.id));
      if (claimed) pushToast(tCount('exceptionQueues.claim.done', claimed), 'good');
      if (conflicts) pushToast(tCount('exceptionQueues.claim.conflict', conflicts), 'warn');
      if (alreadyMine && !claimed && !conflicts) pushToast(t('exceptionQueues.claim.already'), 'info');
      return true;
    } catch {
      pushToast(t('exceptionQueues.claim.failed'), 'danger');
      return false;
    }
  }

  function openExceptionDrawer(task: TaskRow) {
    drawer.open({
      title: `${taskReference(task, t)} · ${task.subject ?? ''}`,
      size: 'xl',
      body: <ExceptionDetail task={task} />,
    });
  }

  const urlSource = useUrlSource();
  const hasRouterHistory = Boolean(router?.history);
  const urlSlaFilter = parseExceptionSlaFilter(readUrlParam('sla', urlSource));
  const [localSlaFilter, setLocalSlaFilter] = useState<ExceptionSlaFilter>(urlSlaFilter);

  useEffect(() => {
    setLocalSlaFilter(urlSlaFilter);
  }, [urlSlaFilter]);

  useEffect(() => {
    if (hasRouterHistory || typeof window === 'undefined') return;
    const handlePopState = () => {
      setLocalSlaFilter(parseExceptionSlaFilter(readUrlParam('sla')));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [hasRouterHistory]);

  // Every row of the past-deadline queue is overdue, so the due-time filter has nothing to add there.
  const showSlaFilter = queue !== 'sla_deadline_alerts';
  const slaFilter: ExceptionSlaFilter = !showSlaFilter ? 'all' : hasRouterHistory ? urlSlaFilter : localSlaFilter;

  const selectSlaFilter = useCallback(
    (next: ExceptionSlaFilter) => {
      setLocalSlaFilter(next);
      const currentSearch =
        router?.history?.location.search ?? (typeof window !== 'undefined' ? window.location.search : '');
      const currentPath =
        router?.history?.location.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/operate/exceptions');
      const currentHash =
        router?.history?.location.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
      const params = new URLSearchParams(currentSearch);
      if (next === 'all') {
        params.delete('sla');
      } else {
        params.set('sla', next);
      }
      const qs = params.toString();
      const nextUrl = `${currentPath}${qs ? `?${qs}` : ''}${currentHash}`;
      if (hasRouterHistory && router) {
        router.history.replace(nextUrl);
        return;
      }
      if (typeof window !== 'undefined') {
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    },
    [hasRouterHistory, router],
  );

  const sortedTasks = useMemo(
    () => sortTasksBySlaDueAsc((listQuery.data ?? []) as TaskRow[]),
    [listQuery.data],
  );

  const { counts, visibleTasks } = useMemo(() => {
    const nowMs = Date.now();
    let overdue = 0;
    let dueSoon = 0;
    const overdueRows: TaskRow[] = [];
    const dueSoonRows: TaskRow[] = [];

    for (const task of sortedTasks) {
      const tone = classifySlaTone(task.sla_due_at, slaWarnMinutes, nowMs);
      if (tone === 'danger') {
        overdue += 1;
        overdueRows.push(task);
      } else if (tone === 'warn') {
        dueSoon += 1;
        dueSoonRows.push(task);
      }
    }

    const filtered =
      slaFilter === 'overdue'
        ? overdueRows
        : slaFilter === 'due_soon'
          ? dueSoonRows
          : sortedTasks;

    return {
      counts: {
        overdue,
        dueSoon,
        all: sortedTasks.length,
      },
      visibleTasks: filtered,
    };
  }, [sortedTasks, slaWarnMinutes, slaFilter]);

  const slaFilterChipRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const slaFilterOptions = useMemo(
    () =>
      [
        {
          key: 'overdue' as const,
          label: t('exceptions.slaFilter.overdue'),
          count: counts.overdue,
          tone: 'danger' as const,
        },
        {
          key: 'due_soon' as const,
          label: t('exceptions.slaFilter.dueSoon'),
          count: counts.dueSoon,
          tone: 'warn' as const,
        },
        {
          key: 'all' as const,
          label: t('exceptions.slaFilter.all'),
          count: counts.all,
          tone: 'default' as const,
        },
      ],
    [counts.all, counts.dueSoon, counts.overdue, t],
  );

  const activeSlaFilterLabel =
    slaFilterOptions.find((opt) => opt.key === slaFilter)?.label ?? t('exceptions.slaFilter.all');

  const handleSlaChipKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const total = slaFilterOptions.length;
    const isRtl = dir === 'rtl';
    let targetIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      targetIndex = isRtl ? (index - 1 + total) % total : (index + 1) % total;
    } else if (event.key === 'ArrowLeft') {
      targetIndex = isRtl ? (index + 1) % total : (index - 1 + total) % total;
    } else if (event.key === 'Home') {
      targetIndex = 0;
    } else if (event.key === 'End') {
      targetIndex = total - 1;
    }
    if (targetIndex == null) return;
    event.preventDefault();
    slaFilterChipRefs.current[targetIndex]?.focus();
  };

  const focusParam = readUrlParam('task', urlSource) ?? readUrlParam('focus', urlSource);
  useEffect(() => {
    const focus = focusParam;
    if (!focus || tasksLoading || openedFocusRef.current === focus) return;
    const match = tasks.find(
      (task) =>
        task.id === focus ||
        task.task_id === focus ||
        task.resource_id === focus ||
        task.shipment_id === focus,
    );
    if (!match) return;
    openedFocusRef.current = focus;
    openExceptionDrawer(match);
  }, [focusParam, tasksLoading, tasks]);

  // Resolution controls are rendered in the drawer body so Browser/IAB clicks
  // exercise the same visible workflow without competing with the status rail.
  function ExceptionResolutionControls({ task }: { task: TaskRow }) {
    const t = useT();
    const allowed = task.allowed_actions ?? [];
    const status = String(task.status ?? '').toLowerCase();
    const isTerminal = ['completed', 'resolved', 'closed', 'cancelled', 'canceled'].includes(status);
    // CYCLE-E2 STRICT-ISOLATION (P2 #4) — drop the silent default literal so
    // the chip group + Apply button stay disabled when the canonical
    // `task_type_catalog.allowed_actions` row is empty. The control surfaces a
    // fail-loud StateView in that case rather than masking missing config.
    const [chosen, setChosen] = useState<string>(allowed[0] ?? '');
    const [notes, setNotes] = useState<string>('');
    const [applying, setApplying] = useState(false);
    const [previewing, setPreviewing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [previewReadback, setPreviewReadback] = useState<ExceptionResolutionPreviewReadback | null>(null);
    const applyingRef = useRef(false);
    const previewingRef = useRef(false);
    const evidenceMissing = !!task.evidence_required && notes.trim().length === 0;
    const noActionsAllowed = allowed.length === 0;

    if (isTerminal) {
      return (
        <StateView
          kind="empty"
          title={t('exceptions.resolution.resolvedTitle')}
          hint={fill(t('exceptions.resolution.resolvedHint'), { status })}
        />
      );
    }

    if (noActionsAllowed) {
      return (
        <StateView
          kind="error"
          hint={t('exceptions.resolution.noActions')}
        />
      );
    }

    const applyCurrentResolution = async () => {
      if (!chosen || applyingRef.current) return;
      applyingRef.current = true;
      setApplying(true);
      setError(null);
      try {
        const readback = await applyExceptionResolutionWithReadback(task, {
          resolution_action: chosen,
          notes: notes.trim() || null,
        });
        pushToast(fill(t('exceptions.toast.applied'), { action: ndrActionLabel(chosen, t) }), 'good');
        drawer.close();
      } catch (err) {
        setError(t('exceptions.errors.resolution'));
        notifyExceptionResolutionError(err);
      } finally {
        applyingRef.current = false;
        setApplying(false);
      }
    };

    const previewCurrentResolution = async () => {
      if (!chosen || previewingRef.current) return;
      previewingRef.current = true;
      setPreviewing(true);
      setError(null);
      try {
        const result = await resolveExc.mutateAsync({
          taskId: task.id,
          resolution: {
            resolution_action: chosen,
            notes: notes.trim() || null,
          },
          dryRun: true,
        });
        const rec = result as {
          canonical_entrypoint?: string;
          settings_resolution_id?: string;
          policy?: string;
          apply_status?: string;
          dry_run?: boolean;
          results?: Array<unknown>;
        };
        setPreviewReadback({
          taskLabel: taskReference(task, t),
          action: chosen,
          canonicalEntrypoint: rec.canonical_entrypoint ?? 'public.ui_execute_dispatch_exception_resolution_v1',
          settingsResolutionId: rec.settings_resolution_id ?? '-',
          policy: rec.policy ?? 'ndr_policy',
          applyStatus: 'preview',
          resultCount: Array.isArray(rec.results) ? rec.results.length : 0,
        });
        pushToast(fill(t('exceptions.toast.previewReady'), { action: ndrActionLabel(chosen, t) }), 'info');
      } catch (err) {
        setPreviewReadback(null);
        setError(t('exceptions.errors.preview'));
        notifyExceptionResolutionError(err);
      } finally {
        previewingRef.current = false;
        setPreviewing(false);
      }
    };

    return (
      <div className="exception-decide">
        <div className="exception-decide__choices" role="group" aria-label={t('exceptions.resolution.options')}>
          {allowed.map((a) => (
            <button
              key={a}
              type="button"
              className="btn exception-decide__choice"
              aria-pressed={a === chosen}
              onClick={() => {
                setChosen(a);
                // A preview describes one decision; do not leave it standing under another.
                setPreviewReadback(null);
              }}
            >
              {ndrActionLabel(a, t)}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-notes`} className="field__label">
            {t('exceptions.resolution.notes')}
            {task.evidence_required ? <> {t('exceptions.resolution.required')}</> : null}
          </label>
          <textarea
            id={`${fieldId}-notes`}
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t('exceptions.resolution.notesPlaceholder')}
            required={task.evidence_required}
            aria-describedby={`${fieldId}-next`}
          />
          <p id={`${fieldId}-next`} className="exception-decide__hint">
            {t(evidenceMissing ? 'exceptions.resolution.evidenceHint' : 'exceptions.resolution.optionsHint')}
          </p>
        </div>
        <div className="exception-decide__actions">
          <ExceptionActionButton
            label={t('common.escalate')}
            iconName="warn"
            kind="ghost"
            size="sm"
            canWrite={canWriteTasks}
            onClick={async () => {
              await transition.mutateAsync({ taskId: task.id, transition: { next_status: taskActionNextStatus('escalate') } });
              pushToast(t('exceptions.toast.escalated'), 'warn');
              drawer.close();
            }}
          />
          <ExceptionActionButton
            label={
              chosen
                ? fill(previewing ? t('exceptions.resolution.previewing') : t('exceptions.resolution.previewAction'), { action: ndrActionLabel(chosen, t) })
                : t('common.preview')
            }
            iconName="play"
            kind="ghost"
            size="sm"
            canWrite={canWriteTasks}
            disabled={!chosen || previewing}
            onClick={() => void previewCurrentResolution()}
          />
          <ExceptionActionButton
            label={
              chosen
                ? fill(applying ? t('exceptions.resolution.applying') : t('exceptions.resolution.applyAction'), { action: ndrActionLabel(chosen, t) })
                : t('common.apply')
            }
            iconName="check"
            kind="primary"
            size="sm"
            canWrite={canWriteTasks}
            disabled={applying || evidenceMissing || !chosen}
            title={
              !chosen
                ? t('exceptions.resolution.selectAction')
                : evidenceMissing
                  ? t('exceptions.resolution.evidenceButton')
                  : undefined
            }
            onClick={() => void applyCurrentResolution()}
          />
        </div>
        {previewReadback ? (
          <section
            className="panel"
            aria-label={t('exceptions.preview.label')}
            style={{ display: 'grid', gap: '8px', padding: '10px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <Chip size="sm" kind="info" label={t('exceptions.preview.ready')} />
              <span>
                {fill(t('exceptions.preview.willApply'), { action: ndrActionLabel(previewReadback.action, t) })}
              </span>
            </div>
            <details className="exception-details">
              <summary>{t('exceptions.preview.details')}</summary>
              <div className="card">
                <Kv k={t('exceptions.kv.task')} v={<span className="mono">{previewReadback.taskLabel}</span>} />
                <Kv k={t('exceptions.kv.action')} v={ndrActionLabel(previewReadback.action, t)} />
                <Kv k={t('exceptions.kv.canonicalPath')} v={previewReadback.canonicalEntrypoint} />
                <Kv k={t('exceptions.kv.policy')} v={previewReadback.policy} />
                <Kv k={t('exceptions.kv.policyCheck')} v={previewReadback.settingsResolutionId !== '-' ? t('exceptions.values.passed') : t('exceptions.values.pending')} />
                <Kv k={t('exceptions.kv.previewStatus')} v={previewReadback.applyStatus || 'preview' /* i18n-literal-ok: apply_status token */} />
                <Kv k={t('exceptions.kv.rowsAffected')} v={String(previewReadback.resultCount)} />
              </div>
            </details>
          </section>
        ) : null}
        {error ? <StateView kind="error" hint={error} /> : null}
      </div>
    );
  }

  function ExceptionDetail({ task }: { task: TaskRow }) {
    const { t, fmtNumber } = useI18n();
    const [claiming, setClaiming] = useState(false);
    const shipmentQuery = useLinkedShipment(task.shipment_id);
    const shipmentLabel = String(shipmentQuery.data?.rows[0]?.tracking_number || shipmentReference(task.shipment_id, t));
    const openLinkedShipment = () => {
      if (!task.shipment_id) {
        pushToast(t('exceptions.errors.noShipment'), 'warn');
        return;
      }
      openShipmentContext(task.shipment_id);
    };
    const summaryRows: KvRow[] = [
      { key: 'id', label: t('exceptions.detail.taskId'), value: taskReference(task, t), mono: true, editable: false },
      { key: 'task_type', label: t('exceptions.detail.type'), value: task.task_type, lookup: 'task_type' },
      { key: 'shipment_id', label: t('exceptions.detail.shipment'), value: shipmentLabel, mono: true },
      { key: 'attempt_count', label: t('exceptions.detail.attempt'), value: fmtNumber(task.attempt_count ?? 0), mono: true },
      { key: 'sla_due_at', label: t('exceptions.detail.slaDue'), value: fmtDateTime(task.sla_due_at, NUMERIC_DATE_TIME) },
      { key: 'status', label: t('exceptions.detail.status'), value: task.status, lookup: 'task_status' },
    ];

    const tabs: RelatedTab[] = [
      // CLAIM-OPERATIONS-WIRING (Phase C1) — Attempts + Events tabs now use
      // canonical resource registry (`useResourceList('task_events')`) instead
      // of `api.seed.taskEvents()`. Both surfaces are React components so the
      // hook can subscribe to the correct query key.
      { id: 'attempts', label: t('exceptions.tabs.attempts'), count: task.attempt_count ?? 0, render: () => <AttemptsTab task={task} /> },
      // W56-B-2 closure (F6) — Shipment tab is now a React component
      // (ShipmentSnapshotTab) that consumes the canonical
      // `useResourceList<Record<string, unknown>>('shipments')` registry seam
      // instead of `api.seed.shipments()`.
      { id: 'shipment', label: t('exceptions.tabs.shipment'), render: () => <ShipmentSnapshotTab task={task} /> },
      { id: 'task_events', label: t('exceptions.tabs.events'), render: () => <TaskEventsTab task={task} /> },
      { id: 'related', label: t('exceptions.tabs.related'), render: () => renderRelatedTasksTab(task, t) },
      { id: 'decisions', label: t('exceptions.tabs.decisions'), render: () => renderDecisionsTab(task, t) },
      { id: 'audit', label: t('exceptions.tabs.audit'), render: () => renderAuditTab(task, t) },
    ];

    // Decide first; the task's own record folds away below it.
    const summary: ReactNode = (
      <div className="rail-body" style={{ paddingBottom: 0 }}>
        <div className="exception-facts">
          {task.sla_due_at && slaWarnMinutes != null ? <DueChip iso={task.sla_due_at} warnMinutes={slaWarnMinutes} /> : null}
          <span>{fill(t('exceptions.detail.tries'), { count: fmtNumber(task.attempt_count ?? 0) })}</span>
          {isUnowned(task) ? <Chip size="xs" kind="warn" label={t('exceptionQueues.claim.noOwner')} /> : null}
          {isUnowned(task) ? (
            <Button
              label={t('exceptionQueues.claim.action')}
              iconName="user_in"
              kind="ghost"
              capability={CAP.TASKS_WRITE}
              disabled={claiming}
              onClick={async () => {
                setClaiming(true);
                const taken = await takeTasks([task]);
                setClaiming(false);
                if (taken) drawer.close();
              }}
            />
          ) : null}
          <Button
            label={t('exceptions.actions.openShipment')}
            iconName="package"
            kind="ghost"
            capability={CAP.SHIPMENTS_READ}
            onClick={openLinkedShipment}
          />
        </div>
        <h4 className="eyebrow">{t('exceptions.resolution.options')}</h4>
        <p className="exception-suggested">
          {t('exceptions.resolution.suggested')} <RecommendedChip task={task} />
        </p>
        <ExceptionResolutionControls task={task} />
        <details className="exception-details">
          <summary><h4 className="eyebrow">{t('exceptions.detail.task')}</h4></summary>
          <KvGrid
            rows={summaryRows}
            onEdit={async (key, value) => {
              if (key === 'status') {
                await transition.mutateAsync({ taskId: task.id, transition: { next_status: String(value) } });
              }
              pushToast(fill(t('exceptions.toast.saved'), { key }), 'good');
            }}
          />
        </details>
      </div>
    );

    return <RelatedRail summary={summary} tabs={tabs} defaultTab="attempts" />;
  }

  // Bulk dry-run summary modal — reuses existing Modal primitive.
  function openBulkSummary(rs: TaskRow[], resolution: string, results: BulkSummaryRow[]) {
    const okCount = results.filter((r) => r.outcome === 'ok').length;
    const blockedCount = results.filter((r) => r.outcome === 'blocked').length;
    const errorCount = results.filter((r) => r.outcome === 'error').length;
    const confirmBulkApply = async () => {
      if (okCount === 0) return;
      // Apply only the rows that previewed ok.
      const okRows = results
        .filter((r) => r.outcome === 'ok')
        .map((r) => rs.find((rr) => rr.id === r.task_id))
        .filter((r): r is TaskRow => Boolean(r));
      try {
        await Promise.all(okRows.map((r) => applyExceptionResolutionWithReadback(r, resolution)));
        pushToast(tCount('exceptions.toast.bulkApplied', okRows.length), 'good');
        modal.close();
      } catch (err) {
        notifyExceptionResolutionError(err);
      }
    };
    modal.open({
      title: fill(t('exceptions.bulk.title'), { action: ndrActionLabel(resolution, t) }),
      body: (
        <div>
          <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
            <Chip size="sm" kind="good" label={fill(t('exceptions.bulk.ok'), { n: okCount })} />
            {blockedCount > 0 ? <Chip size="sm" kind="warn" label={fill(t('exceptions.bulk.blocked'), { n: blockedCount })} /> : null}
            {errorCount > 0 ? <Chip size="sm" kind="danger" label={fill(t('exceptions.bulk.error'), { n: errorCount })} /> : null}
          </div>
          <DataTable
            columns={[
              {
                key: 'task_id',
                label: t('exceptions.columns.task'),
                mono: true,
                render: (raw) => taskReference(rs.find((task) => task.id === raw) ?? { id: String(raw) }, t),
              },
              { key: 'shipment_id', label: t('exceptions.columns.shipment'), mono: true, render: (raw) => shipmentReference(raw, t) },
              { key: 'outcome', label: t('exceptions.columns.outcome') },
              { key: 'reason', label: t('exceptions.columns.reason') },
            ]}
            rows={results}
            allowSelection={false}
          />
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '14px' }}>
            <Button label={t('shell.close')} kind="ghost" onClick={() => modal.close()} />
            <ExceptionActionButton
              label={fill(t('exceptions.bulk.confirm'), { n: okCount })}
              iconName="play"
              kind="primary"
              canWrite={canWriteTasks}
              disabled={okCount === 0}
              onClick={() => void confirmBulkApply()}
            />
          </div>
        </div>
      ),
    });
  }

  async function runBulkPreview(rs: TaskRow[], resolution: string) {
    // Build per-row preview results. Row is "blocked" if it doesn't list the
    // chosen resolution in allowed_actions; otherwise dry-run hits the canonical
    // RPC. We don't currently have a per-row error path from the synthetic
    // adapter, so error is a future-proof category.
    const results: BulkSummaryRow[] = await Promise.all(
      rs.map(async (r): Promise<BulkSummaryRow> => {
        if (!(r.allowed_actions ?? []).includes(resolution)) {
          return {
            task_id: r.id,
            shipment_id: r.shipment_id,
            outcome: 'blocked',
            reason: t('exceptions.errors.notAvailable'),
          };
        }
        try {
          await resolveExc.mutateAsync({ taskId: r.id, resolution, dryRun: true });
          return { task_id: r.id, shipment_id: r.shipment_id, outcome: 'ok' };
        } catch (e) {
          return {
            task_id: r.id,
            shipment_id: r.shipment_id,
            outcome: 'error',
            reason: e instanceof Error ? e.message : String(e),
          };
        }
      }),
    );
    openBulkSummary(rs, resolution, results);
  }

  const pills: ReactNode[] = [
    // W56-C closure — `scopeType="tenant"` is the canonical resource-tier literal
    // (NDR exception review queue scopes via current_user_org_id()).
    // `scopeId` is identity-derived. See shipments.tsx top-of-file SSOT note.
    <ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />,
    <Chip
      key="seam"
      size="xs"
      label={t('exceptions.seamChip')}
    />,
  ];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="exceptions"
        />
        <ExceptionQueueTabs active={queue} />
        <StateView
          kind="denied"
          capability={readCapability}
          hint={t(taskQueue ? 'exceptionQueues.denied' : 'exceptions.denied')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="exceptions"
        pills={pills}
      />

      <ExceptionQueueTabs active={queue} />

      {listQuery.isLoading ? (
        <StateView kind="loading" />
      ) : listQuery.isError ? (
        <StateView kind="error" onRetry={() => void listQuery.refetch()} />
      ) : (
        <>
          {showSlaFilter ? <div
            role="group"
            aria-label={t('exceptions.slaFilter.groupLabel')}
            className="exceptions-sla-bar"
            data-testid="exceptions-sla-filters"
          >
            {slaFilterOptions.map((option, index) => {
              const isActive = slaFilter === option.key;
              const toneClass =
                option.tone === 'danger'
                  ? 'exceptions-sla-chip--danger'
                  : option.tone === 'warn'
                    ? 'exceptions-sla-chip--warn'
                    : '';
              return (
                <button
                  key={option.key}
                  ref={(node) => {
                    slaFilterChipRefs.current[index] = node;
                  }}
                  type="button"
                  className={['exceptions-sla-chip', toneClass, isActive ? 'is-active' : ''].filter(Boolean).join(' ')}
                  aria-pressed={isActive}
                  data-sla-filter={option.key}
                  onClick={() => selectSlaFilter(option.key)}
                  onKeyDown={(event) => handleSlaChipKeyDown(event, index)}
                >
                  {isActive ? (
                    <Icon name="check" size={12} />
                  ) : option.tone === 'danger' ? (
                    <span className="dot dot--danger" aria-hidden="true" />
                  ) : option.tone === 'warn' ? (
                    <span className="dot dot--warn" aria-hidden="true" />
                  ) : null}
                  <span>{option.label}</span>
                  <span className="exceptions-sla-chip__count tnum">{fmtNumber(option.count)}</span>
                </button>
              );
            })}
          </div> : null}

          {slaFilter !== 'all' && visibleTasks.length === 0 ? (
            <StateView
              kind="empty"
              title={t('exceptions.slaFilter.emptyTitle')}
              hint={fill(t('exceptions.slaFilter.emptyHint'), { filter: activeSlaFilterLabel })}
              action={
                <Button
                  label={t('exceptions.slaFilter.clearFilter')}
                  kind="primary"
                  onClick={() => selectSlaFilter('all')}
                />
              }
            />
          ) : (
            <DataTable<TaskRow>
              key={queue}
              columns={columns}
              rows={visibleTasks}
              viewKey={taskQueue ?? 'tasks_ndr'}
              emptyText={taskQueue ? t(`exceptionQueues.empty.${taskQueue}`) : undefined}
              legacyColumnKeyMap={EXCEPTIONS_LEGACY_COLUMN_KEYS}
              entityKind="task"
              onRowClick={openExceptionDrawer}
              getRowClass={(tk) => (classifySlaTone(tk.sla_due_at, slaWarnMinutes) === 'danger' ? 'is-risk' : undefined)}
          onCellEdit={async (row, key, value) => {
            // W19-4 schema-drift closure (OPERATIONS §4): align cell-edit
            // contract with the canonical W16-1 TasksTab pattern in
            // shipments.tsx. Status edits route through the canonical
            // `transition_task_v1` RPC; non-status keys fail-closed (the
            // remaining columns — task_id, subject, attempt_count, sla_due_at,
            // recommended — are either canonical PK aliases, projection-derived,
            // or driven by policy resolution and have no safe direct-write
            // mutator). Failures roll back the optimistic edit.
            if (key !== 'status') {
              return { ok: false, message: fill(t('exceptions.cellReadOnly'), { key }) };
            }
            try {
              await transition.mutateAsync({
                taskId: row.id,
                transition: { next_status: String(value) },
              });
              pushToast(t('exceptions.toast.statusSaved'), 'good');
              return { ok: true };
            } catch {
              pushToast(t('exceptions.errors.statusSave'), 'danger');
              return { ok: false, message: t('exceptions.errors.statusSave') };
            }
          }}
          bulkActions={[
            ...(taskQueue === 'unassigned_exceptions'
              ? [
                  {
                    label: t('exceptionQueues.claim.action'),
                    icon: 'user_in',
                    capability: CAP.TASKS_WRITE,
                    onClick: (rs: TaskRow[]) => void takeTasks(rs),
                  },
                ]
              : []),
            {
              label: t('exceptions.actions.bulkReschedule'),
              icon: 'history',
              kind: 'primary',
              capability: CAP.TASKS_WRITE,
              onClick: (rs) => runBulkPreview(rs, 'reschedule'),
            },
            {
              label: t('exceptions.actions.bulkReturn'),
              icon: 'rotate',
              capability: CAP.TASKS_WRITE,
              onClick: (rs) => runBulkPreview(rs, NDR_RETURN_TO_BRANCH_ACTION),
            },
            {
              label: t('common.escalate'),
              icon: 'warn',
              capability: CAP.TASKS_WRITE,
              onClick: async (rs) => {
                const nextStatus = taskActionNextStatus('escalate');
                if (!nextStatus) {
                  pushToast(t('exceptions.errors.escalateMissing'), 'danger');
                  return;
                }
                await Promise.all(
                  rs.map((r) => transition.mutateAsync({ taskId: r.id, transition: { next_status: nextStatus } })),
                );
                pushToast(tCount('exceptions.toast.escalatedMany', rs.length), 'warn');
              },
            },
          ]}
          rowActions={[
            { label: t('exceptions.actions.openTask'), icon: 'eye', onClick: openExceptionDrawer },
            {
              label: t('exceptionQueues.claim.action'),
              icon: 'user_in',
              capability: CAP.TASKS_WRITE,
              hidden: (r) => !isUnowned(r),
              onClick: (r) => void takeTasks([r]),
            },
            {
              label: t('exceptions.actions.openShipment'),
              icon: 'package',
              capability: CAP.SHIPMENTS_READ,
              onClick: (r) => {
                if (!r.shipment_id) {
                  pushToast(t('exceptions.errors.noShipment'), 'warn');
                  return;
                }
                openShipmentContext(r.shipment_id);
              },
            },
            {
              label: t('exceptions.actions.previewReschedule'),
              icon: 'check',
              capability: CAP.TASKS_WRITE,
              onClick: async (r) => {
                if (!(r.allowed_actions ?? []).includes('reschedule')) {
                  pushToast(t('exceptions.errors.rescheduleUnavailable'), 'warn');
                  return;
                }
                await resolveExc.mutateAsync({ taskId: r.id, resolution: 'reschedule', dryRun: true });
                pushToast(t('exceptions.toast.previewOk'), 'info');
              },
            },
            {
              label: t('exceptions.actions.applyReschedule'),
              icon: 'play',
              kind: 'primary',
              capability: CAP.TASKS_WRITE,
              onClick: async (r) => {
                if (!(r.allowed_actions ?? []).includes('reschedule')) {
                  pushToast(t('exceptions.errors.rescheduleUnavailable'), 'warn');
                  return;
                }
                try {
                  await applyExceptionResolutionWithReadback(r, 'reschedule');
                  pushToast(t('exceptions.toast.appliedReschedule'), 'good');
                } catch (err) {
                  notifyExceptionResolutionError(err);
                }
              },
            },
            {
              label: t('exceptions.actions.previewCancel'),
              icon: 'close',
              capability: CAP.TASKS_WRITE,
              onClick: async (r) => {
                if (!(r.allowed_actions ?? []).includes('cancel')) {
                  pushToast(t('exceptions.errors.cancelUnavailable'), 'warn');
                  return;
                }
                await resolveExc.mutateAsync({ taskId: r.id, resolution: 'cancel', dryRun: true });
                pushToast(t('exceptions.toast.cancelPreviewOk'), 'warn');
              },
            },
            {
              label: t('exceptions.actions.applyCancel'),
              icon: 'close',
              kind: 'danger',
              capability: CAP.TASKS_WRITE,
              onClick: async (r) => {
                if (!(r.allowed_actions ?? []).includes('cancel')) {
                  pushToast(t('exceptions.errors.cancelUnavailable'), 'warn');
                  return;
                }
                try {
                  await applyExceptionResolutionWithReadback(r, 'cancel');
                  pushToast(t('exceptions.toast.appliedCancel'), 'good');
                } catch (err) {
                  notifyExceptionResolutionError(err);
                }
              },
            },
          ]}
        />
          )}
        </>
      )}

      {resolutionReadback ? <ExceptionResolutionReadbackPanel readback={resolutionReadback} /> : null}

      {drawer.node}
      {modal.node}
    </div>
  );
}

function ExceptionResolutionReadbackPanel({ readback }: { readback: ExceptionResolutionReadback }) {
  const t = useT();
  const tCount = useTCount();
  return (
    <section
      className="panel"
      aria-label={t('exceptions.readback.label')}
      style={{ marginTop: '14px', display: 'grid', gap: '10px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '0 14px' }}>
        <Chip size="sm" kind="good" label={t('exceptions.readback.chip')} />
        <span className="state__hint">{t('exceptions.readback.done')}</span>
      </div>
      <div className="card">
        <Kv k={t('exceptions.kv.task')} v={<span className="mono">{readback.taskLabel}</span>} />
        <Kv k={t('exceptions.kv.subject')} v={readback.subject ? <bdi>{readback.subject}</bdi> : '-'} />
        <Kv k={t('exceptions.kv.action')} v={ndrActionLabel(readback.action, t)} />
        <Kv k={t('exceptions.kv.policyCheck')} v={readback.settingsResolutionId ? t('exceptions.values.passed') : t('exceptions.values.pending')} />
        <Kv k={t('exceptions.kv.result')} v={readback.applyStatus ? t('exceptions.values.applied') : t('exceptions.values.pending')} />
        <Kv k={t('exceptions.kv.activity')} v={readback.taskEventId || readback.shipmentActionId ? t('exceptions.values.recorded') : t('exceptions.values.pending')} />
        <Kv k={t('exceptions.kv.workflow')} v={readback.workflowRunId ? t('exceptions.values.updated') : t('exceptions.values.pending')} />
        <Kv
          k={t('exceptions.kv.queueStatus')}
          v={
            readback.rowVisible
              ? fill(tCount('exceptions.readback.queueUpdated', readback.queueCount), { status: readback.rowStatus })
              : tCount('exceptions.readback.queueAwaiting', readback.queueCount)
          }
        />
      </div>
    </section>
  );
}

interface KvProps { k: string; v: ReactNode }
function Kv({ k, v }: KvProps) {
  return (
    <div style={{ display: 'flex', padding: '4px 0', borderBottom: '1px solid var(--line)', fontSize: '11.5px' }}>
      <span className="mono" style={{ color: 'var(--ink-3)', minWidth: '160px' }}>{k}</span>
      <span>{v}</span>
    </div>
  );
}

// ---------- Tab renderers (pure functions returning ReactNodes) ----------

// W56-B-2 closure (F6) — converted from `async function renderShipmentTab(task)`
// (which read `api.seed.shipments()` directly) to a canonical React component
// that consumes the canonical `shipments` resource.
/** One shipment by id: reading the whole tenant to find it does not scale. */
function useLinkedShipment(shipmentId: string | undefined) {
  return useCompleteResourceList<Record<string, unknown>>(
    'shipments',
    { filter: { id: shipmentId } },
    { enabled: Boolean(shipmentId) },
  );
}

function ShipmentSnapshotTab({ task }: { task: TaskRow }): ReactNode {
  const t = useT();
  const shipmentsQuery = useLinkedShipment(task.shipment_id);
  if (!task.shipment_id) return <div className="state__hint">{t('exceptions.snapshot.noShipment')}</div>;
  if (shipmentsQuery.isLoading) return <StateView kind="loading" />;
  if (shipmentsQuery.isError) return <StateView kind="error" onRetry={() => void shipmentsQuery.refetch()} />;
  const s = shipmentsQuery.data?.rows[0];
  if (!s) return <div className="state__hint">{t('exceptions.snapshot.notFound')}</div>;
  // W13-5 — closes OPERATIONS D3 §6 (Exceptions ShipmentSnapshotTab orphan-toast).
  // Per the deferred decision doc (`__audit__/DECISIONS/SHIPMENTS-DRAWER-CELL-EDITS.md`
  // §5), the exceptions surface is a read-only context panel; per-field
  // amend-cancel must happen on the shipments-drawer (where amend
  // capabilities/policy gates are surfaced together). Flipping all rows to
  // `editable: false` removes the orphan-toast affordance and forces the
  // canonical write path through the shipments surface.
  const rows: KvRow[] = [
    { key: 'tracking_number', label: t('exceptions.snapshot.tracking'), value: s.tracking_number, mono: true, editable: false },
    { key: 'status', label: t('exceptions.snapshot.status'), value: s.status, lookup: 'shipment_status', editable: false },
    { key: 'service_type', label: t('exceptions.snapshot.service'), value: s.service_type, lookup: 'service_type', editable: false },
    { key: 'destination_city', label: t('exceptions.snapshot.destination'), value: s.destination_city, editable: false },
    { key: 'cod_amount', label: t('exceptions.snapshot.cod'), value: s.cod_amount, editable: false },
  ];
  return (
    <div>
      <div className="state__hint" style={{ padding: '6px 14px' }}>
        {t('exceptions.snapshot.hint')}
      </div>
      <KvGrid rows={rows} />
    </div>
  );
}

// CLAIM-OPERATIONS-WIRING (Phase C1) — AttemptsTab + TaskEventsTab now read
// task_events through the canonical resource registry
// (`useResourceList('task_events', { filter: { task_id }})`). The legacy
// async render helpers consumed `api.seed.taskEvents()` directly which
// would have returned empty rows on production swap (gap row in
// __audit__/CROSSWALK/OPERATIONS.md).
function actorLabel(actor: unknown, t: Translate): string {
  return isInternalId(actor) ? t('exceptions.values.teamMember') : humanizeToken(actor, '—');
}

function AttemptsTab({ task }: { task: TaskRow }) {
  const t = useT();
  const { fmtDateTime } = useI18n();
  const { data, isLoading } = useCompleteResourceList<Record<string, unknown>>('task_events', {
    filter: { task_id: task.id },
    sort: { key: 'occurred_at', dir: 'asc' },
  });
  if (isLoading) return <StateView kind="loading" />;
  const events = data?.rows ?? [];
  if (events.length === 0) {
    return (
      <div className="state__hint">
        {t('exceptions.attempts.empty')}
      </div>
    );
  }
  return (
    <div className="timeline" style={{ padding: 0 }}>
      {events.map((e, i) => (
        <div key={String((e as { id?: string }).id ?? i)} className="timeline__row">
          <span className="timeline__node" />
          <span className="timeline__time mono">
            {fmtDateTime(String((e as { occurred_at?: string }).occurred_at ?? ''), NUMERIC_DATE_TIME)}
          </span>
          <div className="timeline__body">
            <div className="timeline__action">{`${humanizeToken((e as { event?: string }).event, '—')} · ${actorLabel((e as { actor?: string }).actor, t)}`}</div>
            {(e as { notes?: string }).notes ? (
              <div className="timeline__detail">{String((e as { notes: string }).notes)}</div>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function TaskEventsTab({ task }: { task: TaskRow }) {
  const t = useT();
  const { data, isLoading } = useCompleteResourceList<Record<string, unknown>>('task_events', {
    filter: { task_id: task.id },
  });
  if (isLoading) return <StateView kind="loading" />;
  return (
    <DataTable
      columns={[
        { key: 'occurred_at', label: t('exceptions.columns.when'), format: 'datetime' },
        { key: 'event', label: t('exceptions.columns.event'), render: (raw) => humanizeToken(raw, '—') },
        { key: 'actor', label: t('exceptions.columns.actor'), render: (raw) => actorLabel(raw, t) },
        { key: 'notes', label: t('exceptions.columns.notes') },
      ]}
      rows={data?.rows ?? []}
      allowSelection={false}
      emptyText={t('exceptions.events.empty')}
    />
  );
}

async function renderRelatedTasksTab(task: TaskRow, t: Translate = englishT): Promise<ReactNode> {
  const all = (await api.listTasks()) as TaskRow[];
  const related = all.filter((tt) => tt.shipment_id === task.shipment_id && tt.id !== task.id);
  return (
    <DataTable
      columns={[
        {
          key: 'id',
          label: t('exceptions.columns.task'),
          mono: true,
          render: (_raw, row) => taskReference(row as TaskRow, t),
        },
        { key: 'task_type', label: t('exceptions.columns.type'), lookup: 'task_type' },
        { key: 'subject', label: t('exceptions.columns.subject') },
        { key: 'status', label: t('exceptions.columns.status'), lookup: 'task_status' },
      ]}
      rows={related}
      allowSelection={false}
      emptyText={t('exceptions.related.empty')}
    />
  );
}

async function renderDecisionsTab(task: TaskRow, t: Translate = englishT): Promise<ReactNode> {
  const all = await api.listDecisionLog({});
  // W71-Operate (Cycle F-R-11) closure — NDR-related decision filter
  // resolves through canonical `decision_category.metadata.is_ndr_related`
  // instead of an inline `'ndr_resolution'` literal compare. AGENTS.md §2
  // (ZERO HARDCODING) + §6 (row-driven by configuration).
  const rows = all
    .filter(
      (d) =>
        lookupRow('decision_category', d.decision_category)?.metadata?.is_ndr_related === true ||
        d.resource_id === task.id ||
        d.resource_id === task.shipment_id,
    )
    .slice(0, 10);
  return (
    <DataTable
      columns={[
        { key: 'occurred_at', label: t('exceptions.columns.when'), format: 'datetime' },
        { key: 'decision_category', label: t('exceptions.columns.category'), lookup: 'decision_category' },
        { key: 'resolved_from', label: t('exceptions.columns.scope'), render: (raw) => decisionScopeName(raw, t) ?? humanizeToken(raw, '—') },
        { key: 'settings_resolution_id', label: t('exceptions.columns.resolution'), render: (raw) => compactReference(raw, t('exceptions.columns.resolution')) },
      ]}
      rows={rows}
      allowSelection={false}
      emptyText={t('exceptions.events.empty')}
    />
  );
}

async function renderAuditTab(task: TaskRow, t: Translate = englishT): Promise<ReactNode> {
  try {
    const all = await api.listAuditLog({});
    const rows = (all as Array<Record<string, unknown>>)
      .filter((a) => a.pk === task.id || a.table === 'tasks')
      .slice(0, 20);
    return (
      <DataTable
        columns={[
          { key: 'occurred_at', label: t('exceptions.columns.when'), format: 'datetime' },
          { key: 'op', label: t('exceptions.columns.op') },
          { key: 'actor', label: t('exceptions.columns.actor'), render: (raw) => actorLabel(raw, t) },
        ]}
        rows={rows}
        allowSelection={false}
        emptyText={t('exceptions.events.empty')}
      />
    );
  } catch {
    return (
      <div className="state state--denied">
        <h3 className="state__title">{t('exceptions.audit.deniedTitle')}</h3>
        <p className="state__hint">{t('exceptions.audit.deniedHint')}</p>
      </div>
    );
  }
}
