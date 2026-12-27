// pickups.tsx — TS/React port of demo-v2/assets/js/modules/op-pickups.js
// First-mile orchestration: Requests / Waves / Failures.
// Backed by api.pickup_requests_list_v1 / api.pickup_waves_list_v1 /
// api.pickup_failures_list_v1 / api.create_pickup_wave_v1 /
// api.assign_pickup_wave_v1 (canonical migrations 202603191130 + 202603191730).
//
// CLAIM C hardening sweep + CLAIM-C-FIX (this file):
//   • capability fix: BOTH create_pickup_wave_v1 AND assign_pickup_wave_v1
//     require `fleet.write` (NOT `pickups.write`, which does not exist in any
//     migration). See migration 202603191130_pickup_batch2_foundation_v1.sql
//     line 1581-1582 (create) and line 1982-1983 (assign).
//   • create_pickup_wave_v1 payload key is canonical `shipment_ids` (NOT
//     `request_ids`). See same migration line 1586/1610.
//   • create_pickup_wave_v1 now passes organization_id from current scope
//     (canonical RPC requires it; empty {} payload would fail in production).
//   • assign_pickup_wave_v1 goes through PickupAssignForm, which offers only
//     active drivers and vehicles and approved partners (#1735).
//   • removed unbacked "Mark as resolved" failure action (no backing RPC).
//   • wired "Add to wave…" → opens picker and calls create_pickup_wave_v1.
//   • wired "Reschedule pickup" → pickup_request_reschedule_v1.
//   • wired "Open wave detail" → drawer with route_run summary + bulk actions.
//   • wired "Retry now" / Bulk retry on failures → create_pickup_wave_v1.
//   • wired "Open original request" → hash deep-link to /operate/shipments.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import {
  usePickupRequests,
  usePickupWaves,
  usePickupFailures,
} from '@/lib/queries';
import { pushToast } from '@/components/toastStore';
import { useCapability, useIdentity } from '@/lib/identity';
import { useLabelledPickupRows } from '@/lib/field-operations-queries';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { englishT, fill, useI18n, useT, useTCount, type Translate } from '@/lib/i18n';
import { isInternalId, nameOrWord } from '@/lib/display-text';
import { formatRunDisplayId } from '@/lib/run-display-id';
import { compactReferenceToken } from './shipment-display';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { openShipmentContextDrawer } from '@/modules/operate/shipment-drawer';
import { createPickupWaveStrict, type CreatePickupWaveResult } from './pickup-commands';
import { PickupAssignForm, type PickupAssignResult } from './pickup-assign-form';
import { PickupRescheduleForm } from './pickup-reschedule-form';
import { CreatePickupRequestBody, type PickupRequestReadback } from './pickup-request-form';
import { LookupChip, PhoneRow, QueueTabs } from './queue-ui';
import { usePhone } from '@/lib/usePhone';

type TabId = 'requests' | 'waves' | 'failures';

// Wave 6 schema-drift remediation (OPERATIONS Sections 7-10):
// FE row interfaces annotated against canonical pickup tables and RPC
// projections. Migration cite: api.pickup_requests_list_v1 / pickup_waves_list_v1 /
// pickup_failures_list_v1 (supabase/migrations/202603191730_pickup_api_list_rpcs_v1.sql).
// See __audit__/SCHEMA-DRIFT/OPERATIONS.md §7-§10.
//
// W17-3 (12 deferred RENAMEs applied):
//   `api.pickup_requests_list_v1` (migration line 65-98) RETURNS TABLE with
//     `organization_id, client_id, sender_id, shipment_id, tracking_number,
//     client_reference_number, carrier_reference_number, status, box_count,
//     requested_window_start_at, requested_window_end_at, origin_address_id,
//     ...`. FE row interface now mirrors the canonical column shape:
//     `request_id`        → `shipment_id`                  (canonical FK)
//     `sender`            → `sender_id`                     (uuid; display via senders join at render time)
//     `client`            → `client_id`                     (uuid; display via clients join at render time)
//     `expected_at`       → `requested_window_start_at`    (canonical column)
//     `package_count`     → `box_count`                     (canonical column)
//   `api.pickup_waves_list_v1` (migration line 215-348) RETURNS TABLE with
//     `organization_id, branch_id, route_run_id, status, planned_*,
//     driver_user_id, vehicle_id, pickup_wave, pickup_assignment,
//     pickup_stop_count, total_box_count, shipments`. FE row interface now
//     mirrors the canonical column shape:
//     `wave_id`           → REMOVED (display label only; canonical is route_run_id)
//     `hub`               → `branch_id`                     (uuid; display via branches join at render time)
//     `driver`            → `driver_user_id`                (uuid; display via users join at render time)
//     `requests`          → `pickup_stop_count`             (canonical column)
//     `package_count`     → `total_box_count`               (canonical column)
//   `api.pickup_failures_list_v1` (migration line 350-…) RETURNS TABLE with
//     `organization_id, client_id, sender_id, shipment_id, tracking_number,
//     status, failed_at, failure_reason, failure_action_data, followup_tasks,
//     pickup_request`. FE row interface now mirrors the canonical column
//     shape:
//     `request_id`        → `shipment_id`                   (canonical FK to originating shipment)
//     `reason`            → `failure_reason`                (canonical column)
interface PickupRequestRow extends Record<string, unknown> {
  id: string;                       // SSOT: pickup_requests.id (RPC-projected)
  shipment_id: string;              // SSOT: pickup_requests_list_v1.shipment_id (canonical FK)
  sender_id: string;                // SSOT: pickup_requests_list_v1.sender_id (uuid; display via senders join)
  client_id: string;                // SSOT: pickup_requests_list_v1.client_id (uuid; display via clients join)
  tracking_number?: string | null;  // SSOT: pickup_requests_list_v1.tracking_number
  client_reference_number?: string | null; // SSOT: pickup_requests_list_v1.client_reference_number
  requested_window_start_at: string; // SSOT: pickup_requests_list_v1.requested_window_start_at (canonical)
  requested_window_end_at?: string | null; // SSOT: pickup_requests_list_v1.requested_window_end_at (canonical)
  sender_label?: string | null;     // SSOT: pickup_relationship_labels_v1
  client_label?: string | null;     // SSOT: pickup_relationship_labels_v1
  box_count: number;                // SSOT: pickup_requests_list_v1.box_count (canonical)
  status: string;                   // SSOT: pickup_requests_list_v1.status (canonical)
}

interface PickupWaveRow extends Record<string, unknown> {
  id: string;                       // SSOT: pickup_waves.id
  // W17-3: `wave_id` REMOVED — was a synthesized display label only. The
  // canonical pickup wave identifier is `route_run_id` per migration
  // 202603191130_pickup_batch2_foundation_v1.sql line 1940
  // (`assign_pickup_wave_v1` requires `route_run_id`). Display labels are
  // formatted at render time via `waveDisplayLabel(row)`.
  route_run_id?: string;            // SSOT: pickup_waves_list_v1.route_run_id (canonical)
  branch_id: string;                // SSOT: pickup_waves_list_v1.branch_id (uuid; display via branches join)
  driver_user_id: string;           // SSOT: pickup_waves_list_v1.driver_user_id (uuid; display via users join)
  vehicle_id?: string | null;       // SSOT: pickup_waves_list_v1.vehicle_id
  pickup_assignment?: {             // SSOT: pickup_waves_list_v1.pickup_assignment
    assignment_mode?: string | null;
    partner?: { partner_name?: string | null } | null;
  } | null;
  branch_label?: string | null;     // SSOT: pickup_relationship_labels_v1
  driver_label?: string | null;     // SSOT: pickup_relationship_labels_v1
  vehicle_label?: string | null;    // SSOT: pickup_relationship_labels_v1
  pickup_stop_count: number;        // SSOT: pickup_waves_list_v1.pickup_stop_count (canonical)
  total_box_count: number;          // SSOT: pickup_waves_list_v1.total_box_count (canonical)
  status: string;                   // SSOT: pickup_waves_list_v1.status (canonical)
}

// W13-2: dropped fictional `retry_strategy` per __audit__/SCHEMA-DRIFT/OPERATIONS.md §10
// (`pickup_failures_list_v1` has no `retry_strategy` column; retry is
// policy-resolved through `pickup_policy`).
// W17-3: applied 2 deferred RENAMEs — `request_id` → `shipment_id` (canonical
// FK to the originating shipment) and `reason` → `failure_reason` (canonical
// column). `api.pickup_failures_list_v1` (migration line 350-…) returns
// `shipment_id, tracking_number, status, failed_at, failure_reason,
// failure_action_data, followup_tasks, pickup_request`.
interface PickupFailureRow extends Record<string, unknown> {
  id: string;                       // SSOT: pickup_failures.id
  shipment_id: string;              // SSOT: pickup_failures_list_v1.shipment_id (canonical FK to originating shipment)
  tracking_number?: string | null;  // SSOT: pickup_failures_list_v1.tracking_number
  failure_reason: string;           // SSOT: pickup_failures_list_v1.failure_reason (canonical)
  failed_at: string;                // SSOT: pickup_failures_list_v1.failed_at (canonical)
}

/** The number people quote. Pickups without one show a short reference, never the full id. */
function pickupReference(row: { shipment_id: string; tracking_number?: string | null }, t: Translate): string {
  return row.tracking_number || (isInternalId(row.shipment_id) ? compactReferenceToken(row.shipment_id, t('pickups.columns.request'), t) : row.shipment_id);
}

export function PickupsModule() {
  const t = useT();
  const { scope } = useIdentity();
  const canRead = useCapability(CAP.PICKUPS_READ);
  const [activeTab, setActiveTab] = useState<TabId>('requests');
  const [requestReadback, setRequestReadback] = useState<PickupRequestReadback | null>(null);
  const drawer = useDrawer();
  const modal = useModal();

  const requests = usePickupRequests<PickupRequestRow>(undefined, { enabled: canRead });
  const waves = usePickupWaves<PickupWaveRow>(undefined, { enabled: canRead });
  const failures = usePickupFailures<PickupFailureRow>(undefined, { enabled: canRead });
  const requestRows = useLabelledPickupRows('shipment', requests.data?.rows);
  const waveRows = useLabelledPickupRows('route', waves.data?.rows);

  useEffect(() => {
    if (!canRead) return;
    if (activeTab === 'requests') {
      void requests.refetch?.();
    } else if (activeTab === 'waves') {
      void waves.refetch?.();
    } else if (activeTab === 'failures') {
      void failures.refetch?.();
    }
  }, [canRead, activeTab, requests.refetch, waves.refetch, failures.refetch]);

  // organization_id is mandatory for create_pickup_wave_v1; pull from scope.
  const orgId = scope.tenant?.id ?? null;

  function openShipmentContext(shipmentId: string) {
    openShipmentContextDrawer(drawer, shipmentId, {}, t);
  }

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="pickups"
        />
        <StateView
          kind="denied"
          capability={CAP.PICKUPS_READ}
          hint={t('pickups.denied')}
        />
      </div>
    );
  }

  return (
    <div className="page queue-list">
      <PageHeader
        moduleKey="pickups"
        actions={[
          <Button
            key="create"
            label={t('pickups.createWave')}
            iconName="layers"
            kind="ghost"
            capability={CAP.FLEET_WRITE}
            onClick={() => {
              // Canonical create_pickup_wave_v1 requires non-empty shipment_ids
              // (migration 202603191130 line 1586/1610). The header button
              // routes to the Requests tab so the operator can pick which
              // requests to bundle into the new wave.
              setActiveTab('requests');
              pushToast(t('pickups.createWaveHint'), 'info');
            }}
          />,
          <Button
            key="create-request"
            label={t('pickups.createRequest')}
            iconName="plus"
            kind="primary"
            capability={CAP.SHIPMENTS_WRITE}
            testId="pickup-create-request-open"
            onClick={() => {
              setActiveTab('requests');
              drawer.open({
                title: t('pickups.createRequestTitle'),
                body: (
                  <CreatePickupRequestBody
                    orgId={orgId}
                    existingRequests={(requests.data?.rows ?? []) as PickupRequestRow[]}
                    onCreated={async (readback) => {
                      await Promise.all([
                        requests.refetch?.(),
                        waves.refetch?.(),
                        failures.refetch?.(),
                      ]);
                      setRequestReadback(readback);
                      drawer.close();
                    }}
                    onCancel={drawer.close}
                  />
                ),
              });
            }}
          />,
        ]}
      />

      <QueueTabs<TabId>
        label={t('pickups.tabs.label')}
        active={activeTab}
        onChange={setActiveTab}
        tabs={[
          { id: 'requests', label: t('pickups.tabs.requests'), count: requests.data?.rows.length },
          { id: 'waves', label: t('pickups.tabs.waves'), count: waves.data?.rows.length },
          { id: 'failures', label: t('pickups.tabs.failures'), count: failures.data?.rows.length },
        ]}
      />

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {activeTab === 'requests' ? (
          <RequestsTab
            data={requestRows ? { rows: requestRows } : undefined}
            loading={requests.isLoading}
            orgId={orgId}
            waves={waveRows ?? []}
            onChanged={() => {
              requests.refetch?.();
              waves.refetch?.();
              failures.refetch?.();
            }}
            modal={modal}
            drawer={drawer}
            onOpenShipment={openShipmentContext}
            requestReadback={requestReadback}
          />
        ) : null}
        {activeTab === 'waves' ? (
          <WavesTab
            data={waveRows ? { rows: waveRows } : undefined}
            loading={waves.isLoading}
            orgId={orgId}
            onChanged={() => waves.refetch?.()}
            drawer={drawer}
          />
        ) : null}
        {activeTab === 'failures' ? (
          <FailuresTab
            data={failures.data}
            loading={failures.isLoading}
            orgId={orgId}
            onChanged={() => {
              return Promise.all([
                failures.refetch?.(),
                waves.refetch?.(),
              ]);
            }}
            onOpenShipment={openShipmentContext}
          />
        ) : null}
      </div>

      {drawer.node}
      {modal.node}
    </div>
  );
}

interface ListShape<T> { rows: T[]; total?: number }

interface PickupRetryReadback {
  waveId: string;
  shipmentCount: number;
  rpc: string;
  source: string;
  refreshedAt: string;
}

interface PickupWaveReadback {
  title: string;
  waveId: string;
  shipmentCount?: number;
  waveCount?: number;
  driverLabel?: string;
  rpc: string;
  source: string;
  result: string;
  refreshedAt: string;
}

function pushPickupWaveFailure(error: unknown, t: Translate = englishT) {
  pushToast(t('pickups.toast.waveFailed'), 'danger');
}

function RequestsTab({
  data,
  loading,
  orgId,
  waves,
  onChanged,
  modal,
  drawer,
  onOpenShipment,
  requestReadback,
}: {
  data: ListShape<PickupRequestRow> | undefined;
  loading: boolean;
  orgId: string | null;
  waves: PickupWaveRow[];
  onChanged: () => void | Promise<unknown>;
  modal: ReturnType<typeof useModal>;
  drawer: ReturnType<typeof useDrawer>;
  onOpenShipment: (shipmentId: string) => void;
  requestReadback: PickupRequestReadback | null;
}) {
  const t = useT();
  const tCount = useTCount();
  const go = useConsoleNavigator();
  const [waveReadback, setWaveReadback] = useState<PickupWaveReadback | null>(null);
  const phone = usePhone();
  const { fmtDateTime } = useI18n();
  const columns: Array<DataTableColumn<PickupRequestRow>> = useMemo(() => {
    const senderLabel = (row: PickupRequestRow) =>
      row.sender_label || (row.sender_id ? nameOrWord(row.sender_id, t('pickups.columns.unnamedSender')) : '');
    const clientLabel = (row: PickupRequestRow) =>
      row.client_label || (row.client_id ? nameOrWord(row.client_id, t('pickups.columns.unnamedClient')) : '');
    return [
      // W17-3: column keys aligned to canonical pickup_requests_list_v1 columns.
      {
        key: 'shipment_id',
        phone: 'row',
        label: t('pickups.columns.request'),
        mono: true,
        sortable: true,
        filterable: true,
        searchText: (row) => pickupReference(row, t),
        render: (_raw, row) => phone ? (
          <PhoneRow
            title={<bdi>{senderLabel(row) || clientLabel(row)}</bdi>}
            sub={<><bdi className="mono">{pickupReference(row, t)}</bdi> · {tCount('pickups.boxCount', row.box_count ?? 0)}</>}
            side={
              <>
                <LookupChip category="pickup_request_status" value={row.status} />
                {row.requested_window_start_at
                  ? <bdi>{fmtDateTime(row.requested_window_start_at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</bdi>
                  : null}
              </>
            }
          />
        ) : <bdi>{pickupReference(row, t)}</bdi>,
      },
      {
        key: 'sender_id',
        label: t('pickups.columns.sender'),
        sortable: true,
        filterable: true,
        searchText: (row) => senderLabel(row),
        render: (_raw, row) => (senderLabel(row) ? <bdi>{senderLabel(row)}</bdi> : '—'),
      },
      {
        key: 'client_id',
        label: t('pickups.columns.client'),
        sortable: true,
        filterable: true,
        searchText: (row) => clientLabel(row),
        render: (_raw, row) => (clientLabel(row) ? <bdi>{clientLabel(row)}</bdi> : '—'),
      },
      { key: 'requested_window_start_at', label: t('pickups.columns.expected'), format: 'datetime', sortable: true },
      { key: 'box_count', label: t('pickups.columns.packages'), align: 'right', type: 'number', sortable: true },
      {
        key: 'status',
        label: t('pickups.columns.status'),
        sortable: true,
        filterable: true,
        lookup: 'pickup_request_status',
      },
    ];
  }, [t, tCount, fmtDateTime, phone]);

  function openAddToWavePicker(rs: PickupRequestRow[]) {
    // W71-Operate (Cycle F-R-11) closure — assignable-wave gate resolves
    // through canonical `pickup_wave_status.metadata.is_assignable` instead
    // of an inline `'planned'` literal compare. Adding a new "accepts new
    // requests" status now flips a single seed flag rather than touching
    // call sites. AGENTS.md §2 (ZERO HARDCODING) + §6 (row-driven).
    const assignable = waves.filter(
      (w) => lookupRow('pickup_wave_status', w.status)?.metadata?.is_assignable === true,
    );
    drawer.open({
      title: tCount('pickups.requests.addToWaveTitle', rs.length),
      body: (
        <AddToWaveBody
          requests={rs}
          assignableWaves={assignable}
          orgId={orgId}
          onDone={async (readback) => {
            drawer.close();
            await onChanged();
            if (readback) setWaveReadback(readback);
          }}
        />
      ),
    });
  }

  function openReschedulePickup(r: PickupRequestRow) {
    modal.open({
      title: fill(t('pickups.requests.rescheduleTitle'), { id: pickupReference(r, t) }),
      body: (
        <PickupRescheduleForm
          request={r}
          onCancel={modal.close}
          onDone={() => {
            modal.close();
            void onChanged();
          }}
        />
      ),
    });
  }

  if (loading) return <StateView kind="loading" />;
  async function recordWaveReadback(
    res: CreatePickupWaveResult & { wave_id: string },
    shipmentCount: number,
    source: string,
  ) {
    await onChanged();
    setWaveReadback({
      title: t('pickups.waveStatus'),
      waveId: waveReferenceLabel(res.wave_id, t),
      shipmentCount,
      rpc: 'create_pickup_wave_v1',
      source,
      result: res.created === false ? t('pickups.waveReused') : t('pickups.waveCreated'),
      refreshedAt: new Date().toISOString(),
    });
  }
  return (
    <>
    {requestReadback ? (
      <div className="card" aria-label={t('pickups.requests.status')} style={{ marginBottom: '12px' }}>
        <div className="eyebrow">{t('pickups.requests.status')}</div>
        <div className="state__hint">{t('pickups.requests.createdRefreshed')}</div>
        <div className="state__hint" style={{ marginTop: '6px' }}>
          <bdi>{requestReadback.trackingNumber ?? requestReadback.clientReferenceNumber ?? t('pickups.requests.created')}</bdi>
        </div>
        <div className="state__hint">{t('pickups.requests.updated')} <bdi>{fmtDateTime(requestReadback.refreshedAt)}</bdi></div>
      </div>
    ) : null}
    {waveReadback ? <PickupWaveReadbackPanel readback={waveReadback} /> : null}
    <DataTable<PickupRequestRow>
      columns={columns}
      rows={data?.rows ?? []}
      viewKey="pickup_requests"
      entityKind="pickup_request"
      onRowClick={(r) => onOpenShipment(r.shipment_id)}
      rowDeepLink={(r) => `/operate/shipments?focus=${encodeURIComponent(r.shipment_id)}`}
      rowActions={[
        {
          label: t('pickups.requests.addToWave'),
          icon: 'plus',
          kind: 'primary',
          capability: CAP.FLEET_WRITE,
          onClick: (r) => openAddToWavePicker([r]),
        },
        {
          label: t('pickups.requests.reschedule'),
          icon: 'history',
          capability: CAP.SHIPMENTS_WRITE,
          onClick: openReschedulePickup,
        },
        {
          label: t('pickups.requests.viewSender'),
          icon: 'right',
          onClick: () => {
            go('/customers/senders');
          },
        },
      ]}
      bulkActions={[
        {
          label: t('pickups.requests.createFromSelected'),
          icon: 'plus',
          kind: 'primary',
          capability: CAP.FLEET_WRITE,
          onClick: async (rs) => {
            if (!orgId) {
              pushToast(t('pickups.toast.tenantRequiredWave'), 'warn');
              return;
            }
            // Canonical key is `shipment_ids` (migration 202603191130
            // line 1586/1610), NOT `request_ids`. The synthetic adapter
            // ignores its payload, so the wrong key would only surface in
            // production. Using `shipment_ids` keeps the FE swap-ready.
            // W17-3: row identity is now `shipment_id` (canonical FK).
            try {
              const res = await createPickupWaveStrict({
                organization_id: orgId,
                shipment_ids: rs.map((r) => r.shipment_id),
              });
              await recordWaveReadback(res, rs.length, 'request_bulk_create_wave');
              pushToast(tCount('pickups.toast.waveCreatedCount', rs.length), 'good');
            } catch (err) {
              pushPickupWaveFailure(err, t);
            }
          },
        },
        {
          label: t('pickups.requests.addToExisting'),
          icon: 'plus',
          capability: CAP.FLEET_WRITE,
          onClick: openAddToWavePicker,
        },
      ]}
    />
    </>
  );
}

function AddToWaveBody({
  requests,
  assignableWaves,
  orgId,
  onDone,
}: {
  requests: PickupRequestRow[];
  assignableWaves: PickupWaveRow[];
  orgId: string | null;
  onDone: (readback?: PickupWaveReadback) => void | Promise<void>;
}) {
  // W17-3: pickup wave canonical identifier is `route_run_id` (migration
  // 202603191130 line 1940). The synthesized `wave_id` display label was
  // dropped; we now use `route_run_id` as the radio value SSOT and format
  // the visible label via `waveDisplayLabel(w)`.
  const t = useT();
  const tCount = useTCount();
  const [pickedWave, setPickedWave] = useState<string>(assignableWaves[0]?.route_run_id ?? '__new__');
  const shipmentIds = requests.map((r) => r.shipment_id);

  return (
    <div>
      <p className="state__hint">
        {t('pickups.addToWave.intro')}
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '12px' }}>
        <label className="card" style={{ cursor: 'pointer' }}>
          <input
            type="radio"
            name="wave"
            value="__new__"
            checked={pickedWave === '__new__'}
            onChange={() => setPickedWave('__new__')}
            style={{ marginInlineEnd: '8px' }}
          />
          <strong>{t('pickups.addToWave.createNew')}</strong>
          <span className="mono" style={{ marginInlineStart: '8px', color: 'var(--ink-3)' }}>{tCount('pickups.addToWave.requestCount', shipmentIds.length)}</span>
        </label>
        {assignableWaves.map((w) => {
          const value = w.route_run_id ?? w.id;
          const label = waveDisplayLabel(w, t);
          return (
            <label key={value} className="card" style={{ cursor: 'pointer' }}>
              <input
                type="radio"
                name="wave"
                value={value}
                checked={pickedWave === value}
                onChange={() => setPickedWave(value)}
                style={{ marginInlineEnd: '8px' }}
              />
              <strong>{label}</strong>
              <bdi style={{ marginInlineStart: '8px' }}>{waveBranchLabel(w, t)}</bdi>
              <span className="mono" style={{ marginInlineStart: '8px', color: 'var(--ink-3)' }}>{fill(tCount('pickups.addToWave.waveCounts', w.pickup_stop_count), { packages: tCount('pickups.addToWave.packageCount', w.total_box_count) })}</span>
            </label>
          );
        })}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
        <Button label={t('common.cancel')} kind="ghost" onClick={() => void onDone()} />
        <Button
          label={t('common.confirm')}
          kind="primary"
          capability={CAP.FLEET_WRITE}
          onClick={async () => {
            if (!orgId) {
              pushToast(t('pickups.toast.tenantRequiredWave'), 'warn');
              void onDone();
              return;
            }
            // Canonical payload key is `shipment_ids` (migration 202603191130
            // line 1586/1610). When attaching to an existing wave we also
            // pass route_run_id so the RPC reuses that wave.
            const payload =
              pickedWave === '__new__'
                ? { organization_id: orgId, shipment_ids: shipmentIds }
                : { organization_id: orgId, shipment_ids: shipmentIds, route_run_id: pickedWave };
            try {
              const res = await createPickupWaveStrict(payload);
              pushToast(
                tCount(res.created === false ? 'pickups.toast.waveReusedCount' : 'pickups.toast.waveCreatedCount', shipmentIds.length),
                'good',
              );
              await onDone({
                title: t('pickups.waveStatus'),
                waveId: waveReferenceLabel(res.wave_id, t),
                shipmentCount: shipmentIds.length,
                rpc: 'create_pickup_wave_v1',
                source: pickedWave === '__new__' ? 'request_create_wave' : 'request_add_to_existing_wave',
                result: res.created === false ? t('pickups.waveReused') : t('pickups.waveCreated'),
                refreshedAt: new Date().toISOString(),
              });
            } catch (err) {
              pushPickupWaveFailure(err, t);
            }
          }}
        />
      </div>
    </div>
  );
}

// W17-3: helper to format a human-readable label for a pickup wave row.
// `wave_id` was a synthesized FE-only display string; the canonical SSOT is
// `route_run_id` (uuid). This helper preserves the operator-facing chip text
// without re-introducing the dropped column.
function waveReferenceLabel(id: string, t: Translate): string {
  return fill(t('pickups.waves.label'), { id: formatRunDisplayId(id) });
}

function waveDisplayLabel(w: PickupWaveRow, t: Translate = englishT): string {
  return waveReferenceLabel(w.route_run_id || w.id, t);
}

function waveBranchLabel(w: PickupWaveRow, t: Translate): string {
  if (w.branch_label) return w.branch_label;
  return w.branch_id ? nameOrWord(w.branch_id, t('pickups.waves.unnamedHub')) : t('pickups.waves.unassignedHub');
}

/** Who has the wave: our driver, or the partner it was given to. */
function waveDriverLabel(w: PickupWaveRow, t: Translate): string {
  if (w.driver_user_id) return w.driver_label || nameOrWord(w.driver_user_id, t('pickups.waves.unnamedDriver'));
  return w.pickup_assignment?.partner?.partner_name || t('pickups.waves.unassigned');
}

function WavesTab({
  data,
  loading,
  orgId,
  onChanged,
  drawer,
}: {
  data: ListShape<PickupWaveRow> | undefined;
  loading: boolean;
  orgId: string | null;
  onChanged: () => void | Promise<unknown>;
  drawer: ReturnType<typeof useDrawer>;
}) {
  const t = useT();
  const tCount = useTCount();
  const waveRows = useMemo(
    () =>
      (data?.rows ?? []).map((wave) => ({
        ...wave,
        branch_label: waveBranchLabel(wave, t),
        driver_label: waveDriverLabel(wave, t),
      })),
    [data?.rows, t],
  );
  const [assignmentReadback, setAssignmentReadback] = useState<PickupWaveReadback | null>(null);
  const phone = usePhone();

  const columns: Array<DataTableColumn<PickupWaveRow>> = useMemo(
    () => [
      // W17-3: column keys aligned to canonical pickup_waves_list_v1 columns.
      // `wave_id` was dropped (display label only); the canonical SSOT chip is
      // route_run_id (uuid) — surfaced in the Wave column with mono formatting.
      {
        key: 'route_run_id',
        phone: 'row',
        label: t('pickups.columns.wave'),
        mono: true,
        sortable: true,
        filterable: true,
        searchText: (row: PickupWaveRow) => formatRunDisplayId(row.route_run_id || row.id),
        render: (_raw: unknown, row: PickupWaveRow) => phone ? (
            <PhoneRow
              title={<bdi>{row.branch_label}</bdi>}
              sub={<><bdi>{row.driver_label}</bdi> · {tCount('pickups.boxCount', row.total_box_count ?? 0)}</>}
              side={<LookupChip category="pickup_wave_status" value={row.status} />}
            />
          ) : <bdi>{formatRunDisplayId(row.route_run_id || row.id)}</bdi>,
      },
      { key: 'branch_label', label: t('pickups.columns.hub'), sortable: true, filterable: true },
      { key: 'driver_label', label: t('pickups.columns.driver'), sortable: true, filterable: true },
      { key: 'pickup_stop_count', label: t('pickups.columns.requests'), align: 'right', type: 'number', sortable: true },
      { key: 'total_box_count', label: t('pickups.columns.packages'), align: 'right', type: 'number', sortable: true },
      {
        key: 'status',
        label: t('pickups.columns.status'),
        sortable: true,
        filterable: true,
        lookup: 'pickup_wave_status',
      },
    ],
    [t, tCount, phone],
  );

  function openAssign(waves: PickupWaveRow[]) {
    const [first] = waves;
    if (!first) return;
    const one = waves.length === 1;
    drawer.open({
      title: one
        ? fill(t('pickups.waves.assignTitle'), { wave: waveDisplayLabel(first, t) })
        : tCount('pickups.waves.assignTitleBulk', waves.length),
      body: (
        <PickupAssignForm
          key={waves.map((wave) => wave.id).join()}
          waves={waves}
          orgId={orgId}
          onAssigned={onChanged}
          onCancel={drawer.close}
          onDone={(result: PickupAssignResult) => {
            drawer.close();
            pushToast(fill(t('fieldOperations.assign.done'), { name: result.ownerLabel }), 'good');
            setAssignmentReadback({
              title: t('pickups.waves.assignmentStatus'),
              waveId: one ? waveReferenceLabel(result.waveId, t) : tCount('pickups.waves.count', result.count),
              waveCount: result.count,
              driverLabel: result.ownerLabel,
              rpc: 'assign_pickup_wave_v1',
              source: one ? 'wave_assign_driver' : 'wave_bulk_assign_driver',
              result: t('fieldOperations.assign.confirmed'),
              refreshedAt: new Date().toISOString(),
            });
          }}
        />
      ),
    });
  }

  function openWaveDetail(w: PickupWaveRow) {
    const hubLabel = waveBranchLabel(w, t);
    drawer.open({
      // W17-3: title resolves canonical branch_id chip (display via branches join
      // is deferred to G1 paired registry projection).
      title: `${waveDisplayLabel(w, t)} · ${hubLabel}`,
      size: 'lg',
      body: (
        <div>
          <h4 className="eyebrow">{t('pickups.waves.summary')}</h4>
          <div className="card">
            <Kv k={t('pickups.columns.wave')} v={<span className="mono">{waveDisplayLabel(w, t)}</span>} />
            <Kv k={t('pickups.waves.routeRun')} v={<bdi className="mono">{formatRunDisplayId(w.route_run_id) || '—'}</bdi>} />
            <Kv k={t('pickups.columns.hub')} v={<bdi>{hubLabel}</bdi>} />
            <Kv k={t('pickups.columns.driver')} v={<bdi>{waveDriverLabel(w, t)}</bdi>} />
            {w.vehicle_label ? <Kv k={t('fieldOperations.assign.vehicle')} v={<bdi>{w.vehicle_label}</bdi>} /> : null}
            <Kv k={t('pickups.columns.requests')} v={String(w.pickup_stop_count)} />
            <Kv k={t('pickups.columns.packages')} v={String(w.total_box_count)} />
            <Kv k={t('pickups.columns.status')} v={<LookupChip category="pickup_wave_status" value={w.status} />} />
          </div>
          <p className="state__hint" style={{ marginTop: '10px' }}>
            {t('pickups.waves.reviewHint')}
          </p>
        </div>
      ),
      footer: (
        <div style={{ display: 'flex', gap: '8px', width: '100%' }}>
          <div style={{ flex: 1 }} />
          <Button
            label={t('pickups.waves.assignDriverMenu')}
            iconName="user"
            kind="primary"
            capability={CAP.FLEET_WRITE}
            onClick={() => openAssign([w])}
          />
        </div>
      ),
    });
  }

  if (loading) return <StateView kind="loading" />;
  return (
    <>
      {assignmentReadback ? <PickupWaveReadbackPanel readback={assignmentReadback} ariaLabel={t('pickups.waves.assignmentStatus')} /> : null}
      <DataTable<PickupWaveRow>
        columns={columns}
        rows={waveRows}
        viewKey="pickup_waves"
        entityKind="pickup_wave"
        onRowClick={openWaveDetail}
        rowActions={[
          {
            label: t('pickups.waves.assignDriverMenu'),
            icon: 'user',
            kind: 'primary',
            capability: CAP.FLEET_WRITE,
            onClick: (r) => openAssign([r]),
          },
          { label: t('pickups.waves.openDetail'), icon: 'eye', onClick: openWaveDetail },
        ]}
        bulkActions={[
          {
            label: t('pickups.waves.bulkAssign'),
            icon: 'user',
            kind: 'primary',
            capability: CAP.FLEET_WRITE,
            onClick: openAssign,
          },
        ]}
      />
    </>
  );
}

function FailuresTab({
  data,
  loading,
  orgId,
  onChanged,
  onOpenShipment,
}: {
  data: ListShape<PickupFailureRow> | undefined;
  loading: boolean;
  orgId: string | null;
  onChanged: () => void | Promise<unknown>;
  onOpenShipment: (shipmentId: string) => void;
}) {
  const t = useT();
  const tCount = useTCount();
  const [retryReadback, setRetryReadback] = useState<PickupRetryReadback | null>(null);
  const phone = usePhone();
  const { fmtDateTime } = useI18n();
  const columns: Array<DataTableColumn<PickupFailureRow>> = useMemo(
    () => [
      // W17-3: column keys aligned to canonical pickup_failures_list_v1 columns.
      {
        key: 'shipment_id',
        phone: 'row',
        label: t('pickups.columns.request'),
        mono: true,
        sortable: true,
        filterable: true,
        searchText: (row) => pickupReference(row, t),
        render: (_raw, row) => phone ? (
          <PhoneRow
            title={<bdi className="mono">{pickupReference(row, t)}</bdi>}
            sub={<bdi>{fmtDateTime(row.failed_at)}</bdi>}
            side={<LookupChip category="pickup_failure_reason" value={row.failure_reason} />}
          />
        ) : <bdi>{pickupReference(row, t)}</bdi>,
      },
      { key: 'failure_reason', label: t('pickups.columns.reason'), sortable: true, filterable: true, lookup: 'pickup_failure_reason' },
      { key: 'failed_at', label: t('pickups.columns.failedAt'), format: 'datetime', sortable: true },
      // W13-2: `retry_strategy` column dropped — fictional FE-only field.
      // Retry policy is resolved per-failure via the canonical `pickup_policy`
      // settings ladder (see `__audit__/SCHEMA-DRIFT/OPERATIONS.md` §10);
      // operator action (Retry now / bulk retry) already triggers
      // `create_pickup_wave_v1` so the column was advisory only.
    ],
    [t, fmtDateTime, phone],
  );
  if (loading) return <StateView kind="loading" />;
  async function recordRetryReadback(
    res: CreatePickupWaveResult & { wave_id: string },
    shipmentCount: number,
    source: string,
  ) {
    await onChanged();
    setRetryReadback({
      waveId: waveReferenceLabel(res.wave_id, t),
      shipmentCount,
      rpc: 'create_pickup_wave_v1',
      source,
      refreshedAt: new Date().toISOString(),
    });
  }
  return (
    <>
    <DataTable<PickupFailureRow>
      columns={columns}
      rows={data?.rows ?? []}
      viewKey="pickup_failures"
      entityKind="pickup_failure"
      onRowClick={(r) => onOpenShipment(r.shipment_id)}
      rowDeepLink={(r) => `/operate/shipments?focus=${encodeURIComponent(r.shipment_id)}`}
      rowActions={[
        {
          label: t('pickups.failures.retryNow'),
          icon: 'rotate',
          kind: 'primary',
          capability: CAP.FLEET_WRITE,
          onClick: async (r) => {
            if (!orgId) {
              pushToast(t('pickups.toast.tenantRequiredWave'), 'warn');
              return;
            }
            // Canonical key is `shipment_ids` (migration 202603191130
            // line 1586/1610), NOT `request_ids`.
            // W17-3: row identity now sources canonical shipment_id.
            try {
              const res = await createPickupWaveStrict({
                organization_id: orgId,
                shipment_ids: [r.shipment_id],
              });
              await recordRetryReadback(res, 1, 'failure_retry');
              pushToast(t('pickups.toast.retryCreated'), 'good');
            } catch (err) {
              pushPickupWaveFailure(err, t);
            }
          },
        },
        {
          label: t('pickups.failures.openOriginal'),
          icon: 'right',
          onClick: (r) => onOpenShipment(r.shipment_id),
        },
      ]}
      bulkActions={[
        {
          label: t('pickups.failures.bulkRetry'),
          icon: 'rotate',
          kind: 'primary',
          capability: CAP.FLEET_WRITE,
          onClick: async (rs) => {
            if (!orgId) {
              pushToast(t('pickups.toast.tenantRequiredWave'), 'warn');
              return;
            }
            // Canonical key is `shipment_ids` (migration 202603191130
            // line 1586/1610), NOT `request_ids`.
            // W17-3: row identity now sources canonical shipment_id.
            try {
              const res = await createPickupWaveStrict({
                organization_id: orgId,
                shipment_ids: rs.map((r) => r.shipment_id),
              });
              await recordRetryReadback(res, rs.length, 'failure_bulk_retry');
              pushToast(tCount('pickups.toast.retryQueued', rs.length), 'good');
            } catch (err) {
              pushPickupWaveFailure(err, t);
            }
          },
        },
      ]}
    />
    {retryReadback ? <PickupRetryReadbackPanel readback={retryReadback} /> : null}
    </>
  );
}

function PickupRetryReadbackPanel({ readback }: { readback: PickupRetryReadback }) {
  const t = useT();
  return (
    <PickupWaveReadbackPanel
      readback={{
        title: t('pickups.failures.retryStatus'),
        waveId: readback.waveId,
        shipmentCount: readback.shipmentCount,
        rpc: readback.rpc,
        source: readback.source,
        result: t('pickups.failures.queued'),
        refreshedAt: readback.refreshedAt,
      }}
      ariaLabel={t('pickups.failures.retryStatus')}
    />
  );
}

function PickupWaveReadbackPanel({
  readback,
  ariaLabel,
}: {
  readback: PickupWaveReadback;
  ariaLabel?: string;
}) {
  const { t, fmtDateTime } = useI18n();
  const isAssignment = readback.source.includes('assign');
  const actionLabel = pickupActionLabel(readback.source, t);
  const recordedBy =
    readback.rpc === 'assign_pickup_wave_v1'
      ? t('pickups.readback.fleetAssignment')
      : t('pickups.readback.orchestration');
  return (
    <section
      className="panel"
      aria-label={ariaLabel ?? t('pickups.waveStatus')}
      style={{ marginTop: '14px', display: 'grid', gap: '10px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '0 14px' }}>
        <Chip size="sm" kind="good" label={readback.title} />
        <span className="state__hint">{t('pickups.readback.saved')}</span>
      </div>
      <div className="card">
        <Kv k={isAssignment ? t('pickups.readback.assignmentRef') : t('pickups.readback.waveRef')} v={<span className="mono">{readback.waveId}</span>} />
        {readback.shipmentCount != null ? <Kv k={t('pickups.readback.shipments')} v={String(readback.shipmentCount)} /> : null}
        {readback.waveCount != null ? <Kv k={t('pickups.readback.waves')} v={String(readback.waveCount)} /> : null}
        {readback.driverLabel ? <Kv k={t('pickups.readback.driver')} v={<bdi>{readback.driverLabel}</bdi>} /> : null}
        <Kv k={t('pickups.readback.action')} v={actionLabel} />
        <Kv k={t('pickups.readback.recordedBy')} v={recordedBy} />
        <Kv k={t('pickups.readback.confirmation')} v={readback.result} />
        <Kv k={t('pickups.readback.queueRefresh')} v={fill(t('pickups.readback.refreshedAt'), { time: fmtDateTime(readback.refreshedAt) })} />
      </div>
    </section>
  );
}

// Catalog keys under pickups.actions are the readback source ids; unknown ids read as a generic update.
function pickupActionLabel(source: string, t: Translate = englishT): string {
  return t(`pickups.actions.${source}`, t('pickups.actions.default'));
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
