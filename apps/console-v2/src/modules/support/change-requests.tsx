// change-requests.tsx: the queue of shipment changes that customers asked for on the tracking page and clients and senders
// asked for in the portal. A row opens a side panel with the values when asked, asked for and last known, and the decision.
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import {
  CHANGE_REFUSALS,
  STOP_REFUSALS,
  refusalKey,
  type ChangeDecision,
} from '@/lib/data-source/exception-queues';
import { humanizeToken } from '@/lib/display-text';
import { useReviewChangeRequest } from '@/lib/exception-queue-queries';
import { NUMERIC_DATE_TIME, fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { useCompleteResourceList, useResource, useResourceList } from '@/lib/queries';
import { pushUrlParam, readUrlParam, useUrlSource } from '@/lib/url-params';
import { ViewTabs } from '@/modules/customers/view-tabs';
import { asRecord, firstText } from '@/modules/operate/shipment-display';
import { openShipmentContextDrawer } from '@/modules/operate/shipment-drawer';
import '@/modules/operate/sort-exceptions.css';
import { CHANGE_SOURCE, SupportTabs } from './support-tabs';

interface ChangeRow extends Record<string, unknown> {
  id: string;
  resource_id?: string | null;
  tracking_number?: string | null;
  shipment_status_snapshot?: string | null;
  request_type_key?: string | null;
  request_outcome?: string | null;
  requester_channel?: string | null;
  changed_fields?: unknown;
  status: string;
  sla_due_at?: string | null;
  created_at: string;
  metadata?: Record<string, unknown> | null;
}

const OUTCOMES = ['pending_review', 'applied', 'rejected', 'all'] as const;
type Outcome = (typeof OUTCOMES)[number];
const OUTCOME_TONE: Record<Exclude<Outcome, 'all'>, ChipKind> = {
  pending_review: 'warn',
  applied: 'good',
  rejected: 'neutral',
};

const FIELD_KEYS = ['raw_input', 'short_national_address', 'landmark', 'drop_point', 'map_pin', 'notes'];

function outcomeOf(row: ChangeRow): Exclude<Outcome, 'all'> {
  return row.request_outcome === 'applied' || row.request_outcome === 'rejected'
    ? row.request_outcome
    : 'pending_review';
}

function known(value: unknown, keys: string[]): string {
  return typeof value === 'string' && keys.includes(value) ? value : 'other';
}

/** Cancelling and returning change no single detail; they come with the requester's reason instead. */
function stopOf(row: ChangeRow): 'cancel' | 'return' | null {
  return row.request_type_key === 'cancel' || row.request_type_key === 'return' ? row.request_type_key : null;
}

/** The catalog path for why the server said no. */
function refusalText(cause: unknown): string {
  const stop = refusalKey(cause, STOP_REFUSALS);
  return stop === 'other'
    ? `changeRequests.refusal.${refusalKey(cause, CHANGE_REFUSALS)}`
    : `changeStops.refusal.${stop}`;
}

/** `address.map_pin.lat` and `.lng` are one detail to a person. */
function changedDetails(row: ChangeRow): string[] {
  const fields = Array.isArray(row.changed_fields) ? row.changed_fields : row.metadata?.changed_fields;
  if (!Array.isArray(fields)) return [];
  return [
    ...new Set(
      fields.map((field) =>
        String(field)
          .replace(/^address\./, '')
          .replace(/^map_pin\..*/, 'map_pin'),
      ),
    ),
  ];
}

function snapshotValue(snapshot: unknown, detail: string): string | null {
  const record = asRecord(snapshot);
  const address = asRecord(record?.address);
  if (detail === 'promised_delivery_date' || detail === 'notes') return firstText(record?.[detail]);
  if (detail === 'raw_input') return firstText(address?.raw_input, address?.line1);
  if (detail === 'map_pin') {
    const pin = asRecord(address?.map_pin);
    return pin && pin.lat != null && pin.lng != null ? `${pin.lat}, ${pin.lng}` : null;
  }
  const value = address?.[detail] ?? record?.[detail];
  return typeof value === 'object' ? null : firstText(value);
}

function useChangeText() {
  const { t, fmtDateTime, locale } = useI18n();
  const value = (detail: string, raw: string | null) =>
    raw && detail === 'promised_delivery_date'
      ? // A calendar day: read at noon so no display zone moves it to the day before.
        fmtDateTime(`${raw.slice(0, 10)}T12:00:00Z`, { dateStyle: 'medium' })
      : raw;
  return {
    value,
    type: (row: ChangeRow) => {
      const stop = stopOf(row);
      return stop
        ? t(`changeStops.types.${stop}`)
        : t(`changeRequests.types.${known(row.request_type_key, ['reschedule_date', 'location_change'])}`);
    },
    channel: (row: ChangeRow) =>
      row.requester_channel === 'portal_client'
        ? t('changeStops.client')
        : t(`changeRequests.channels.${known(row.requester_channel, ['portal_sender', 'public_tracking'])}`),
    outcome: (row: ChangeRow) => t(`changeRequests.outcomes.${outcomeOf(row)}`),
    shipmentStatus: (row: ChangeRow) => {
      const status = row.shipment_status_snapshot;
      if (!status) return '';
      const found = lookupRow('shipment_status', status);
      return found
        ? localizedLookupLabel('shipment_status', found as Parameters<typeof localizedLookupLabel>[1], locale)
        : humanizeToken(status);
    },
    askedFor: (row: ChangeRow) => {
      if (stopOf(row)) return firstText(row.metadata?.notes) ?? '';
      for (const detail of changedDetails(row)) {
        const asked = value(detail, snapshotValue(row.metadata?.requested_snapshot, detail));
        if (asked) return asked;
      }
      return '';
    },
  };
}

export function ChangeRequests() {
  const { t, fmtDateTime } = useI18n();
  const text = useChangeText();
  const canRead = useCapability(CAP.SHIPMENTS_READ);
  const drawer = useDrawer();
  const source = useUrlSource();
  const rawOutcome = readUrlParam('request_outcome', source);
  const outcome = OUTCOMES.find((item) => item === rawOutcome) ?? 'pending_review';

  const listFilter = (result: Outcome) => ({
    request_source: CHANGE_SOURCE,
    ...(result === 'all' ? {} : { request_outcome: result }),
  });
  const query = useCompleteResourceList<ChangeRow>(
    'customer_shipment_changes',
    { filter: listFilter(outcome), sort: { key: 'created_at', dir: 'desc' } },
    { enabled: canRead },
  );
  const count = (result: Outcome) => ({ filter: listFilter(result), page_size: 1 });
  const pending = useResourceList('customer_shipment_changes', count('pending_review'), { enabled: canRead });
  const applied = useResourceList('customer_shipment_changes', count('applied'), { enabled: canRead });
  const rejected = useResourceList('customer_shipment_changes', count('rejected'), { enabled: canRead });
  const all = useResourceList('customer_shipment_changes', count('all'), { enabled: canRead });
  const totals = { pending_review: pending, applied, rejected, all };

  const openShipment = (row: ChangeRow) => {
    if (row.resource_id) openShipmentContextDrawer(drawer, row.resource_id, {}, t);
  };
  const openRow = (row: ChangeRow) =>
    drawer.open({
      title: <bdi>{row.tracking_number || text.type(row)}</bdi>,
      size: 'lg',
      body: (
        <ChangePanel key={row.id} row={row} onDone={drawer.close} onOpenShipment={() => openShipment(row)} />
      ),
    });

  // A link can name one request, whatever its result: `focus` here, `id` in links from the old Console.
  const focusId = readUrlParam('focus', source) ?? readUrlParam('id', source) ?? undefined;
  const focused = useResource<ChangeRow>('customer_shipment_changes', canRead ? focusId : undefined);
  const openedFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId || focused.isPending || openedFocus.current === focusId) return;
    openedFocus.current = focusId;
    if (focused.data) openRow(focused.data);
    else pushToast(t('changeRequests.refusal.request_not_found'), 'warn');
  });

  const columns: Array<DataTableColumn<ChangeRow>> = [
    {
      key: 'tracking_number',
      label: t('changeRequests.columns.shipment'),
      mono: true,
      sortable: true,
      phone: 'name',
      render: (raw) => <bdi>{String(raw || '—')}</bdi>,
    },
    {
      key: 'request_type_key',
      label: t('changeRequests.columns.type'),
      sortable: true,
      phone: 'detail',
      render: (_raw, row) => text.type(row),
      searchText: text.type,
    },
    {
      key: 'changed_fields',
      label: t('changeRequests.columns.change'),
      phone: 'more',
      render: (_raw, row) => <bdi>{text.askedFor(row) || t('changeRequests.diff.none')}</bdi>,
      searchText: text.askedFor,
    },
    {
      key: 'requester_channel',
      label: t('changeRequests.columns.from'),
      sortable: true,
      phone: 'more',
      render: (_raw, row) => text.channel(row),
      searchText: text.channel,
    },
    {
      key: 'shipment_status_snapshot',
      label: t('changeRequests.columns.status'),
      phone: 'more',
      render: (_raw, row) => text.shipmentStatus(row) || '—',
      searchText: text.shipmentStatus,
    },
    {
      key: 'request_outcome',
      label: t('changeRequests.columns.result'),
      phone: 'status',
      render: (_raw, row) => <Chip size="xs" kind={OUTCOME_TONE[outcomeOf(row)]} label={text.outcome(row)} />,
      searchText: text.outcome,
    },
    {
      key: 'created_at',
      label: t('changeRequests.columns.asked'),
      sortable: true,
      phone: 'more',
      render: (raw) => fmtDateTime(String(raw), NUMERIC_DATE_TIME),
    },
    {
      key: 'sla_due_at',
      label: t('changeRequests.columns.due'),
      sortable: true,
      phone: 'more',
      render: (raw, row) =>
        raw && outcomeOf(row) === 'pending_review' ? fmtDateTime(String(raw), NUMERIC_DATE_TIME) : '—',
    },
  ];

  return (
    <div className="page" data-testid="change-requests-page">
      <PageHeader
        eyebrow={t('supportCases.supportCasesModule.support')}
        titleAccent={t('changeRequests.tab')}
        titlePlain=""
      />
      <SupportTabs active="changes" />
      {!canRead ? (
        <StateView kind="denied" capability={CAP.SHIPMENTS_READ} hint={t('changeRequests.denied')} />
      ) : (
        <>
          <ViewTabs<Outcome>
            label={t('changeRequests.filter')}
            tabs={OUTCOMES.map((id) => ({
              id,
              label: t(`changeRequests.outcomes.${id}`),
              count: totals[id].data?.total,
            }))}
            value={outcome}
            onChange={(next) => pushUrlParam('request_outcome', next === 'pending_review' ? null : next)}
          />
          {query.isLoading ? (
            <StateView kind="loading" />
          ) : query.isError ? (
            <StateView kind="error" onRetry={() => void query.refetch()} />
          ) : (
            <DataTable<ChangeRow>
              columns={columns}
              rows={query.data?.rows ?? []}
              viewKey="customer_shipment_changes"
              entityKind="customer_shipment_change"
              allowSelection={false}
              emptyText={t(`changeRequests.empty.${outcome}`)}
              onRowClick={openRow}
              rowActions={[
                { label: t('changeRequests.open'), icon: 'eye', onClick: openRow },
                {
                  label: t('changeRequests.openShipment'),
                  icon: 'package',
                  capability: CAP.SHIPMENTS_READ,
                  hidden: (row) => !row.resource_id,
                  onClick: openShipment,
                },
              ]}
            />
          )}
        </>
      )}
      {drawer.node}
    </div>
  );
}

function ChangePanel({
  row,
  onDone,
  onOpenShipment,
}: {
  row: ChangeRow;
  onDone: () => void;
  onOpenShipment: () => void;
}) {
  const { t, fmtDateTime } = useI18n();
  const text = useChangeText();
  const noteId = useId();
  const canReview = useCapability(CAP.MANUAL_REVIEW_RESOLVE);
  const canReadCases = useCapability(CAP.SUPPORT_READ);
  const review = useReviewChangeRequest();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const pending = outcomeOf(row) === 'pending_review' && row.status !== 'resolved';
  const stop = stopOf(row);
  const details = changedDetails(row);
  // The saved snapshot is from the last step of the request. The delivery date can be read live.
  const shipment = useResource<Record<string, unknown>>(
    'shipments',
    pending && details.includes('promised_delivery_date') ? (row.resource_id ?? undefined) : undefined,
  );
  const current = (detail: string) => {
    const live =
      detail === 'promised_delivery_date' ? firstText(shipment.data?.promised_delivery_date) : null;
    return live?.slice(0, 10) ?? snapshotValue(row.metadata?.current_snapshot, detail);
  };
  const lastError = asRecord(row.metadata?.last_apply_error);
  const savedNote = firstText(row.metadata?.review_reason);
  const cell = (detail: string, raw: string | null) => (
    <bdi>{text.value(detail, raw) ?? t('changeRequests.diff.none')}</bdi>
  );

  const decide = async (decision: ChangeDecision) => {
    setError(null);
    try {
      const { outcome, alreadyProcessed } = await review.mutateAsync({
        id: row.id,
        decision,
        reason: note.trim(),
      });
      pushToast(
        stop && outcome === 'applied' && !alreadyProcessed
          ? t(`changeStops.done.${stop}`)
          : t(`changeRequests.done.${alreadyProcessed ? 'already_' : ''}${outcome}`),
        alreadyProcessed ? 'info' : 'good',
      );
      onDone();
    } catch (cause) {
      setError(t(refusalText(cause)));
    }
  };

  return (
    <div className="sort-panel" data-testid="change-request-panel">
      <div className="sort-panel__facts">
        <Chip size="sm" kind={OUTCOME_TONE[outcomeOf(row)]} label={text.outcome(row)} />
        <strong>{text.type(row)}</strong>
        <span>{text.channel(row)}</span>
        <span>{fmtDateTime(row.created_at, NUMERIC_DATE_TIME)}</span>
        {text.shipmentStatus(row) ? <Chip size="xs" kind="info" label={text.shipmentStatus(row)} /> : null}
      </div>

      {stop ? (
        <>
          <p>
            {t('changeStops.why')}: <bdi>{firstText(row.metadata?.notes) ?? t('changeStops.noReason')}</bdi>
          </p>
          {pending ? <p className="sort-panel__hint">{t(`changeStops.effect.${stop}`)}</p> : null}
        </>
      ) : details.length === 0 ? (
        <p className="sort-panel__hint">{t('changeRequests.diff.empty')}</p>
      ) : (
        <table className="compare-table">
          <caption>{t('changeRequests.diff.title')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('changeRequests.diff.field')}</th>
              <th scope="col">{t('changeRequests.diff.before')}</th>
              <th scope="col">{t('changeRequests.diff.requested')}</th>
              <th scope="col">{t('changeRequests.diff.current')}</th>
            </tr>
          </thead>
          <tbody>
            {details.map((detail) => {
              const before = snapshotValue(row.metadata?.before_snapshot, detail);
              const now = current(detail);
              return (
                <tr key={detail}>
                  <th scope="row">
                    {t(`changeRequests.fields.${known(detail, ['promised_delivery_date', ...FIELD_KEYS])}`)}
                  </th>
                  <td data-label={t('changeRequests.diff.before')}>{cell(detail, before)}</td>
                  <td data-label={t('changeRequests.diff.requested')}>
                    <strong>{cell(detail, snapshotValue(row.metadata?.requested_snapshot, detail))}</strong>
                  </td>
                  <td data-label={t('changeRequests.diff.current')}>
                    {cell(detail, now)}
                    {pending && now !== before ? (
                      <span className="compare-table__note">
                        <Chip size="xs" kind="warn" label={t('changeRequests.diff.moved')} />
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {pending && lastError && !error ? (
        <p>
          {fill(t('changeRequests.lastError'), {
            reason: t(refusalText(new Error(String(lastError.code ?? '')))),
          })}
        </p>
      ) : null}
      {savedNote ? (
        <p>
          {t('changeRequests.reviewReason')}: <bdi>{savedNote}</bdi>
        </p>
      ) : null}

      {error ? <StateView kind="error" hint={error} /> : null}
      {pending ? (
        <>
          {canReview ? (
            <div className="field">
              <label className="field__label" htmlFor={noteId}>
                {t('changeRequests.note')}
              </label>
              <textarea id={noteId} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
              <p className="sort-panel__hint">{t('changeRequests.noteHint')}</p>
            </div>
          ) : null}
          <div className="sort-panel__actions">
            <Button
              label={t(
                `changeRequests.${review.isPending && review.variables.decision === 'approved' ? 'approving' : 'approve'}`,
              )}
              iconName="check"
              kind="primary"
              capability={CAP.MANUAL_REVIEW_RESOLVE}
              disabled={review.isPending}
              onClick={() => void decide('approved')}
            />
            <Button
              label={t(
                `changeRequests.${review.isPending && review.variables.decision === 'rejected' ? 'rejecting' : 'reject'}`,
              )}
              iconName="x"
              kind="danger"
              capability={CAP.MANUAL_REVIEW_RESOLVE}
              disabled={review.isPending}
              onClick={() => void decide('rejected')}
            />
          </div>
        </>
      ) : null}

      <div className="sort-panel__actions">
        {row.resource_id ? (
          <Button
            label={t('changeRequests.openShipment')}
            iconName="package"
            kind="ghost"
            capability={CAP.SHIPMENTS_READ}
            onClick={onOpenShipment}
          />
        ) : null}
        {canReadCases ? (
          <a className="btn btn--ghost" href={`/support/cases?case=${encodeURIComponent(row.id)}`}>
            {t('changeRequests.openCase')}
          </a>
        ) : null}
      </div>
    </div>
  );
}
