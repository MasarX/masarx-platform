// StoppedWork.tsx: messages, events, labels and driver actions that did not go through, and how to restart them.
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { useWorkAction, useWorkList } from '@/lib/background-work-queries';
import { CAP } from '@/lib/capabilities';
import {
  retryEvent,
  retryLabel,
  sendMessageAgain,
  type DriverRefusalRow,
  type EventDirection,
  type EventRow,
  type MessageRow,
  type StoppedLabelRow,
  type WorkActionResult,
} from '@/lib/data-source/background-work';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { eventName } from '@/modules/insights/_names';
import { PagedList } from '@/modules/workflows/_shared/PagedList';
import { CountTabs } from './CountTabs';
import { isReadDenied, pageRows } from '@/lib/requests-jobs-queries';
import {
  canReplay,
  deliveryKey,
  deliveryRef,
  enqueueClientDeliveryReplay,
  REPLAY_LIMIT,
  type DeliveryRef,
} from '@/lib/data-source/client-delivery';
import { ClientDeliveryInspector, ReplayProgress } from './ClientDeliveryInspector';

const STATUS_TONE: Record<string, ChipKind> = {
  queued: 'info',
  waiting: 'info',
  retrying: 'warn',
  sent: 'good',
  delivered: 'good',
  read: 'good',
  done: 'good',
  failed: 'danger',
  bounce: 'danger',
  stopped: 'danger',
};
const STOPPED = new Set(['failed', 'bounce', 'stopped']);

type View = 'all' | 'failed';
type Row = { id: string } & Record<string, unknown>;

const words = (t: Translate, group: string, value: unknown) =>
  catalogLabel(t, `backgroundWork.${group}`, value) ?? t(`backgroundWork.${group}.other`);
const name = (value: unknown, fallback = '—'): ReactNode => (value ? <bdi>{String(value)}</bdi> : fallback);

function lookupName(category: string, value: unknown, locale: string, fallback: string): string {
  const row = value ? lookupRow(category, String(value)) : null;
  return row?.label ? localizedLookupLabel(category, { ...row, label: row.label }, locale) : fallback;
}

function StatusChip({ value }: { value: unknown }) {
  const { t } = useI18n();
  return <Chip label={words(t, 'status', value)} kind={STATUS_TONE[String(value)] ?? 'neutral'} size="xs" />;
}

function FailedTabs({ value, onChange }: { value: View; onChange: (view: View) => void }) {
  const { t } = useI18n();
  return (
    <CountTabs
      label={t('backgroundWork.showView')}
      value={value}
      onChange={onChange}
      tabs={[
        { id: 'all', label: t('backgroundWork.all') },
        { id: 'failed', label: t('backgroundWork.failed') },
      ]}
    />
  );
}

/** Columns every list ends with. The organization is only sent to platform staff. */
function useCommonColumns<T extends Row>(): {
  status: DataTableColumn<T>;
  reason: DataTableColumn<T>;
  shipment: DataTableColumn<T>;
  attempts: DataTableColumn<T>;
  created: DataTableColumn<T>;
  organization: Array<DataTableColumn<T>>;
} {
  const { t } = useI18n();
  const platform = useIdentity().isPlatformUser();
  return useMemo(
    () => ({
      status: {
        key: 'status',
        label: t('backgroundWork.col.status'),
        phone: 'status',
        sortable: true,
        filterable: true,
        searchText: (row) => words(t, 'status', row.status),
        render: (raw) => <StatusChip value={raw} />,
      },
      reason: {
        key: 'reason_code',
        label: t('backgroundWork.col.reason'),
        searchText: (row) => catalogLabel(t, 'backgroundWork.reason', row.reason_code) ?? '',
        render: (raw) => catalogLabel(t, 'backgroundWork.reason', raw) ?? '—',
      },
      shipment: {
        key: 'tracking_number',
        label: t('backgroundWork.col.shipment'),
        mono: true,
        render: (raw) => name(raw),
      },
      attempts: {
        key: 'attempts',
        label: t('backgroundWork.col.attempts'),
        align: 'right',
        sortable: true,
        hidden: true,
      },
      created: {
        key: 'created_at',
        label: t('backgroundWork.col.created'),
        phone: 'detail',
        format: 'datetime',
        sortable: true,
      },
      organization: platform
        ? [
            {
              key: 'organization_name',
              label: t('backgroundWork.col.organization'),
              filterable: true,
              render: (raw) => name(raw),
            },
          ]
        : [],
    }),
    [t, platform],
  );
}

/** The side panel of one row: its details, one way to restart it and the way to its record. */
function WorkPanel<T extends Row>({
  row,
  title,
  columns,
  details = [],
  hint,
  action,
  open,
  onClose,
}: {
  row: T;
  title: ReactNode;
  columns: Array<DataTableColumn<T>>;
  details?: Array<{ key: string; label: string; value: ReactNode }>;
  hint?: string;
  action?: { label: string; capability: string; run: () => Promise<WorkActionResult> };
  open?: { label: string; to: string };
  onClose: () => void;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const go = useConsoleNavigator();
  const start = useWorkAction(() => action!.run(), onClose);
  const value = (column: DataTableColumn<T>): ReactNode => {
    const raw = row[column.key];
    if (column.render) return column.render(raw, row);
    if (raw == null || raw === '') return '—';
    if (column.format === 'datetime') return fmtDateTime(String(raw));
    return typeof raw === 'number' ? fmtNumber(raw) : name(raw);
  };
  return (
    <Drawer
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          {open ? (
            <Button label={open.label} kind={action ? 'ghost' : 'primary'} onClick={() => go(open.to)} />
          ) : null}
          {action ? (
            <Button
              label={action.label}
              kind="primary"
              capability={action.capability}
              disabled={start.isPending}
              onClick={() => start.mutate()}
            />
          ) : null}
        </>
      }
    >
      <KvGrid
        rows={[
          ...columns.map((column) => ({ key: column.key, label: column.label, value: value(column) })),
          ...details,
          ...(row.finished_at
            ? [
                {
                  key: 'finished_at',
                  label: t('backgroundWork.col.finished'),
                  value: fmtDateTime(String(row.finished_at)),
                },
              ]
            : []),
        ]}
      />
      {hint ? <p className="state__hint">{hint}</p> : null}
    </Drawer>
  );
}

const shipmentLink = (row: Row, t: Translate, tab = '') =>
  row.shipment_id
    ? {
        label: t('backgroundWork.openShipment'),
        to: `/operate/shipments?focus=${encodeURIComponent(String(row.shipment_id))}${tab}`,
      }
    : undefined;
const rowClass = (row: Row) => (STOPPED.has(String(row.status)) ? 'is-risk' : undefined);

/** Messages to recipients: all of the organization's, or those of one shipment. */
export function MessagesList({ shipmentId }: { shipmentId?: string }) {
  const { t } = useI18n();
  const [view, setView] = useState<View>('all');
  const [selected, setSelected] = useState<MessageRow | null>(null);
  const query = useWorkList<MessageRow>(
    'messages',
    shipmentId ? { view: 'all', shipment_id: shipmentId } : { view },
  );
  const common = useCommonColumns<MessageRow>();
  const columns = useMemo<Array<DataTableColumn<MessageRow>>>(() => {
    const channel = (raw: unknown) =>
      catalogLabel(t, 'requestsJobs.channels', raw) ?? t('requestsJobs.other');
    return [
      {
        key: 'channel',
        label: t('backgroundWork.col.channel'),
        phone: 'name',
        sortable: true,
        filterable: true,
        searchText: (row) => channel(row.channel),
        render: channel,
      },
      {
        key: 'template',
        label: t('backgroundWork.col.message'),
        render: (raw) => name(raw, t('backgroundWork.messages.noTemplate')),
      },
      {
        key: 'recipient',
        label: t('backgroundWork.col.recipient'),
        render: (raw) => (raw ? <bdi dir="ltr">{String(raw)}</bdi> : '—'),
      },
      common.status,
      common.reason,
      ...(shipmentId ? [] : [common.shipment]),
      common.created,
      common.attempts,
      ...common.organization,
    ];
  }, [t, common, shipmentId]);

  const failed = selected?.status === 'failed' || selected?.status === 'bounce';
  return (
    <>
      {shipmentId ? null : <FailedTabs value={view} onChange={setView} />}
      <PagedList
        query={query}
        capability={CAP.SHIPMENTS_READ}
        deniedHint={t('requestsJobs.messages.denied')}
        empty={
          <StateView
            kind="empty"
            title={t(
              shipmentId
                ? 'backgroundWork.messages.emptyShipment'
                : view === 'failed'
                  ? 'backgroundWork.messages.emptyFailed'
                  : 'backgroundWork.messages.empty',
            )}
          />
        }
      >
        {(rows) => (
          <DataTable<MessageRow>
            columns={columns}
            rows={rows}
            viewKey={shipmentId ? 'shipment_messages' : 'background_messages'}
            onRowClick={setSelected}
            getRowClass={rowClass}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <WorkPanel
          row={selected}
          title={t('requestsJobs.messages.panel')}
          columns={columns}
          hint={
            selected.sent_again
              ? t('backgroundWork.messages.sentAgain')
              : failed && !selected.can_send_again
                ? t('backgroundWork.messages.cannotRepeat')
                : undefined
          }
          action={
            selected.can_send_again
              ? {
                  label: t('backgroundWork.messages.sendAgain'),
                  capability: CAP.COMMS_WRITE,
                  run: () => sendMessageAgain(selected.id),
                }
              : undefined
          }
          open={shipmentId ? undefined : shipmentLink(selected, t, '&tab=comms')}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}

/** Events exchanged with connected systems, and what each side answered. */
export function EventsList() {
  const identity = useIdentity();
  const scope = identity.currentScopeType();
  const write = identity.hasCapability(CAP.WEBHOOKS_WRITE);
  if (!identity.hasCapability(CAP.WEBHOOKS_READ)) {
    return <StateView kind="denied" capability={CAP.WEBHOOKS_READ} />;
  }
  const scopeKey = JSON.stringify([
    identity.user.id,
    identity.currentTenantId(),
    scope,
    identity.currentScopeId(),
    identity.scope.client?.id,
    identity.supportSession?.id,
    write,
  ]);
  return (
    <ScopedEvents
      key={scopeKey}
      scopeKey={scopeKey}
      allowReplay={write && (scope === 'tenant' || (scope === 'client' && !!identity.currentScopeId()))}
    />
  );
}

const K = 'backgroundWork.inspector';

function ScopedEvents({ scopeKey, allowReplay }: { scopeKey: string; allowReplay: boolean }) {
  const { t, locale, fmtNumber } = useI18n();
  const canInspect = useIdentity().currentScopeType() !== 'sender';
  const [direction, setDirection] = useState<EventDirection>('sent');
  const [view, setView] = useState<View>('all');
  const [selectedId, setSelected] = useState<string | null>(null);
  const query = useWorkList<EventRow>('events', { direction, view });
  const current = pageRows(query.data?.pages);
  const selected = current.find((row) => row.id === selectedId && row.direction === direction);
  const [items, setItems] = useState<DeliveryRef[]>([]);
  const [attempt, setAttempt] = useState<{ key: string; jobId?: string; error?: string } | null>(null);
  const busy = !!attempt && !attempt.error;
  const writable = allowReplay && !busy && !query.error && !query.isFetching;
  const checked = new Set(items.map(deliveryKey));
  const eligible = new Set(current.filter(canReplay).map((row) => deliveryKey(deliveryRef(row))));
  const stale =
    !query.isFetching &&
    items.some(
      (item) =>
        item.direction === (direction === 'sent' ? 'outbound' : 'inbound') &&
        !eligible.has(deliveryKey(item)),
    );
  const problem = stale ? K + '.stale' : attempt?.error;
  const change = (next: DeliveryRef[]) => {
    setAttempt(null);
    setItems(next);
  };
  const submit = async (batch: DeliveryRef[]) => {
    if (!writable || stale || !batch.length) return;
    // An uncertain response must be retried with the same key and exact selection.
    const key = attempt?.key ?? crypto.randomUUID();
    setSelected(null);
    setItems(batch);
    setAttempt({ key });
    try {
      const jobId = await enqueueClientDeliveryReplay(batch, key);
      setAttempt({ key, jobId });
    } catch (error) {
      setAttempt({ key, error: isReadDenied(error) ? 'backgroundWork.actionDenied' : K + '.replayFailed' });
    }
  };
  const pick: DataTableColumn<EventRow> = {
    key: 'replay',
    label: t(K + '.select'),
    phone: 'detail',
    render: (_, row) => {
      const item = deliveryRef(row);
      const key = deliveryKey(item);
      const picked = checked.has(key);
      return canReplay(row) || picked ? (
        <input
          type="checkbox"
          checked={picked}
          aria-label={fill(t(K + '.pick'), { id: row.id })}
          style={{ minWidth: 'var(--s-6)', minHeight: 'var(--s-6)' }}
          disabled={!writable || (!picked && items.length >= REPLAY_LIMIT)}
          onChange={() => change(picked ? items.filter((x) => deliveryKey(x) !== key) : [...items, item])}
        />
      ) : null;
    },
  };
  const common = useCommonColumns<EventRow>();
  const columns = useMemo<Array<DataTableColumn<EventRow>>>(() => {
    const event = (row: EventRow) =>
      row.direction === 'sent'
        ? lookupName('shipment_status', row.shipment_status, locale, eventName(null, t, locale))
        : eventName(row.event_type, t, locale);
    return [
      {
        key: 'event',
        label: t('backgroundWork.col.event'),
        phone: 'name',
        searchText: event,
        render: (_raw, row) => event(row),
      },
      {
        key: 'name',
        label: t('backgroundWork.col.partner'),
        filterable: true,
        render: (raw) => name(raw, t('backgroundWork.events.unnamed')),
      },
      common.status,
      {
        key: 'response_code',
        label: t('backgroundWork.col.response'),
        mono: true,
        sortable: true,
        render: (raw) => name(raw),
      },
      ...(direction === 'sent' ? [common.reason, common.shipment] : []),
      common.created,
      common.attempts,
      ...common.organization,
    ];
  }, [t, locale, common, direction]);

  if (isReadDenied(query.error)) {
    return (
      <StateView kind="denied" capability={CAP.WEBHOOKS_READ} hint={t('backgroundWork.events.denied')} />
    );
  }
  return (
    <>
      <CountTabs
        label={t('backgroundWork.events.direction')}
        value={direction}
        onChange={(next) => {
          if (stale && !busy) change([]);
          setDirection(next);
        }}
        tabs={[
          { id: 'sent', label: t('backgroundWork.events.sent') },
          { id: 'received', label: t('backgroundWork.events.received') },
        ]}
      />
      <FailedTabs value={view} onChange={setView} />
      {attempt?.jobId ? (
        <ReplayProgress scopeKey={scopeKey} items={items} jobId={attempt.jobId} onDone={() => change([])} />
      ) : items.length ? (
        <>
          <div className="view-bar">
            <span role="status">
              {fill(t(K + '.selection'), { count: fmtNumber(items.length), limit: fmtNumber(REPLAY_LIMIT) })}
            </span>
            <Button
              label={t(K + (busy ? '.replaying' : '.bulk'))}
              kind="primary"
              capability={CAP.WEBHOOKS_WRITE}
              disabled={!writable || stale}
              onClick={() => void submit(items)}
            />
            <Button label={t(K + '.clear')} kind="ghost" disabled={busy} onClick={() => change([])} />
          </div>
          {problem ? <p role="alert">{t(problem)}</p> : null}
        </>
      ) : null}
      <PagedList
        query={query}
        capability={CAP.WEBHOOKS_READ}
        deniedHint={t('backgroundWork.events.denied')}
        empty={
          <StateView
            kind="empty"
            title={t(view === 'failed' ? 'backgroundWork.events.emptyFailed' : 'backgroundWork.events.empty')}
          />
        }
      >
        {(rows) => (
          <DataTable<EventRow>
            columns={allowReplay ? [pick, ...columns] : columns}
            rows={rows}
            viewKey={`background_events_${direction}`}
            onRowClick={(row) => setSelected(row.id)}
            getRowClass={rowClass}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <WorkPanel
          row={selected}
          title={columns[0].render?.(null, selected)}
          columns={columns.slice(1)}
          details={[
            ...(selected.latency_ms == null
              ? []
              : [
                  {
                    key: 'latency_ms',
                    label: t('backgroundWork.col.answerTime'),
                    value: t('backgroundWork.system.seconds').replace(
                      '{n}',
                      fmtNumber(selected.latency_ms / 1000),
                    ),
                  },
                ]),
            ...(canInspect
              ? [
                  {
                    key: 'inspector',
                    label: t('backgroundWork.inspector.title'),
                    value: (
                      <ClientDeliveryInspector
                        row={selected}
                        scopeKey={scopeKey}
                        onReplay={
                          writable && !items.length && canReplay(selected)
                            ? () => void submit([deliveryRef(selected)])
                            : undefined
                        }
                      />
                    ),
                  },
                ]
              : []),
          ]}
          hint={catalogLabel(t, 'backgroundWork.refusal', selected.retry_block_reason) ?? undefined}
          action={
            canInspect &&
            selected.direction === 'sent' &&
            canReplay(selected) &&
            !items.length &&
            !query.error &&
            !query.isFetching
              ? {
                  label: t('backgroundWork.tryAgain'),
                  capability: CAP.WEBHOOKS_WRITE,
                  run: () => retryEvent(selected.id),
                }
              : undefined
          }
          open={
            selected.direction === 'received'
              ? {
                  label: t('backgroundWork.events.openReceived'),
                  to: `/integrations/intake?inbox_id=${encodeURIComponent(selected.id)}`,
                }
              : shipmentLink(selected, t)
          }
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}

/** Label jobs that failed or stopped halfway. */
export function StoppedLabelsList() {
  const { t, locale } = useI18n();
  const [selected, setSelected] = useState<StoppedLabelRow | null>(null);
  const query = useWorkList<StoppedLabelRow>('labels', {});
  const common = useCommonColumns<StoppedLabelRow>();
  const columns = useMemo<Array<DataTableColumn<StoppedLabelRow>>>(() => {
    const label = (row: StoppedLabelRow) =>
      catalogLabel(t, 'backgroundWork.labelType', row.label_type) ??
      lookupName('label_type', row.label_type, locale, t('backgroundWork.labels.other'));
    return [
      {
        key: 'label_type',
        label: t('backgroundWork.col.label'),
        phone: 'name',
        filterable: true,
        searchText: label,
        render: (_raw, row) => label(row),
      },
      common.shipment,
      common.status,
      { key: 'error_reason', label: t('backgroundWork.col.problem'), render: (raw) => name(raw) },
      {
        key: 'updated_at',
        label: t('backgroundWork.col.updated'),
        phone: 'detail',
        format: 'datetime',
        sortable: true,
      },
      common.attempts,
      ...common.organization,
    ];
  }, [t, locale, common]);

  return (
    <>
      <PagedList
        query={query}
        capability={CAP.LABELS_READ}
        deniedHint={t('backgroundWork.labels.denied')}
        empty={<StateView kind="empty" title={t('backgroundWork.labels.empty')} />}
      >
        {(rows) => (
          <DataTable<StoppedLabelRow>
            columns={columns}
            rows={rows}
            viewKey="background_labels"
            onRowClick={setSelected}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <WorkPanel
          row={selected}
          title={columns[0].render?.(null, selected)}
          columns={columns.slice(1)}
          action={
            selected.can_retry
              ? {
                  label: t('backgroundWork.tryAgain'),
                  capability: CAP.LABELS_REPRINT,
                  run: () => retryLabel(selected.id),
                }
              : undefined
          }
          open={shipmentLink(selected, t)}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}

/** What drivers did in the app that the server refused to save. The driver has to do it again. */
export function DriverRefusalsList() {
  const { t } = useI18n();
  const canOpenDriver = useIdentity().hasCapability(CAP.FLEET_READ);
  const [selected, setSelected] = useState<DriverRefusalRow | null>(null);
  const query = useWorkList<DriverRefusalRow>('driverRefusals', {});
  const common = useCommonColumns<DriverRefusalRow>();
  const columns = useMemo<Array<DataTableColumn<DriverRefusalRow>>>(
    () => [
      {
        key: 'action_kind',
        label: t('backgroundWork.col.action'),
        phone: 'name',
        filterable: true,
        searchText: (row) => words(t, 'driverAction', row.action_kind),
        render: (raw) => words(t, 'driverAction', raw),
      },
      {
        key: 'driver_name',
        label: t('backgroundWork.col.driver'),
        filterable: true,
        sortable: true,
        render: (raw) => name(raw, t('backgroundWork.driver.unnamed')),
      },
      {
        key: 'reason_code',
        label: t('backgroundWork.col.reason'),
        phone: 'status',
        filterable: true,
        searchText: (row) => words(t, 'driverReason', row.reason_code),
        render: (raw) => <Chip label={words(t, 'driverReason', raw)} kind="danger" size="xs" />,
      },
      common.shipment,
      {
        key: 'failed_at',
        label: t('backgroundWork.col.refusedAt'),
        phone: 'detail',
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'driver_informed',
        label: t('backgroundWork.col.informed'),
        render: (raw) => t(raw ? 'backgroundWork.driver.yes' : 'backgroundWork.driver.no'),
      },
      { key: 'queued_at', label: t('backgroundWork.col.sentAt'), format: 'datetime', hidden: true },
      ...common.organization,
    ],
    [t, common],
  );

  return (
    <>
      <PagedList
        query={query}
        capability={CAP.ROUTES_WRITE}
        deniedHint={t('backgroundWork.driver.denied')}
        empty={
          <StateView
            kind="empty"
            title={t('backgroundWork.driver.empty')}
            hint={t('backgroundWork.driver.emptyHint')}
          />
        }
      >
        {(rows) => (
          <DataTable<DriverRefusalRow>
            columns={columns}
            rows={rows}
            viewKey="background_driver_refusals"
            onRowClick={setSelected}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <WorkPanel
          row={selected}
          title={words(t, 'driverAction', selected.action_kind)}
          columns={columns.slice(1)}
          open={
            shipmentLink(selected, t) ??
            (selected.driver_id && canOpenDriver
              ? {
                  label: t('backgroundWork.driver.openDriver'),
                  to: `/operate/fleet/drivers?focus=${encodeURIComponent(selected.driver_id)}`,
                }
              : undefined)
          }
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}
