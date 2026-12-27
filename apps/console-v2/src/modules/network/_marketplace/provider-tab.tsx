// The organization's own work as a marketplace partner: awards to answer, requests to offer on, work and free time.
import { useState, type ReactNode } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  answerAward,
  joinAsPartner,
  saveAvailability,
  withdrawOffer,
} from '@/lib/data-source/marketplace-requests';
import { dateTimeInputValueInZone, zonedDateTimeInputToUtc } from '@/lib/date-input';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import {
  MarketplaceError,
  useMarketplaceAction,
  useOrganizationNames,
  useWorkboard,
} from '@/lib/marketplace-queries';
import { ViewTabs } from '../_network-labels';
import { FinishDialog } from './finish-dialog';
import { OfferDialog } from './offer-dialog';
import { ActionDialog, bar, Field, QueryState, quiet, stack, StatusChip, useMarketWords } from './parts';
import { canStillOffer, FINISHABLE_WORK, LIVE_OFFER, parseNumber, rec, recs, str, type Rec } from './records';

type View = 'awards' | 'requests' | 'work' | 'availability';
type Dialog =
  | { kind: 'join' }
  | { kind: 'accept' | 'decline'; award: Rec; offer?: Rec; title: string; price: string }
  | { kind: 'offer'; offer: Rec; requestId: string; title: string }
  | { kind: 'withdraw'; offerId: string; title: string }
  | { kind: 'finish'; work: Rec; contract: Rec; title: string }
  | { kind: 'availability'; row: Rec };
type Row = Rec & { id: string; title: string };

function JoinDialog({ name: start, onClose }: { name: string; onClose: () => void }) {
  const { t } = useI18n();
  const words = useMarketWords();
  const [name, setName] = useState(start);
  const [tried, setTried] = useState(false);
  const join = useMarketplaceAction((displayName: string) => joinAsPartner(displayName));
  return (
    <ActionDialog
      title={t('marketplaceRequests.join.title')}
      note={t('marketplaceRequests.join.note')}
      confirm={t('marketplaceRequests.join.confirm')}
      capability={CAP.MARKETPLACE_PARTICIPANTS_WRITE}
      busy={join.isPending}
      error={join.isError ? words.error(join.error, t('marketplaceRequests.join.failed')) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (!name.trim()) return;
        join.mutate(name.trim(), {
          onSuccess: (result) => {
            const pending = result.status !== 'approved';
            pushToast(
              t(`marketplaceRequests.join.${pending ? 'pending' : 'done'}`),
              pending ? 'info' : 'good',
            );
            onClose();
          },
        });
      }}
    >
      <Field
        label={t('marketplaceRequests.join.name')}
        error={tried && !name.trim() ? t('marketplaceRequests.fieldErrors.required') : undefined}
      >
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
    </ActionDialog>
  );
}

function AwardAnswerDialog({
  decision,
  award,
  offer,
  title,
  price,
  onClose,
}: {
  decision: 'accept' | 'decline';
  award: Rec;
  offer?: Rec;
  title: string;
  price: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useMarketWords();
  const answer = useMarketplaceAction(() =>
    answerAward(award, offer, decision === 'accept' ? 'approve' : 'reject'),
  );
  const key = `marketplaceRequests.${decision}`;
  // Nothing to confirm until the person looks at the new price.
  const changed = answer.error instanceof MarketplaceError && answer.error.code === 'award_changed';
  return (
    <ActionDialog
      title={fill(t(`${key}.title`), { name: title })}
      note={fill(t(`${key}.note`), { price: price || t('marketplaceRequests.offers.noPrice') })}
      confirm={t(`${key}.confirm`)}
      kind={decision === 'accept' ? 'primary' : 'danger'}
      capability={CAP.MARKETPLACE_AWARDS_WRITE}
      busy={answer.isPending}
      blocked={changed}
      error={answer.isError ? words.error(answer.error, t('marketplaceRequests.accept.failed')) : null}
      onClose={onClose}
      onConfirm={() =>
        answer.mutate(undefined, {
          onSuccess: () => {
            pushToast(t(`${key}.done`), 'good');
            onClose();
          },
        })
      }
    />
  );
}

function WithdrawDialog({
  offerId,
  title,
  onClose,
}: {
  offerId: string;
  title: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useMarketWords();
  const [reason, setReason] = useState('');
  const withdraw = useMarketplaceAction(() => withdrawOffer(offerId, reason.trim() || null));
  return (
    <ActionDialog
      title={fill(t('marketplaceRequests.withdraw.title'), { name: title })}
      note={t('marketplaceRequests.withdraw.note')}
      confirm={t('marketplaceRequests.withdraw.confirm')}
      kind="danger"
      capability={CAP.MARKETPLACE_OFFERS_WRITE}
      busy={withdraw.isPending}
      error={withdraw.isError ? words.error(withdraw.error, t('marketplaceRequests.withdraw.failed')) : null}
      onClose={onClose}
      onConfirm={() =>
        withdraw.mutate(undefined, {
          onSuccess: () => {
            pushToast(t('marketplaceRequests.withdraw.done'), 'good');
            onClose();
          },
        })
      }
    >
      <Field label={t('marketplaceRequests.form.reason')} optional>
        <textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
    </ActionDialog>
  );
}

function AvailabilityDialog({ row, onClose }: { row: Rec; onClose: () => void }) {
  const { t, timeZone } = useI18n();
  const words = useMarketWords();
  const capacity = rec(row.capacity);
  const local = (at: unknown) => (str(at) ? dateTimeInputValueInZone(new Date(str(at)), timeZone) : '');
  const count = (value: unknown) => (value === undefined || value === null ? '' : String(value));
  // Made once, so saving again after a lost connection changes the same row instead of adding another.
  const [id] = useState(() => str(row.id) || crypto.randomUUID());
  const [starts, setStarts] = useState(local(row.starts_at));
  const [ends, setEnds] = useState(local(row.ends_at));
  const [status, setStatus] = useState(str(row.availability_status) || 'available');
  const [shipments, setShipments] = useState(count(capacity.shipments));
  const [vehicles, setVehicles] = useState(count(capacity.vehicles));
  const [tried, setTried] = useState(false);
  const save = useMarketplaceAction(saveAvailability);

  const startsAt = zonedDateTimeInputToUtc(starts, timeZone);
  const endsAt = zonedDateTimeInputToUtc(ends, timeZone);
  const number = (text: string) => (text.trim() ? parseNumber(text) : undefined);
  const badCount = (text: string) => {
    const value = number(text);
    return value === null || (value !== undefined && (!Number.isInteger(value) || value < 0));
  };
  const errors = {
    starts: startsAt ? undefined : t('marketplaceRequests.fieldErrors.date'),
    ends: !endsAt
      ? t('marketplaceRequests.fieldErrors.date')
      : startsAt && Date.parse(endsAt) <= Date.parse(startsAt)
        ? t('marketplaceRequests.fieldErrors.order')
        : undefined,
    shipments: badCount(shipments) ? t('marketplaceRequests.fieldErrors.integer') : undefined,
    vehicles: badCount(vehicles) ? t('marketplaceRequests.fieldErrors.integer') : undefined,
  };
  const field = (
    label: string,
    error: string | undefined,
    value: string,
    set: (next: string) => void,
    time: boolean,
  ) => (
    <Field label={label} optional={!time} error={tried ? error : undefined}>
      <input
        type={time ? 'datetime-local' : 'text'}
        inputMode={time ? undefined : 'numeric'}
        value={value}
        onChange={(event) => set(event.target.value)}
      />
    </Field>
  );
  return (
    <ActionDialog
      title={t(`marketplaceRequests.availability.${str(row.id) ? 'editTitle' : 'addTitle'}`)}
      confirm={t('marketplaceRequests.form.save')}
      capability={CAP.MARKETPLACE_PARTICIPANTS_WRITE}
      busy={save.isPending}
      error={save.isError ? words.error(save.error, t('marketplaceRequests.availability.failed')) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (!startsAt || !endsAt || Object.values(errors).some(Boolean)) return;
        const next: Rec = { ...capacity };
        for (const [key, text] of [
          ['shipments', shipments],
          ['vehicles', vehicles],
        ] as const) {
          const value = number(text);
          if (value === undefined) delete next[key];
          else next[key] = value;
        }
        save.mutate(
          { id, startsAt, endsAt, status, capacity: next, metadata: rec(row.metadata) },
          {
            onSuccess: () => {
              pushToast(t('marketplaceRequests.availability.done'), 'good');
              onClose();
            },
          },
        );
      }}
    >
      {field(t('marketplaceRequests.availability.starts'), errors.starts, starts, setStarts, true)}
      {field(t('marketplaceRequests.availability.ends'), errors.ends, ends, setEnds, true)}
      <OrganizationTimeNote />
      <Field label={t('marketplaceRequests.columns.status')}>
        <select value={status} onChange={(event) => setStatus(event.target.value)}>
          {['available', 'unavailable', 'reserved'].map((code) => (
            <option key={code} value={code}>
              {words.status('availability', code)}
            </option>
          ))}
        </select>
      </Field>
      {field(words.field('shipments'), errors.shipments, shipments, setShipments, false)}
      {field(words.field('vehicles'), errors.vehicles, vehicles, setVehicles, false)}
    </ActionDialog>
  );
}

export function ProviderTab({
  organizationId,
  organizationName,
  currency,
  onOpenRequest,
}: {
  organizationId: string | undefined;
  organizationName: string;
  currency?: string | null;
  onOpenRequest: (requestId: string, title: string) => void;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const words = useMarketWords();
  const canRead = useCapability(CAP.MARKETPLACE_OFFERS_READ);
  const query = useWorkboard(canRead);
  const [view, setView] = useState<View | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [now] = useState(() => Date.now());
  const board = query.data ?? {};
  const names = useOrganizationNames(
    [...recs(board.visible_requests), ...recs(board.awards), ...recs(board.work_packages)].map((row) =>
      str(row.requester_organization_id),
    ),
  );
  if (!canRead) return <StateView kind="denied" capability={CAP.MARKETPLACE_OFFERS_READ} />;
  if (!query.isSuccess) {
    return (
      <QueryState
        query={query}
        capability={CAP.MARKETPLACE_OFFERS_READ}
        failed={t('marketplaceRequests.provider.failed')}
      />
    );
  }
  const close = () => setDialog(null);
  const profile = rec(board.participant_profile);
  if (!profile.id) {
    // The server keeps the request to join, so it is still known after a reload.
    const joining = str(rec(board.join_request).status);
    const asked = joining === 'pending';
    return (
      <>
        <StateView
          kind="empty"
          title={t('marketplaceRequests.join.title')}
          hint={t(
            `marketplaceRequests.join.${asked ? 'pending' : joining === 'rejected' ? 'declined' : 'note'}`,
          )}
          action={
            asked ? undefined : (
              <Button
                label={t('marketplaceRequests.join.confirm')}
                kind="primary"
                capability={CAP.MARKETPLACE_PARTICIPANTS_WRITE}
                onClick={() => setDialog({ kind: 'join' })}
              />
            )
          }
        />
        {dialog?.kind === 'join' ? <JoinDialog name={organizationName} onClose={close} /> : null}
      </>
    );
  }

  const requests = recs(board.visible_requests);
  const offers = recs(board.offers);
  const contracts = recs(board.contracts);
  const requestById = new Map(requests.map((request) => [str(request.id), request]));
  const titleOf = (request: Rec | undefined, fallback?: unknown) =>
    str(request?.title) ||
    str(fallback) ||
    (request ? words.kind(request.request_kind_key) : t('marketplaceRequests.request.untitled'));
  const requester = (row: Rec) =>
    str(rec(names.data)[str(row.requester_organization_id)]) || t('marketplaceRequests.partner.unnamed');
  const offerFor = (requestId: string) => offers.find((offer) => str(offer.request_id) === requestId);

  const awardRows: Row[] = recs(board.awards)
    .filter((award) => award.status === 'pending_acceptance')
    .map((award) => {
      const offer = offers.find((entry) => entry.id === award.offer_id);
      return {
        ...award,
        id: str(award.id),
        title: titleOf(requestById.get(str(award.request_id))),
        requester: requester(award),
        price: words.price(offer?.pricing),
        offer,
      };
    });
  const requestRows: Row[] = requests
    .filter((request) => canStillOffer(request, organizationId, now))
    .map((request) => {
      const offer = offerFor(str(request.id));
      return {
        ...request,
        id: str(request.id),
        title: titleOf(request),
        requester: requester(request),
        price: words.price(offer?.pricing),
        offer_status: str(offer?.status),
        offer,
      };
    });
  const workRows: Row[] = recs(board.work_packages).map((work) => ({
    ...work,
    id: str(work.id),
    title: titleOf(requestById.get(str(work.request_id)), rec(work.summary).title),
    requester: requester(work),
    status: str(work.status),
  }));
  const availabilityRows: Row[] = recs(board.availability_windows)
    .filter((window) => Date.parse(str(window.ends_at)) > now)
    .map((window) => ({
      ...window,
      id: str(window.id),
      title: fmtDateTime(str(window.starts_at)),
      shipments: rec(window.capacity).shipments,
      vehicles: rec(window.capacity).vehicles,
    }));

  const text = (key: string, label: string): DataTableColumn<Row> => ({
    key,
    label,
    sortable: true,
    filterable: true,
    render: (raw) => <bdi>{str(raw) || '—'}</bdi>,
  });
  const when = (key: string, label: string): DataTableColumn<Row> => ({
    key,
    label,
    sortable: true,
    render: (raw) => (str(raw) ? fmtDateTime(str(raw)) : '—'),
  });
  const amount = (key: string, label: string): DataTableColumn<Row> => ({
    key,
    label,
    type: 'number',
    align: 'right',
    sortable: true,
    render: (raw) => (
      <bdi>{raw === undefined || raw === null || raw === '' ? '—' : fmtNumber(Number(raw))}</bdi>
    ),
  });
  const chip = (key: string, label: string, group: string): DataTableColumn<Row> => ({
    key,
    label,
    sortable: true,
    filterable: true,
    searchText: (row) => words.status(group, row[key]),
    render: (raw) => <StatusChip group={group} status={raw} />,
  });
  const title = text('title', t('marketplaceRequests.columns.request'));
  const from = text('requester', t('marketplaceRequests.request.requester'));
  const table = (
    key: View,
    rows: Row[],
    columns: Array<DataTableColumn<Row>>,
    rowActions: Array<DataTableAction<Row>>,
    onRowClick: (row: Row) => void,
  ): ReactNode =>
    rows.length === 0 ? (
      <StateView kind="empty" hint={t(`marketplaceRequests.provider.empty.${key}`)} />
    ) : (
      <DataTable<Row>
        key={key}
        columns={columns}
        rows={rows}
        viewKey={`marketplace_provider_${key}`}
        entityKind={`marketplace_provider_${key}`}
        allowSelection={false}
        rowActions={rowActions}
        onRowClick={onRowClick}
      />
    );
  const openRequest = (row: Row) => onOpenRequest(str(row.request_id) || row.id, row.title);
  const approved = profile.status === 'approved' && profile.compliance_state === 'approved';
  const active = view ?? (awardRows.length ? 'awards' : 'requests');

  return (
    <div style={stack}>
      {approved ? null : (
        <p role="status" style={quiet}>
          {t(`marketplaceRequests.provider.${profile.status === 'suspended' ? 'suspended' : 'notApproved'}`)}
        </p>
      )}
      <div style={{ ...bar, justifyContent: 'space-between' }}>
        <ViewTabs<View>
          ariaLabel={t('marketplaceRequests.provider.views')}
          active={active}
          onChange={setView}
          tabs={[
            { key: 'awards', label: t('marketplaceRequests.provider.tabs.awards'), count: awardRows.length },
            {
              key: 'requests',
              label: t('marketplaceRequests.provider.tabs.requests'),
              count: requestRows.length,
            },
            { key: 'work', label: t('marketplaceRequests.provider.tabs.work'), count: workRows.length },
            {
              key: 'availability',
              label: t('marketplaceRequests.provider.tabs.availability'),
              count: availabilityRows.length,
            },
          ]}
        />
        {active === 'availability' ? (
          <Button
            label={t('marketplaceRequests.availability.add')}
            iconName="plus"
            kind="ghost"
            capability={CAP.MARKETPLACE_PARTICIPANTS_WRITE}
            onClick={() => setDialog({ kind: 'availability', row: {} })}
          />
        ) : null}
      </div>

      {active === 'awards'
        ? table(
            'awards',
            awardRows,
            [
              title,
              from,
              text('price', t('marketplaceRequests.offers.price')),
              when('expires_at', t('marketplaceRequests.provider.answerBy')),
            ],
            (['accept', 'decline'] as const).map((kind) => ({
              label: t(`marketplaceRequests.${kind}.confirm`),
              icon: kind === 'accept' ? 'check' : 'close',
              kind: kind === 'accept' ? ('primary' as const) : ('danger' as const),
              capability: CAP.MARKETPLACE_AWARDS_WRITE,
              onClick: (row: Row) =>
                setDialog({
                  kind,
                  award: row,
                  offer: rec(row.offer),
                  title: row.title,
                  price: str(row.price),
                }),
            })),
            openRequest,
          )
        : null}
      {active === 'requests'
        ? table(
            'requests',
            requestRows,
            [
              title,
              from,
              when('expires_at', t('marketplaceRequests.create.closes')),
              text('price', t('marketplaceRequests.provider.myOffer')),
              chip('offer_status', t('marketplaceRequests.columns.status'), 'offer'),
            ],
            [
              {
                label: t('marketplaceRequests.provider.offer'),
                icon: 'edit',
                kind: 'primary',
                capability: CAP.MARKETPLACE_OFFERS_WRITE,
                hidden: () => !approved,
                onClick: (row) =>
                  setDialog({ kind: 'offer', offer: rec(row.offer), requestId: row.id, title: row.title }),
              },
              {
                label: t('marketplaceRequests.withdraw.confirm'),
                icon: 'close',
                kind: 'danger',
                capability: CAP.MARKETPLACE_OFFERS_WRITE,
                hidden: (row) => !LIVE_OFFER.includes(str(row.offer_status)),
                onClick: (row) =>
                  setDialog({ kind: 'withdraw', offerId: str(rec(row.offer).id), title: row.title }),
              },
            ],
            openRequest,
          )
        : null}
      {active === 'work'
        ? table(
            'work',
            workRows,
            [
              title,
              from,
              chip('status', t('marketplaceRequests.columns.status'), 'work'),
              when('created_at', t('marketplaceRequests.columns.started')),
              when('completed_at', t('marketplaceRequests.columns.finished')),
            ],
            [
              {
                label: t('marketplaceRequests.finish.confirm'),
                icon: 'check',
                kind: 'primary',
                hidden: (row) => !FINISHABLE_WORK.includes(str(row.status)),
                onClick: (row) =>
                  setDialog({
                    kind: 'finish',
                    work: row,
                    contract: contracts.find((contract) => contract.id === row.contract_id) ?? {},
                    title: row.title,
                  }),
              },
            ],
            openRequest,
          )
        : null}
      {active === 'availability'
        ? table(
            'availability',
            availabilityRows,
            [
              when('starts_at', t('marketplaceRequests.availability.starts')),
              when('ends_at', t('marketplaceRequests.availability.ends')),
              chip('availability_status', t('marketplaceRequests.columns.status'), 'availability'),
              amount('shipments', words.field('shipments')),
              amount('vehicles', words.field('vehicles')),
            ],
            [],
            (row) => setDialog({ kind: 'availability', row }),
          )
        : null}

      {dialog?.kind === 'accept' || dialog?.kind === 'decline' ? (
        <AwardAnswerDialog
          decision={dialog.kind}
          award={dialog.award}
          offer={dialog.offer}
          title={dialog.title}
          price={dialog.price}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === 'offer' ? (
        <OfferDialog
          mode="submit"
          offer={dialog.offer}
          requestId={dialog.requestId}
          subject={dialog.title}
          currency={currency}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === 'withdraw' ? (
        <WithdrawDialog offerId={dialog.offerId} title={dialog.title} onClose={close} />
      ) : null}
      {dialog?.kind === 'finish' ? (
        <FinishDialog work={dialog.work} contract={dialog.contract} title={dialog.title} onClose={close} />
      ) : null}
      {dialog?.kind === 'availability' ? <AvailabilityDialog row={dialog.row} onClose={close} /> : null}
    </div>
  );
}
