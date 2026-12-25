// sort-exceptions.tsx: the wrong-basket and wrong-zone queues on Exceptions. A row opens a side panel that compares
// where the shipment is with where the basket rules want it, and offers the actions the server has for it.
import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { SORT_REFUSALS, refusalKey, type SortQueue } from '@/lib/data-source/exception-queues';
import { humanizeToken } from '@/lib/display-text';
import {
  useRequestExceptionZoneOverride,
  useResolveMisSort,
  useResortShipment,
} from '@/lib/exception-queue-queries';
import { NUMERIC_DATE_TIME, fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { useCompleteResourceList, useResourceRowsByIds } from '@/lib/queries';
import { openShipmentContextDrawer } from '@/modules/operate/shipments';
import { ExceptionQueueTabs } from './exception-queue-tabs';
import { compactReferenceToken } from './shipment-display';
import './sort-exceptions.css';

interface MisSortRow extends Record<string, unknown> {
  id: string;
  shipment_id: string;
  basket_id: string;
  exception_reason: string;
  actual_zone_id: string | null;
  expected_zone_id: string | null;
  actual_sort_branch_id: string | null;
  expected_sort_branch_id: string | null;
  actual_sort_service_key: string | null;
  expected_sort_service_key: string | null;
  actual_sort_route_key: string | null;
  expected_sort_route_key: string | null;
  actual_sort_priority_key: string | null;
  expected_sort_priority_key: string | null;
  detected_at: string;
}

interface NamedRow extends Record<string, unknown> {
  id: string;
  name?: string;
  is_active?: boolean;
}

// The queue has only shipment ids. Past this many rows the rest show a short reference instead of one read each.
const NAMED_SHIPMENTS = 200;

/** Names for the ids the queue carries. */
function useSortNames() {
  const { t, locale } = useI18n();
  const canReadZones = useCapability(CAP.ZONES_READ);
  const canReadBranches = useCapability(CAP.BRANCHES_READ);
  const zones = useCompleteResourceList<NamedRow>('zones', undefined, { enabled: canReadZones });
  const branches = useCompleteResourceList<NamedRow>('branches', undefined, { enabled: canReadBranches });
  return useMemo(() => {
    const nameIn = (rows: NamedRow[] | undefined, id: string | null, label: string) =>
      id ? (rows?.find((row) => row.id === id)?.name ?? compactReferenceToken(id, label, t)) : null;
    return {
      zones: zones.data?.rows ?? [],
      zone: (id: string | null) => nameIn(zones.data?.rows, id, t('exceptionQueues.sort.zone')),
      branch: (id: string | null) => nameIn(branches.data?.rows, id, t('exceptionQueues.sort.branch')),
      service: (key: string | null) => {
        if (!key) return null;
        for (const category of ['service_type', 'service_level']) {
          const row = lookupRow(category, key);
          if (row)
            return localizedLookupLabel(category, row as Parameters<typeof localizedLookupLabel>[1], locale);
        }
        return humanizeToken(key);
      },
    };
  }, [branches.data, locale, t, zones.data]);
}

type SortNames = ReturnType<typeof useSortNames>;

function reasonKey(row: MisSortRow): string {
  return ['wrong_zone', 'basket_assignment_mismatch'].includes(row.exception_reason)
    ? row.exception_reason
    : 'other';
}

function comparisons(row: MisSortRow, names: SortNames) {
  return [
    {
      key: 'zone',
      actual: names.zone(row.actual_zone_id),
      expected: names.zone(row.expected_zone_id),
      same: row.actual_zone_id === row.expected_zone_id,
    },
    {
      key: 'branch',
      actual: names.branch(row.actual_sort_branch_id),
      expected: names.branch(row.expected_sort_branch_id),
      same: row.actual_sort_branch_id === row.expected_sort_branch_id,
    },
    {
      key: 'service',
      actual: names.service(row.actual_sort_service_key),
      expected: names.service(row.expected_sort_service_key),
      same: row.actual_sort_service_key === row.expected_sort_service_key,
    },
    {
      key: 'route',
      actual: row.actual_sort_route_key,
      expected: row.expected_sort_route_key,
      same: row.actual_sort_route_key === row.expected_sort_route_key,
    },
    {
      key: 'priority',
      actual: row.actual_sort_priority_key && humanizeToken(row.actual_sort_priority_key),
      expected: row.expected_sort_priority_key && humanizeToken(row.expected_sort_priority_key),
      same: row.actual_sort_priority_key === row.expected_sort_priority_key,
    },
  ].filter((item) => item.actual || item.expected);
}

/** The list says the one thing that is wrong, not every rule. */
function firstDifference(row: MisSortRow, names: SortNames) {
  const all = comparisons(row, names);
  return all.find((item) => !item.same) ?? all[0];
}

export function SortExceptions({ queue }: { queue: SortQueue }) {
  const { t, fmtDateTime } = useI18n();
  const canRead = useCapability(CAP.BASKETS_READ);
  const canReadShipments = useCapability(CAP.SHIPMENTS_READ);
  const drawer = useDrawer();
  const names = useSortNames();
  const query = useCompleteResourceList<MisSortRow>(queue, undefined, { enabled: canRead });
  const rows = query.data?.rows ?? [];
  const shipments = useResourceRowsByIds<{ id: string; tracking_number?: string }>(
    'shipments',
    rows.slice(0, NAMED_SHIPMENTS).map((row) => row.shipment_id),
    { enabled: canRead && canReadShipments },
  );
  const trackingById = new Map((shipments.data?.rows ?? []).map((row) => [row.id, row.tracking_number]));
  const shipmentName = (row: MisSortRow) =>
    trackingById.get(row.shipment_id) ||
    compactReferenceToken(row.shipment_id, t('exceptionQueues.sort.shipment'), t);

  const openRow = (row: MisSortRow) =>
    drawer.open({
      title: <bdi>{shipmentName(row)}</bdi>,
      size: 'lg',
      body: (
        <SortExceptionPanel
          key={row.id}
          row={row}
          queue={queue}
          onDone={drawer.close}
          onOpenShipment={() => openShipmentContextDrawer(drawer, row.shipment_id, {}, t)}
        />
      ),
    });

  const columns: Array<DataTableColumn<MisSortRow>> = [
    {
      key: 'shipment_id',
      label: t('exceptionQueues.sort.shipment'),
      mono: true,
      sortable: true,
      phone: 'name',
      render: (_raw, row) => <bdi>{shipmentName(row)}</bdi>,
      searchText: shipmentName,
    },
    {
      key: 'exception_reason',
      label: t('exceptionQueues.sort.problem'),
      sortable: true,
      phone: 'status',
      render: (_raw, row) => (
        <Chip size="xs" kind="warn" label={t(`exceptionQueues.sort.reasons.${reasonKey(row)}`)} />
      ),
      searchText: (row) => t(`exceptionQueues.sort.reasons.${reasonKey(row)}`),
    },
    {
      key: 'actual_zone_id',
      label: t('exceptionQueues.sort.where'),
      phone: 'detail',
      render: (_raw, row) => (
        <bdi>{firstDifference(row, names)?.actual ?? t('exceptionQueues.sort.notSet')}</bdi>
      ),
      searchText: (row) => String(firstDifference(row, names)?.actual ?? ''),
    },
    {
      key: 'expected_zone_id',
      label: t('exceptionQueues.sort.expected'),
      phone: 'more',
      render: (_raw, row) => (
        <bdi>{firstDifference(row, names)?.expected ?? t('exceptionQueues.sort.notSet')}</bdi>
      ),
      searchText: (row) => String(firstDifference(row, names)?.expected ?? ''),
    },
    {
      key: 'detected_at',
      label: t('exceptionQueues.sort.found'),
      sortable: true,
      phone: 'more',
      render: (raw) => fmtDateTime(String(raw), NUMERIC_DATE_TIME),
    },
  ];

  return (
    <div className="page">
      <PageHeader moduleKey="exceptions" />
      <ExceptionQueueTabs active={queue} />
      {!canRead ? (
        <StateView kind="denied" capability={CAP.BASKETS_READ} hint={t('exceptionQueues.denied')} />
      ) : query.isLoading ? (
        <StateView kind="loading" />
      ) : query.isError ? (
        <StateView kind="error" onRetry={() => void query.refetch()} />
      ) : (
        <DataTable<MisSortRow>
          key={queue}
          columns={columns}
          rows={rows}
          viewKey={queue}
          entityKind="mis_sort_exception"
          allowSelection={false}
          emptyText={t(`exceptionQueues.empty.${queue}`)}
          onRowClick={openRow}
          rowActions={[
            { label: t('exceptionQueues.sort.open'), icon: 'eye', onClick: openRow },
            {
              label: t('exceptionQueues.sort.openShipment'),
              icon: 'package',
              capability: CAP.SHIPMENTS_READ,
              onClick: (row) => openShipmentContextDrawer(drawer, row.shipment_id, {}, t),
            },
          ]}
        />
      )}
      {drawer.node}
    </div>
  );
}

function SortExceptionPanel({
  row,
  queue,
  onDone,
  onOpenShipment,
}: {
  row: MisSortRow;
  queue: SortQueue;
  onDone: () => void;
  onOpenShipment: () => void;
}) {
  const { t, fmtDateTime } = useI18n();
  const names = useSortNames();
  const resolve = useResolveMisSort();
  const resort = useResortShipment();
  const [error, setError] = useState<string | null>(null);
  const busy = resolve.isPending || resort.isPending;

  const run = async (action: () => Promise<string>) => {
    setError(null);
    try {
      pushToast(await action(), 'good');
      onDone();
    } catch (cause) {
      setError(t(`exceptionQueues.refusal.${refusalKey(cause, SORT_REFUSALS)}`));
    }
  };

  const move = () =>
    run(async () => {
      await resolve.mutateAsync({ exceptionId: row.id, queue });
      return t('exceptionQueues.sort.moved');
    });
  const sortAgain = () =>
    run(async () => {
      const outcome = await resort.mutateAsync(row.shipment_id);
      if (outcome === 'resorted') return t('exceptionQueues.sort.resorted');
      return t(`exceptionQueues.sort.${outcome === 'already_sorted' ? 'alreadySorted' : 'sortPending'}`);
    });

  return (
    <div className="sort-panel">
      <div className="sort-panel__facts">
        <Chip size="sm" kind="warn" label={t(`exceptionQueues.sort.reasons.${reasonKey(row)}`)} />
        <span>{fmtDateTime(row.detected_at, NUMERIC_DATE_TIME)}</span>
        <Button
          label={t('exceptionQueues.sort.openShipment')}
          iconName="package"
          kind="ghost"
          capability={CAP.SHIPMENTS_READ}
          onClick={onOpenShipment}
        />
      </div>
      <table className="compare-table">
        <caption>{t('exceptionQueues.sort.compare')}</caption>
        <thead>
          <tr>
            <td />
            <th scope="col">{t('exceptionQueues.sort.where')}</th>
            <th scope="col">{t('exceptionQueues.sort.expected')}</th>
            <td />
          </tr>
        </thead>
        <tbody>
          {comparisons(row, names).map((item) => (
            <tr key={item.key}>
              <th scope="row">{t(`exceptionQueues.sort.${item.key}`)}</th>
              <td data-label={t('exceptionQueues.sort.where')}>
                <bdi>{item.actual || t('exceptionQueues.sort.notSet')}</bdi>
              </td>
              <td data-label={t('exceptionQueues.sort.expected')}>
                <bdi>{item.expected || t('exceptionQueues.sort.notSet')}</bdi>
              </td>
              <td>
                <Chip
                  size="xs"
                  kind={item.same ? 'good' : 'warn'}
                  label={t(`exceptionQueues.sort.${item.same ? 'match' : 'differs'}`)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {error ? <StateView kind="error" hint={error} /> : null}
      <div className="sort-panel__actions">
        <Button
          label={t(`exceptionQueues.sort.${resolve.isPending ? 'moving' : 'move'}`)}
          iconName="check"
          kind="primary"
          capability={CAP.BASKETS_WRITE}
          disabled={busy}
          onClick={() => void move()}
        />
        <Button
          label={t('exceptionQueues.sort.again')}
          iconName="refresh"
          kind="ghost"
          capability={CAP.SHIPMENTS_WRITE}
          disabled={busy}
          onClick={() => void sortAgain()}
        />
        <p className="sort-panel__hint">
          {t('exceptionQueues.sort.moveHint')} {t('exceptionQueues.sort.againHint')}
        </p>
      </div>
      {row.exception_reason === 'wrong_zone' ? (
        <ZoneOverride row={row} names={names} onDone={onDone} />
      ) : null}
    </div>
  );
}

function ZoneOverride({ row, names, onDone }: { row: MisSortRow; names: SortNames; onDone: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const canReadZones = useCapability(CAP.ZONES_READ);
  const canWrite = useCapability(CAP.BASKETS_WRITE);
  const request = useRequestExceptionZoneOverride();
  const requests = useCompleteResourceList<{ status?: string }>(
    'zone_override_requests',
    { filter: { shipment_id: row.shipment_id } },
    { enabled: canReadZones },
  );
  const [zoneId, setZoneId] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The server allows one open request per shipment.
  const waiting = requests.data?.rows.some((item) => item.status === 'pending' || item.status === 'approved');

  if (waiting) {
    return (
      <section className="sort-panel__override">
        <h4 className="eyebrow">{t('exceptionQueues.override.title')}</h4>
        <div className="sort-panel__facts">
          <Chip size="sm" kind="info" label={t('exceptionQueues.override.waiting')} />
          <span>{t('exceptionQueues.override.waitingHint')}</span>
          <a className="btn btn--ghost" href="/workflows/review-queue">
            {t('exceptionQueues.override.openReviews')}
          </a>
        </div>
      </section>
    );
  }
  if (!canWrite) return null;

  const send = async () => {
    setError(null);
    try {
      await request.mutateAsync({
        exceptionId: row.id,
        shipmentId: row.shipment_id,
        reason: reason.trim(),
        zoneId: zoneId || undefined,
      });
      pushToast(t('exceptionQueues.override.sent'), 'good');
      onDone();
    } catch (cause) {
      setError(t(`exceptionQueues.refusal.${refusalKey(cause, SORT_REFUSALS)}`));
    }
  };

  return (
    <details className="sort-panel__override">
      <summary>{t('exceptionQueues.override.title')}</summary>
      <p className="sort-panel__hint">{t('exceptionQueues.override.hint')}</p>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-zone`}>
          {t('exceptionQueues.override.zone')}
        </label>
        <select id={`${id}-zone`} value={zoneId} onChange={(event) => setZoneId(event.target.value)}>
          <option value="">
            {fill(t('exceptionQueues.override.keepCurrent'), {
              zone: names.zone(row.actual_zone_id) ?? t('exceptionQueues.sort.notSet'),
            })}
          </option>
          {names.zones
            .filter(
              (zone) =>
                zone.is_active !== false &&
                zone.id !== row.expected_zone_id &&
                zone.id !== row.actual_zone_id,
            )
            .map((zone) => (
              <option key={zone.id} value={zone.id}>
                {zone.name}
              </option>
            ))}
        </select>
      </div>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-reason`}>
          {t('exceptionQueues.override.reason')}
        </label>
        <textarea
          id={`${id}-reason`}
          rows={2}
          required
          value={reason}
          placeholder={t('exceptionQueues.override.reasonPlaceholder')}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      {error ? <StateView kind="error" hint={error} /> : null}
      <Button
        label={t(`exceptionQueues.override.${request.isPending ? 'sending' : 'send'}`)}
        kind="ghost"
        capability={CAP.BASKETS_WRITE}
        disabled={!reason.trim() || request.isPending}
        onClick={() => void send()}
      />
    </details>
  );
}
