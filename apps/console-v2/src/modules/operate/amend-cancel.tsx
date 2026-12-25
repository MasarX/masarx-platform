// amend-cancel.tsx — TS/React port of demo-v2/assets/js/modules/op-amend-cancel.js
// Workflow-engine-first amend/cancel **review queue** (AGENTS.md line 30).
// Backed by tasks (task_type='shipment_amend_review') +
//   shipment_amend_cancel_v1 + ui_execute_shipment_batch_operation_v1 +
//   resolve_settings('shipment_operation_policy') + transition_task_v1.
//
// CLAIM C hardening sweep:
//   • replaced SEED_QUEUE const with useTasks({task_type:'shipment_amend_review'})
//     so the queue reflects real backed customer/sender amend requests
//     (e.g. seeded tsk_3001 in domain-tasks.js)
//   • Pre-flight policy now calls resolveSettings('shipment_operation_policy')
//     instead of toasting hardcoded values
//   • drawer dry-run renders the live diff from the RPC response (NOT a
//     hardcoded {before,after}) and shows live policy values from the response
//   • Reject and onCellEdit('status') now call transition_task_v1 (not local
//     state mutation only)

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { ScopePill } from '@/components/ScopePill';
import { PageHeader } from '@/components/PageHeader';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useDrawer } from '@/hooks/useOverlay';
import { useLatestCallback } from '@/hooks/useLatestCallback';
import { pushToast } from '@/components/toastStore';
import {
  useTasks,
  useTransitionTask,
  useShipmentAmendCancel,
  useShipmentBatchOp,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { englishT, englishTCount, useI18n, useT, type Translate } from '@/lib/i18n';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';
import { catalogLabel, policyScopeLabel } from '@/lib/decision-labels';
import { Icon } from '@/components/Icon';
import { AmendCell, AmendChangeCards, amendChanges, useAmendFormat, useCurrentValues, type CurrentValues } from './amend-change';
import { ShipmentReturnButton } from './shipment-return-button';
import './amend-cancel.css';

interface AmendRequestMetadata {
  requested_op?: 'amend_address' | 'amend_cod' | 'cancel' | 'reschedule' | string;
  requested_by?: 'sender' | 'recipient' | 'support' | string;
  requested_payload?: Record<string, unknown>;
  // Forward-compat — the canonical jsonb may carry additional intake context.
  [k: string]: unknown;
}
// Wave 6 schema-drift remediation (OPERATIONS Section 6):
// AmendTaskRow annotated against canonical `public.tasks`.
// See __audit__/SCHEMA-DRIFT/OPERATIONS.md §6 (mirrors §4 TaskRow).
const AMEND_QUEUE_LEGACY_COLUMN_KEYS: Record<string, string> = {
  task_id: 'id',
};

export interface AmendTaskRow extends Record<string, unknown> {
  id: string;                       // SSOT: tasks.id
  reference?: string | null;        // SSOT: api.tasks_controls_v1.reference
  task_id?: string;
  task_type: string;                // SSOT: tasks.task_type_id (FK; registry projection NOT yet exposing task_type_key — paired registry task deferred)
  subject?: string;                 // SSOT: REMOVE — not a column; resolve via metadata.subject
  shipment_id?: string;             // SSOT: tasks.resource_id (when resource_type='shipment') — RENAME deferred W7
  status: string;                   // SSOT: tasks.status
  sla_due_at?: string;              // SSOT: tasks.sla_due_at (W14-3 rename applied)
  allowed_actions?: string[];       // SSOT: REMOVE — projection (computed via task_type_catalog/ndr_policy)
  metadata?: AmendRequestMetadata;  // SSOT: tasks.metadata (typed JSONB refinement)
}

// CLAIM-OPERATIONS-WIRING (Phase C1) — `task.metadata.requested_op` is the
// canonical seam (per __audit__/CROSSWALK/OPERATIONS.md gap row for
// amend-cancel.tsx).
//
// W54-C closure — subject-substring inference removed. The fallback
// keyword → op mapping was a brittle hardcode that would silently
// misroute when the operator/portal subject text drifted. We now ONLY
// trust the canonical `metadata.requested_op` value; missing metadata
// returns `null` so consumers render a `(metadata missing)` chip.
function readRequestedOp(task: AmendTaskRow): 'amend_address' | 'amend_cod' | 'cancel' | 'reschedule' | null {
  // W71-Operate (Cycle F-R-11) closure — valid-op gate resolves through the
  // canonical lookup taxonomy `shipment_amend_op.metadata.is_valid_op` instead of an
  // inline 4-way `===` literal disjunction. Adding a new amend op
  // requires only a new row + matching backend enum extension.
  // AGENTS.md §2 (ZERO HARDCODING) + §4 (SSOT) + §6 (row-driven).
  const meta = task.metadata?.requested_op;
  if (typeof meta !== 'string') return null;
  if (api.lookupRow('shipment_amend_op', meta)?.metadata?.is_valid_op === true) {
    return meta as 'amend_address' | 'amend_cod' | 'cancel' | 'reschedule';
  }
  return null;
}

function readRequestedBy(task: AmendTaskRow): string | null {
  const meta = task.metadata?.requested_by;
  if (typeof meta === 'string' && meta.length > 0) return meta;
  return null;
}

function requestedByLabel(who: string, t: Translate): string {
  return catalogLabel(t, 'amendCancel.who', who) ?? who.replace(/_/g, ' ');
}

function displayReferenceValue(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value) return '—';
  const shipment = value.match(/^shp[_-](.+)$/i);
  if (shipment) return `SHP-${shipment[1]}`;
  const compact = value.length > 14 ? `${value.slice(0, 8)}...${value.slice(-4)}` : value;
  return compact;
}

function compactReference(raw: unknown): ReactNode {
  const value = String(raw ?? '').trim();
  const display = displayReferenceValue(raw);
  return (
    <span className="mono" title={value}>
      {display}
    </span>
  );
}

function compactReferenceText(raw: unknown): string {
  return displayReferenceValue(raw);
}

function requestedOpLabel(op: string | null, t: Translate = englishT): string {
  if (!op) return t('amendCancel.missingDetails');
  const row = api.lookupRow('shipment_amend_op', op) as { label?: string } | null;
  return catalogLabel(t, 'amendCancel.ops', op) ?? row?.label ?? op.replace(/_/g, ' ');
}

export function requestedBackendOperation(op: string | null): string | null {
  if (!op) return null;
  const row = api.lookupRow('shipment_amend_op', op) as
    | { metadata?: { backend_operation?: unknown; is_valid_op?: unknown } }
    | null;
  if (row?.metadata?.is_valid_op !== true) return null;
  const backendOperation = row.metadata.backend_operation;
  return typeof backendOperation === 'string' && backendOperation.length > 0
    ? backendOperation
    : null;
}

function readRequestedPayload(task: AmendTaskRow): Record<string, unknown> {
  const payload = task.metadata?.requested_payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
}

export function buildAmendMutationArgs(task: AmendTaskRow, dryRun?: boolean) {
  const op = readRequestedOp(task);
  const backendOperation = requestedBackendOperation(op);
  if (!op || !backendOperation) return null;
  const shipmentId = task.shipment_id?.trim();
  if (!shipmentId) return null;
  return {
    shipmentId,
    op: backendOperation,
    payload: readRequestedPayload(task),
    ...(dryRun !== undefined ? { dryRun } : {}),
  };
}

export function canEditAmendReviewStatus(canWriteTasks: boolean, canCompleteTasks: boolean): boolean {
  void canWriteTasks;
  return canCompleteTasks;
}

function stablePayloadKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stablePayloadKey).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stablePayloadKey((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function summarizeReviewValue(value: unknown, t: Translate = englishT, tCount: TranslateCount = englishTCount): string {
  if (value == null || value === '') return t('amendCancel.values.notSet');
  if (typeof value === 'boolean') return value ? t('common.yes') : t('common.no');
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.replace(/[_-]+/g, ' ');
  if (typeof value === 'object') return formatPayloadCount(value, tCount);
  return String(value);
}

function summarizeReviewEntries(value: unknown, t: Translate = englishT, tCount: TranslateCount = englishTCount): Array<{ key: string; value: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .slice(0, 8)
    .map(([key, raw]) => ({
      key,
      value: summarizeReviewValue(raw, t, tCount),
    }));
}

export function canUseBatchForRequests(rows: AmendTaskRow[], t: Translate = englishT): { ok: true; op: string; payload: Record<string, unknown>; ids: string[] } | { ok: false; reason: string } {
  const prepared = rows
    .map((row) => {
      const args = buildAmendMutationArgs(row);
      return args && args.shipmentId ? { row, args } : null;
    })
    .filter(Boolean) as Array<{ row: AmendTaskRow; args: NonNullable<ReturnType<typeof buildAmendMutationArgs>> }>;
  if (prepared.length !== rows.length || prepared.length === 0) {
    return { ok: false, reason: t('amendCancel.batch.missing') };
  }
  const first = prepared[0]!.args;
  const firstPayload = stablePayloadKey(first.payload);
  const sameContract = prepared.every(({ args }) => args.op === first.op && stablePayloadKey(args.payload) === firstPayload);
  if (!sameContract) {
    return { ok: false, reason: t('amendCancel.batch.mixed') };
  }
  if (first.op !== 'cancel' && first.op !== 'reschedule') {
    return { ok: false, reason: t('amendCancel.batch.individual') };
  }
  return {
    ok: true,
    op: first.op,
    payload: first.payload,
    ids: prepared.map(({ args }) => args.shipmentId),
  };
}

export function shipmentFocusPath(task: AmendTaskRow): string | null {
  const shipmentId = task.shipment_id?.trim();
  if (!shipmentId) return null;
  return `/operate/shipments?focus=${encodeURIComponent(shipmentId)}`;
}

// W79 (Cycle F-R-19) closure — `next_status` for review-queue transitions
// resolves through canonical `task_action_kind.next_status` SSOT instead of
// inline `'completed'`/`'rejected'` literals. Adding/renaming a terminal
// status (e.g., a future `withdrawn` action) is then a single seed update.
// Strict no-fallback: if the canonical row is missing `next_status`, the
// empty string surfaces as a loud RPC error instead of a silent default.
// AGENTS.md §2 (ZERO HARDCODING) + §4 (SSOT) + §6 (row-driven).
function taskActionNextStatus(kind: 'approve' | 'reject'): string {
  const row = api.lookupRow('task_action_kind', kind) as
    | { next_status?: string; metadata?: { next_status?: string } }
    | null;
  return row?.next_status ?? row?.metadata?.next_status ?? '';
}

export function AmendCancelModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const { scope } = useIdentity();
  const go = useConsoleNavigator();
  const canRead = useCapability(CAP.SHIPMENTS_READ);
  const canWriteTasks = useCapability(CAP.TASKS_WRITE);
  const canCompleteTasks = useCapability(CAP.TASKS_COMPLETE);
  const canTransitionTask = canEditAmendReviewStatus(canWriteTasks, canCompleteTasks);
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);
  const drawer = useDrawer();
  const transition = useTransitionTask();
  const amend = useShipmentAmendCancel();
  const batchOp = useShipmentBatchOp();

  const { data: tasksData, isLoading } = useTasks({ task_type: 'shipment_amend_review' }, readQueryOptions);
  const queue = useMemo(() => (tasksData ?? []) as AmendTaskRow[], [tasksData]);
  const openedFocusRef = useRef<string | null>(null);
  // The open panel puts its check here, so "Check again" refreshes what the panel shows.
  const recheckRef = useRef<(() => Promise<void>) | null>(null);
  const format = useAmendFormat();
  const shipmentIds = useMemo(() => queue.map((row) => row.shipment_id?.trim() ?? ''), [queue]);
  const currentValues = useCurrentValues(shipmentIds, canRead);

  const columns: Array<DataTableColumn<AmendTaskRow>> = useMemo(
    () => [
      {
        key: 'id',
        label: t('amendCancel.columns.task'),
        sortable: true,
        render: (raw: unknown, row: AmendTaskRow) => compactReference(row.reference ?? row.task_id ?? raw),
      },
      { key: 'shipment_id', label: t('amendCancel.columns.shipment'), sortable: true, filterable: true, render: compactReference },
      {
        key: 'op',
        label: t('amendCancel.columns.operation'),
        sortable: true,
        filterable: true,
        render: (_raw: unknown, row: AmendTaskRow) => {
          const op = readRequestedOp(row);
          // W54-C — render an explicit `(metadata missing)` chip when
          // canonical `tasks.metadata.requested_op` is absent.
          return op
            ? <Chip size="xs" label={requestedOpLabel(op, t)} />
            : <Chip size="xs" kind="warn" label={t('amendCancel.metadataMissing')} />;
        },
      },
      {
        key: 'change_now',
        label: t('amendCancel.columns.now'),
        render: (_raw: unknown, row: AmendTaskRow) => (
          <AmendCell side="now" changes={amendChanges(readRequestedOp(row), readRequestedPayload(row), currentValues.get(row.shipment_id?.trim() ?? '') ?? {}, format)} />
        ),
      },
      {
        key: 'change_new',
        label: t('amendCancel.columns.next'),
        render: (_raw: unknown, row: AmendTaskRow) => (
          <AmendCell side="next" changes={amendChanges(readRequestedOp(row), readRequestedPayload(row), {}, format)} />
        ),
      },
      {
        key: 'requested_by',
        label: t('amendCancel.columns.requestedBy'),
        sortable: true,
        filterable: true,
        render: (_raw: unknown, row: AmendTaskRow) => {
          const requestedBy = readRequestedBy(row);
          return <span>{requestedBy ? <bdi>{requestedByLabel(requestedBy, t)}</bdi> : t('amendCancel.values.notRecorded')}</span>;
        },
      },
      { key: 'sla_due_at', label: t('amendCancel.columns.due'), format: 'datetime', sortable: true },
      { key: 'status', label: t('amendCancel.columns.status'), sortable: true, filterable: true, lookup: 'task_status', editable: canTransitionTask },
    ],
    [canTransitionTask, currentValues, format, t],
  );

  function openAmendDrawer(row: AmendTaskRow) {
    drawer.open({
      title: `${compactReferenceText(row.reference ?? row.task_id ?? row.id)} · ${compactReferenceText(row.shipment_id)}`,
      size: 'lg',
      body: <AmendDrawerBody task={row} listed={currentValues.get(row.shipment_id?.trim() ?? '') ?? {}} />,
      footer: <AmendDrawerFooter task={row} />,
    });
  }

  const openAmendDrawerStable = useLatestCallback(openAmendDrawer);
  const urlSource = useUrlSource();
  const focusParam = readUrlParam('focus', urlSource);
  useEffect(() => {
    const focus = focusParam;
    if (!focus || isLoading || openedFocusRef.current === focus) return;
    const match = queue.find((row) => row.id === focus || row.task_id === focus || row.shipment_id === focus);
    if (!match) return;
    openedFocusRef.current = focus;
    openAmendDrawerStable(match);
  }, [focusParam, isLoading, queue, openAmendDrawerStable]);

  // Drawer body — runs the dry-run on mount and renders the live diff +
  // resolved policy values from the response. No hardcoded values.
  function AmendDrawerBody({ task, listed }: { task: AmendTaskRow; listed: CurrentValues }) {
    const { t, tCount, fmtDateTime } = useI18n();
    const format = useAmendFormat();
    const op = readRequestedOp(task);
    const requestedBy = readRequestedBy(task);
    const [preview, setPreview] = useState<{
      workflow_template?: string;
      diff?: unknown;
      settings_resolution_id?: string;
      // Sent by the server with a check, not by the sample data.
      current_values?: CurrentValues;
      lock_state?: { allowed?: boolean };
    } | null>(null);
    const [error, setError] = useState<string | null>(null);

    const runDryRun = useLatestCallback(async (targetTask: AmendTaskRow) => {
      const args = buildAmendMutationArgs(targetTask, true);
      if (!args) return { skipped: true as const };
      const res = await amend.mutateAsync(args);
      return { skipped: false as const, res: res as typeof preview };
    });
    const formatPreviewError = useLatestCallback((cause: unknown) =>
      // The server names the closed route; every other refusal keeps the general text.
      cause instanceof Error && cause.message === 'shipment_route_frozen'
        ? t('shipments.policy.routeFrozen')
        : t('amendCancel.drawer.previewError'));

    // Checks the change without applying it, when the panel opens and again on
    // "Check again". The newest check wins; a closed panel takes no result.
    // W54-C — only when canonical metadata.requested_op is present. NO inference fallback.
    const checkRef = useRef(0);
    const check = useLatestCallback(async () => {
      const mine = ++checkRef.current;
      setError(null);
      setPreview(null);
      try {
        const result = await runDryRun(task);
        if (mine === checkRef.current && !result.skipped) setPreview(result.res);
      } catch (cause) {
        if (mine === checkRef.current) setError(formatPreviewError(cause));
      }
    });
    useEffect(() => {
      if (!op) return undefined;
      const checks = checkRef;
      recheckRef.current = check;
      void check();
      return () => {
        checks.current += 1;
        recheckRef.current = null;
      };
    }, [op, task, check]);

    if (!op) {
      return (
        <StateView
          kind="error"
          title={t('amendCancel.drawer.missingTitle')}
          hint={t('amendCancel.drawer.missingHint')}
        />
      );
    }

    const changes = amendChanges(op, readRequestedPayload(task), { ...listed, ...preview?.current_values }, format);
    const reason = readRequestedPayload(task).reason;
    const extra = preview?.diff != null ? summarizeReviewEntries(preview.diff, t, tCount) : [];
    const checks = [
      { key: 'rules', label: t('amendCancel.drawer.rulesPassed'), done: Boolean(preview?.settings_resolution_id || preview?.lock_state?.allowed) },
      { key: 'ready', label: t('amendCancel.drawer.readyToApply'), done: Boolean(preview?.workflow_template) },
    ];

    return (
      <div className="amend-panel">
        <section>
          <h4 className="eyebrow">{requestedOpLabel(op, t)}</h4>
          <AmendChangeCards changes={changes} />
        </section>
        <section aria-live="polite">
          <h4 className="eyebrow">{t('amendCancel.drawer.checks')}</h4>
          {error ? (
            <div className="state state--denied">
              <p className="state__hint">{error}</p>
            </div>
          ) : preview ? (
            <ul className="amend-checks">
              {checks.map((item) => (
                <li key={item.key}>
                  <span className={item.done ? 'is-done' : undefined}><Icon name={item.done ? 'check' : 'warn'} size={16} /></span>
                  {item.label}{item.done ? null : <span className="state__hint">{t('amendCancel.drawer.notConfirmed')}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="state__hint">{t('amendCancel.values.checking')}</p>
          )}
        </section>
        <section>
          <h4 className="eyebrow">{t('amendCancel.drawer.request')}</h4>
          <Kv k={t('amendCancel.columns.requestedBy')} v={requestedBy ? <bdi>{requestedByLabel(requestedBy, t)}</bdi> : t('amendCancel.values.notRecorded')} />
          {typeof reason === 'string' && reason.trim() ? (
            <Kv k={t('amendCancel.drawer.reason')} v={<bdi>{reason.trim().replace(/_/g, ' ')}</bdi>} />
          ) : null}
          {task.sla_due_at ? <Kv k={t('amendCancel.columns.due')} v={fmtDateTime(task.sla_due_at)} /> : null}
        </section>
        {extra.length > 0 ? (
          <details className="amend-details">
            <summary>{t('amendCancel.drawer.sent')}</summary>
            {extra.map((entry) => (
              <Kv key={entry.key} k={<bdi>{entry.key.replace(/[_-]+/g, ' ')}</bdi>} v={<bdi>{entry.value}</bdi>} />
            ))}
          </details>
        ) : null}
      </div>
    );
  }

  function AmendDrawerFooter({ task }: { task: AmendTaskRow }) {
    const t = useT();
    const op = readRequestedOp(task);
    const mutationArgs = buildAmendMutationArgs(task);
    // W54-C — actions disabled when canonical requested_op is missing.
    const opMissing = !op || !mutationArgs;
    // One decision at a time: a second click must not send the change twice.
    const [busy, setBusy] = useState(false);
    const once = (run: () => Promise<void>) => async () => {
      if (busy) return;
      setBusy(true);
      try {
        await run();
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="amend-footer">
        <Button
          label={t('common.reject')}
          iconName="close"
          kind="ghost"
          capability={CAP.TASKS_COMPLETE}
          disabled={busy}
          onClick={once(async () => {
            await transition.mutateAsync({ taskId: task.id, transition: { next_status: taskActionNextStatus('reject') } });
            pushToast(t('amendCancel.toast.rejected'), 'info');
            drawer.close();
          })}
        />
        <Button
          label={t('amendCancel.actions.previewAgain')}
          iconName="refresh"
          kind="ghost"
          disabled={opMissing || busy}
          onClick={once(async () => {
            await recheckRef.current?.();
          })}
        />
        <Button
          label={t('amendCancel.actions.applyChange')}
          iconName="check"
          kind="primary"
          capabilities={[CAP.SHIPMENTS_WRITE, CAP.TASKS_COMPLETE]}
          disabled={opMissing || busy}
          onClick={once(async () => {
            const args = buildAmendMutationArgs(task);
            if (!args) return;
            const res = await amend.mutateAsync(args);
            // W54-C — strict no-fallback: surface a danger toast when
            // canonical workflow_run_id is missing.
            const wf = (res as { workflow_run_id?: string }).workflow_run_id;
            if (!wf) {
              pushToast(t('amendCancel.toast.notStarted'), 'danger');
              return;
            }
            pushToast(t('amendCancel.toast.started'), 'good');
            // After apply, transition the review task to completed so the
            // queue reflects reality.
            await transition.mutateAsync({ taskId: task.id, transition: { next_status: taskActionNextStatus('approve') } });
            drawer.close();
          })}
        />
      </div>
    );
  }

  // W54-C — strict no-fallback. Missing canonical
  // shipment_operation_policy keys surface as a loud StateView in the
  // drawer, NOT a silent default to inline 'route_freeze'/24-hour
  // literals.
  async function openPreflightPolicy() {
    try {
      const res = await api.resolveSettings('shipment_operation_policy', { tenant_id: scope.tenant?.id });
      const value = (res as { value?: Record<string, unknown> }).value ?? {};
      const resolvedFrom = (res as { resolved_from?: string }).resolved_from ?? '—';
      const lockAfter =
        (value.amend_lock_after as string | undefined) ??
        ((value.modify as Record<string, unknown> | undefined)?.lock_after as string | undefined);
      const cancelWindowHours =
        (value.cancel_window_hours as number | undefined) ??
        ((value.delete as Record<string, unknown> | undefined)?.window_hours as number | undefined);
      if (lockAfter == null || cancelWindowHours == null) {
        drawer.open({
          title: t('amendCancel.policy.title'),
          body: (
            <StateView
              kind="error"
              title={t('amendCancel.policy.incompleteTitle')}
              hint={t('amendCancel.policy.incompleteHint')}
            />
          ),
        });
        return;
      }
      drawer.open({
        title: t('amendCancel.policy.title'),
        body: (
          <div>
            <Kv k={t('amendCancel.policy.lockAfter')} v={<bdi>{catalogLabel(t, 'amendCancel.policy.lock', lockAfter) ?? lockAfter.replace(/_/g, ' ')}</bdi>} />
            <Kv k={t('amendCancel.policy.cancelWindow')} v={fmtNumber(Number(cancelWindowHours), { style: 'unit', unit: 'hour', unitDisplay: 'long' })} />
            <Kv k={t('amendCancel.policy.setBy')} v={policyScopeLabel(resolvedFrom, t)} />
          </div>
        ),
      });
    } catch {
      pushToast(t('amendCancel.toast.policyFailed'), 'warn');
    }
  }

  const pills: ReactNode[] = [
    // W56-C closure — `scopeType="tenant"` is the canonical resource-tier literal
    // (amend/cancel review queue scopes via current_user_org_id()).
    // `scopeId` is identity-derived. See shipments.tsx top-of-file SSOT note.
    <ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />,
    <Chip key="seam" size="xs" label={t('amendCancel.seamChip')} />,
  ];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="amendCancel" />
        <StateView
          kind="denied"
          capability={CAP.SHIPMENTS_READ}
          hint={t('amendCancel.denied')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="amendCancel"
        pills={pills}
        actions={[
          <Button
            key="preflight"
            label={t('amendCancel.preflight')}
            iconName="settings"
            kind="ghost"
            onClick={openPreflightPolicy}
          />,
          <ShipmentReturnButton key="return" />,
        ]}
      />

      {isLoading ? (
        <StateView kind="loading" />
      ) : (
        <DataTable<AmendTaskRow>
          columns={columns}
          rows={queue}
          viewKey="amend_cancel_queue"
          legacyColumnKeyMap={AMEND_QUEUE_LEGACY_COLUMN_KEYS}
          entityKind="amend_request"
          onRowClick={openAmendDrawer}
          rowDeepLink={(r) => `/operate/amend-cancel?focus=${encodeURIComponent(r.id)}`}
          onCellEdit={canTransitionTask
            ? async (row, key, val) => {
                if (key === 'status') {
                  await transition.mutateAsync({ taskId: row.id, transition: { next_status: String(val) } });
                }
                return { ok: true };
              }
            : undefined}
          rowActions={[
            { label: t('amendCancel.actions.openReview'), icon: 'eye', onClick: openAmendDrawer },
            {
              label: t('amendCancel.actions.previewChange'),
              icon: 'check',
              onClick: async (r) => {
                // W54-C — strict no-fallback. NO inline 'tpl_amend_cancel'.
                const op = readRequestedOp(r);
                if (!op) {
                  pushToast(t('amendCancel.toast.missingPreview'), 'danger');
                  return;
                }
                const args = buildAmendMutationArgs(r, true);
                if (!args) return;
                const res = await amend.mutateAsync(args);
                const tpl = (res as { workflow_template?: string }).workflow_template;
                if (!tpl) {
                  pushToast(t('amendCancel.toast.notConfigured'), 'danger');
                  return;
                }
                pushToast(t('amendCancel.toast.previewReady'), 'info');
              },
            },
            {
              label: t('amendCancel.actions.applyChange'),
              icon: 'play',
              kind: 'primary',
              capabilities: [CAP.SHIPMENTS_WRITE, CAP.TASKS_COMPLETE],
              onClick: async (r) => {
                // W54-C — strict no-fallback. NO inline 'wfr_unknown'.
                const op = readRequestedOp(r);
                if (!op) {
                  pushToast(t('amendCancel.toast.missingApply'), 'danger');
                  return;
                }
                const args = buildAmendMutationArgs(r);
                if (!args) return;
                const res = await amend.mutateAsync(args);
                const wf = (res as { workflow_run_id?: string }).workflow_run_id;
                if (!wf) {
                  pushToast(t('amendCancel.toast.notStarted'), 'danger');
                  return;
                }
                pushToast(t('amendCancel.toast.started'), 'good');
                await transition.mutateAsync({ taskId: r.id, transition: { next_status: taskActionNextStatus('approve') } });
              },
            },
            {
              label: t('amendCancel.actions.openShipment'),
              icon: 'right',
              onClick: (r) => {
                const path = shipmentFocusPath(r);
                if (!path) {
                  pushToast(t('amendCancel.toast.missingShipment'), 'danger');
                  return;
                }
                go(path);
              },
            },
            {
              label: t('common.reject'),
              icon: 'close',
              kind: 'danger',
              capability: CAP.TASKS_COMPLETE,
              onClick: async (r) => {
                await transition.mutateAsync({ taskId: r.id, transition: { next_status: taskActionNextStatus('reject') } });
                pushToast(t('amendCancel.toast.rejected'), 'warn');
              },
            },
          ]}
          bulkActions={[
            {
              label: t('amendCancel.actions.bulkPreview'),
              icon: 'check',
              kind: 'ghost',
              onClick: async (rs) => {
                const batch = canUseBatchForRequests(rs, t);
                if (batch.ok) {
                  await batchOp.mutateAsync({
                    ids: batch.ids,
                    op: batch.op,
                    payload: batch.payload,
                    dryRun: true,
                  });
                } else {
                  const args = rs.map((r) => buildAmendMutationArgs(r, true));
                  if (args.some((arg) => !arg)) {
                    pushToast(batch.reason, 'danger');
                    return;
                  }
                  await Promise.all(args.map((arg) => amend.mutateAsync(arg!)));
                }
                pushToast(tCount('amendCancel.toast.previewed', rs.length), 'info');
              },
            },
            {
              label: t('amendCancel.actions.bulkApply'),
              icon: 'play',
              kind: 'primary',
              capabilities: [CAP.SHIPMENTS_WRITE, CAP.TASKS_COMPLETE],
              onClick: async (rs) => {
                const batch = canUseBatchForRequests(rs, t);
                if (batch.ok) {
                  await batchOp.mutateAsync({
                    ids: batch.ids,
                    op: batch.op,
                    payload: batch.payload,
                  });
                } else {
                  const args = rs.map((r) => buildAmendMutationArgs(r));
                  if (args.some((arg) => !arg)) {
                    pushToast(batch.reason, 'danger');
                    return;
                  }
                  await Promise.all(args.map((arg) => amend.mutateAsync(arg!)));
                }
                pushToast(tCount('amendCancel.toast.startedRuns', rs.length), 'good');
                await Promise.all(
                  rs.map((r) => transition.mutateAsync({ taskId: r.id, transition: { next_status: taskActionNextStatus('approve') } })),
                );
              },
            },
          ]}
        />
      )}

      {drawer.node}
    </div>
  );
}

interface KvProps { k: ReactNode; v: ReactNode }
function Kv({ k, v }: KvProps) {
  return (
    <div style={{ display: 'flex', padding: '4px 0', borderBottom: '1px solid var(--line)', fontSize: '11.5px' }}>
      <span style={{ color: 'var(--ink-3)', minWidth: '160px' }}>{k}</span>
      <span>{v}</span>
    </div>
  );
}
