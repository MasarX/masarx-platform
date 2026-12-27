// One request in the drawer: who can see it, the offers to compare, the work that followed and what happened when.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  cancelRequest,
  expireRequest,
  reopenRequest,
  savePrivatePool,
} from '@/lib/data-source/marketplace-requests';
import { fill, useI18n } from '@/lib/i18n';
import {
  useMarketplaceAction,
  useMatches,
  usePriceSuggestion,
  useRequestWorkspace,
} from '@/lib/marketplace-queries';
import { calendarDateInstant, isCalendarDate } from '@/lib/date-input';
import { DATE_ONLY, ViewTabs } from '../_network-labels';
import { WithdrawAwardDialog } from '../_marketplace-contracts/contract-actions';
import { AudienceDialog, poolOf } from './audience';
import { FINISH_CAPS, FinishDialog } from './finish-dialog';
import { OfferDialog, type OfferMode } from './offer-dialog';
import {
  ActionDialog,
  bar,
  Field,
  FormError,
  QueryState,
  quiet,
  stack,
  StatusChip,
  useMarketWords,
} from './parts';
import {
  ENDED,
  FINISHABLE_WORK,
  historyOf,
  LIVE_OFFER,
  lowestOfferId,
  OPEN,
  rec,
  recs,
  str,
  termKeys,
  termText,
  type Rec,
} from './records';

type Tab = 'offers' | 'partners' | 'work' | 'history';
type Dialog =
  | { kind: 'post' | 'change' | 'close' | 'discard' | 'expire' | 'reopen' }
  | { kind: 'offer'; mode: OfferMode; offer: Rec }
  | { kind: 'finish'; work: Rec }
  | { kind: 'withdrawAward'; award: Rec };

/** Request details as rows, in the words and formats of the app language. */
function useDetailRows() {
  const { fmtDateTime, fmtNumber, t } = useI18n();
  const words = useMarketWords();
  return (details: Rec): KvRow[] =>
    Object.entries(details).flatMap(([key, value]) => {
      const text =
        typeof value === 'boolean'
          ? t(value ? 'marketplaceRequests.form.yes' : 'marketplaceRequests.form.no')
          : typeof value === 'number'
            ? fmtNumber(value)
            : Array.isArray(value)
              ? termText(
                  value.filter((entry) => typeof entry === 'string'),
                  words.value,
                )
              : typeof value !== 'string' || !value
                ? ''
                : isCalendarDate(value)
                  ? fmtDateTime(calendarDateInstant(value), DATE_ONLY)
                  : /^\d{4}-\d{2}-\d{2}T/.test(value)
                    ? fmtDateTime(value)
                    : value;
      return text && !/_id$/.test(key) ? [{ key, label: words.field(key), value: <bdi>{text}</bdi> }] : [];
    });
}

export function PriceHint({ kindKey, details = {} }: { kindKey: string; details?: Rec }) {
  const { t, tCount } = useI18n();
  const words = useMarketWords();
  const query = usePriceSuggestion(kindKey, details);
  const {
    average_total_amount: average,
    offer_count: count,
    currency,
    rate_basis,
  } = rec(query.data?.observations);
  if (!query.isSuccess) return null;
  const known = average !== null && average !== undefined && Number.isFinite(Number(average));
  return (
    <p style={quiet}>
      {known
        ? fill(t('marketplaceRequests.price.average'), {
            price: words.price({ amount: average, currency, rate_basis }),
            offers: tCount('marketplaceRequests.price.offers', Number(count) || 0),
          })
        : t('marketplaceRequests.price.none')}
    </p>
  );
}

function OfferCard({
  offer,
  name,
  lowest,
  main,
  actions,
  onAct,
}: {
  offer: Rec;
  name: string;
  lowest: boolean;
  main: boolean;
  actions: boolean;
  onAct: (mode: OfferMode) => void;
}) {
  const { t, fmtDateTime } = useI18n();
  const words = useMarketWords();
  const terms = rec(offer.terms);
  const rows: KvRow[] = termKeys(terms)
    .filter((key) => termText(terms[key]))
    .map((key) => ({ key, label: words.field(key), value: <bdi>{termText(terms[key], words.value)}</bdi> }));
  if (str(offer.expires_at)) {
    rows.push({
      key: 'expires_at',
      label: t('marketplaceRequests.offers.validUntil'),
      value: fmtDateTime(str(offer.expires_at)),
    });
  }
  return (
    <li className="card" style={{ ...stack, listStyle: 'none' }}>
      <div style={{ ...bar, justifyContent: 'space-between' }}>
        <strong>
          <bdi>{name}</bdi>
        </strong>
        <StatusChip group="offer" status={offer.status} />
      </div>
      <div style={bar}>
        <strong style={{ fontSize: 'var(--text-lg)' }}>
          <bdi>{words.price(offer.pricing) || t('marketplaceRequests.offers.noPrice')}</bdi>
        </strong>
        {lowest ? <span style={quiet}>{t('marketplaceRequests.offers.lowest')}</span> : null}
      </div>
      {str(offer.message) ? (
        <p style={quiet}>
          <bdi>{str(offer.message)}</bdi>
        </p>
      ) : null}
      {rows.length ? <KvGrid rows={rows} /> : null}
      {actions && LIVE_OFFER.includes(str(offer.status)) ? (
        <div style={bar}>
          <Button
            label={t('marketplaceRequests.award.open')}
            ariaLabel={fill(t('marketplaceRequests.award.title'), { name })}
            kind={main ? 'primary' : 'ghost'}
            capability={CAP.MARKETPLACE_AWARDS_WRITE}
            onClick={() => onAct('award')}
          />
          <Button
            label={t('marketplaceRequests.counter.open')}
            ariaLabel={fill(t('marketplaceRequests.counter.title'), { name })}
            kind="ghost"
            capability={CAP.MARKETPLACE_REQUESTS_WRITE}
            onClick={() => onAct('counter')}
          />
        </div>
      ) : null}
    </li>
  );
}

/** Partners that fit the request, best first, with one click to add them to the private pool. */
function Matches({ request }: { request: Rec }) {
  const { t, fmtNumber } = useI18n();
  const words = useMarketWords();
  const query = useMatches(str(request.id));
  const pool = poolOf(request);
  const invite = useMarketplaceAction((organizationId: string) =>
    savePrivatePool(str(request.id), [...pool, organizationId], str(request.updated_at) || null),
  );
  const state = (
    <QueryState
      query={query}
      capability={CAP.MARKETPLACE_REQUESTS_READ}
      failed={t('marketplaceRequests.matches.failed')}
    />
  );
  if (!query.isSuccess) return state;
  const matches = recs(query.data.matches).filter((match) => !pool.includes(str(match.organization_id)));
  return (
    <div style={stack}>
      <div className="section-eyebrow" style={{ paddingInline: 0 }}>
        {t('marketplaceRequests.matches.title')}
      </div>
      {matches.length === 0 ? <p style={quiet}>{t('marketplaceRequests.matches.empty')}</p> : null}
      {matches.map((match) => {
        const name = str(match.display_name) || t('marketplaceRequests.partner.unnamed');
        const score = Number(match.score);
        return (
          <div key={str(match.organization_id)} style={{ ...bar, justifyContent: 'space-between' }}>
            <span>
              <bdi>{name}</bdi>{' '}
              {Number.isFinite(score) && match.score !== null ? (
                <span style={quiet}>
                  {fill(t('marketplaceRequests.matches.score'), { n: fmtNumber(Math.round(score)) })}
                </span>
              ) : null}
            </span>
            <Button
              label={t('marketplaceRequests.matches.invite')}
              ariaLabel={fill(t('marketplaceRequests.matches.inviteName'), { name })}
              kind="ghost"
              size="sm"
              capability={CAP.MARKETPLACE_REQUESTS_WRITE}
              disabled={invite.isPending}
              onClick={() =>
                invite.mutate(str(match.organization_id), {
                  onSuccess: () =>
                    pushToast(fill(t('marketplaceRequests.matches.invited'), { name }), 'good'),
                })
              }
            />
          </div>
        );
      })}
      {invite.isError ? (
        <FormError>{words.error(invite.error, t('marketplaceRequests.audience.changeFailed'))}</FormError>
      ) : null}
    </div>
  );
}

/** Closing, discarding, ending offers early and reopening: one question each, with a reason where the server keeps one. */
function StatusDialog({
  kind,
  requestId,
  onClose,
}: {
  kind: 'close' | 'discard' | 'expire' | 'reopen';
  requestId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useMarketWords();
  const [reason, setReason] = useState('');
  const action = useMarketplaceAction(() => {
    if (kind === 'reopen') return reopenRequest(requestId);
    return kind === 'expire'
      ? expireRequest(requestId, reason.trim() || null)
      : cancelRequest(requestId, reason.trim() || null);
  });
  const key = `marketplaceRequests.${kind}`;
  return (
    <ActionDialog
      title={t(`${key}.title`)}
      note={t(`${key}.note`)}
      confirm={t(`${key}.confirm`)}
      kind={kind === 'reopen' ? 'primary' : 'danger'}
      capability={CAP.MARKETPLACE_REQUESTS_WRITE}
      busy={action.isPending}
      error={action.isError ? words.error(action.error, t(`${key}.failed`)) : null}
      onClose={onClose}
      onConfirm={() =>
        action.mutate(undefined, {
          onSuccess: () => {
            pushToast(t(`${key}.done`), 'good');
            onClose();
          },
        })
      }
    >
      {kind === 'reopen' || kind === 'discard' ? null : (
        <Field label={t('marketplaceRequests.form.reason')} optional>
          <textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
        </Field>
      )}
    </ActionDialog>
  );
}

export function RequestWorkspace({
  requestId,
  organizationId,
  currency,
  items = [],
}: {
  requestId: string;
  /** The signed-in organization. The server only lets it change its own requests. */
  organizationId: string | undefined;
  currency?: string | null;
  /** What is to be moved. The workspace answer leaves it out, so the page passes it in. */
  items?: { id: string; label: string; quantity: number }[];
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const words = useMarketWords();
  const detailRows = useDetailRows();
  const query = useRequestWorkspace(requestId);
  const [tab, setTab] = useState<Tab>('offers');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  if (!query.data) {
    return (
      <QueryState
        query={query}
        capability={CAP.MARKETPLACE_REQUESTS_READ}
        failed={t('marketplaceRequests.request.failed')}
      />
    );
  }

  const workspace = query.data;
  const request = rec(workspace.request);
  const status = str(request.status);
  const names = rec(workspace.organization_names);
  const nameOf = (id: unknown) => str(names[str(id)]) || t('marketplaceRequests.partner.unnamed');
  const own = Boolean(organizationId) && str(request.requester_organization_id) === organizationId;
  const offers = recs(workspace.offers);
  const contracts = recs(workspace.contracts);
  const work = recs(workspace.work_packages);
  const history = historyOf(workspace);
  const open = OPEN.includes(status);
  const draft = status === 'draft';
  const lowest = lowestOfferId(offers);
  const live = offers.filter((offer) => LIVE_OFFER.includes(str(offer.status)));
  const waiting = recs(workspace.awards).find((award) => award.status === 'pending_acceptance');
  const pool = poolOf(request);
  const visibility = str(request.release_state) || 'private_pool';
  const title = str(request.title) || words.kind(request.request_kind_key);
  const close = () => setDialog(null);
  const act = (
    kind: 'post' | 'change' | 'close' | 'discard' | 'expire' | 'reopen',
    label: string,
    look: 'primary' | 'ghost',
  ) => (
    <Button
      label={label}
      kind={look}
      capability={CAP.MARKETPLACE_REQUESTS_WRITE}
      onClick={() => setDialog({ kind })}
    />
  );

  const facts: KvRow[] = [
    ...(own
      ? []
      : [
          {
            key: 'requester',
            label: t('marketplaceRequests.request.requester'),
            value: <bdi>{nameOf(request.requester_organization_id)}</bdi>,
          },
        ]),
    ...(str(request.summary)
      ? [
          {
            key: 'summary',
            label: t('marketplaceRequests.create.summary'),
            value: <bdi>{str(request.summary)}</bdi>,
          },
        ]
      : []),
    ...(str(request.expires_at) && !ENDED.includes(status)
      ? [
          {
            key: 'closes',
            label: t('marketplaceRequests.create.closes'),
            value: fmtDateTime(str(request.expires_at)),
          },
        ]
      : []),
    ...detailRows(rec(request.request_details)),
    ...items.map((item) => ({ key: item.id, label: item.label, value: fmtNumber(item.quantity) })),
  ];

  return (
    <div style={{ ...stack, padding: 'var(--s-3)' }}>
      <div style={bar}>
        <StatusChip group="request" status={status} />
        <span style={quiet}>{words.kind(request.request_kind_key)}</span>
        <span style={quiet}>{words.audience(visibility)}</span>
      </div>
      {own ? (
        <div style={bar}>
          {draft ? act('post', t('marketplaceRequests.create.post'), 'primary') : null}
          {draft ? act('discard', t('marketplaceRequests.discard.confirm'), 'ghost') : null}
          {ENDED.includes(status) ? act('reopen', t('marketplaceRequests.reopen.confirm'), 'primary') : null}
          {open ? act('close', t('marketplaceRequests.close.confirm'), 'ghost') : null}
          {open || status === 'award_pending_acceptance'
            ? act('expire', t('marketplaceRequests.expire.confirm'), 'ghost')
            : null}
        </div>
      ) : null}
      {waiting ? (
        <div style={bar}>
          <p role="status" style={quiet}>
            {fill(t('marketplaceRequests.award.waiting'), {
              name: nameOf(waiting.supplier_organization_id),
            })}
          </p>
          {own ? (
            <Button
              label={t('marketplaceContracts.withdrawAward.open')}
              kind="ghost"
              capability={CAP.MARKETPLACE_AWARDS_WRITE}
              onClick={() => setDialog({ kind: 'withdrawAward', award: waiting })}
            />
          ) : null}
        </div>
      ) : null}
      {facts.length ? <KvGrid rows={facts} /> : null}

      <ViewTabs<Tab>
        ariaLabel={t('marketplaceRequests.request.sections')}
        active={tab}
        onChange={setTab}
        tabs={[
          { key: 'offers', label: t('marketplaceRequests.request.tabs.offers'), count: offers.length },
          { key: 'partners', label: t('marketplaceRequests.request.tabs.partners'), count: pool.length },
          { key: 'work', label: t('marketplaceRequests.request.tabs.work'), count: work.length },
          { key: 'history', label: t('marketplaceRequests.request.tabs.history') },
        ]}
      />

      {tab === 'offers' ? (
        <div style={stack}>
          {own && (draft || open) ? (
            <PriceHint kindKey={str(request.request_kind_key)} details={rec(request.request_details)} />
          ) : null}
          {offers.length === 0 ? (
            <StateView
              kind="empty"
              title={t('marketplaceRequests.offers.emptyTitle')}
              hint={t(`marketplaceRequests.offers.${draft ? 'draft' : own ? 'empty' : 'noneYours'}`)}
            />
          ) : (
            <ul style={{ ...stack, margin: 0, padding: 0 }}>
              {offers.map((offer) => (
                <OfferCard
                  key={str(offer.id)}
                  offer={offer}
                  name={nameOf(offer.supplier_organization_id)}
                  lowest={offer.id === lowest}
                  main={live.length === 1 || offer.id === lowest}
                  actions={own && open}
                  onAct={(mode) => setDialog({ kind: 'offer', mode, offer })}
                />
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {tab === 'partners' ? (
        <div style={stack}>
          <div style={{ ...bar, justifyContent: 'space-between' }}>
            <strong>{words.audience(visibility)}</strong>
            {own && open ? act('change', t('marketplaceRequests.audience.change'), 'ghost') : null}
          </div>
          {visibility !== 'private_pool' ? (
            <p style={quiet}>{t(`marketplaceRequests.audience.${visibility}Note`, '')}</p>
          ) : pool.length ? (
            <ul style={{ margin: 0, paddingInlineStart: 'var(--s-4)' }}>
              {pool.map((id) => (
                <li key={id}>
                  <bdi>{nameOf(id)}</bdi>
                </li>
              ))}
            </ul>
          ) : (
            <p style={quiet}>{t('marketplaceRequests.audience.nobody')}</p>
          )}
          {own && (draft || open) && visibility === 'private_pool' ? <Matches request={request} /> : null}
        </div>
      ) : null}

      {tab === 'work' ? (
        contracts.length + work.length === 0 ? (
          <StateView
            kind="empty"
            title={t('marketplaceRequests.work.emptyTitle')}
            hint={t('marketplaceRequests.work.empty')}
          />
        ) : (
          <div style={stack}>
            {contracts.map((contract) => (
              <div
                key={str(contract.id)}
                className="card"
                style={{ ...bar, justifyContent: 'space-between' }}
              >
                <span>
                  {fill(t('marketplaceRequests.work.contractWith'), {
                    name: nameOf(contract.supplier_organization_id),
                  })}
                </span>
                <StatusChip group="contract" status={contract.status} />
              </div>
            ))}
            {work.map((item) => (
              <div key={str(item.id)} className="card" style={{ ...bar, justifyContent: 'space-between' }}>
                <span style={bar}>
                  <bdi>{str(rec(item.summary).title) || title}</bdi>
                  <StatusChip group="work" status={item.status} />
                </span>
                {FINISHABLE_WORK.includes(str(item.status)) ? (
                  <Button
                    label={t('marketplaceRequests.finish.confirm')}
                    kind="primary"
                    anyCapabilities={FINISH_CAPS}
                    onClick={() => setDialog({ kind: 'finish', work: item })}
                  />
                ) : null}
              </div>
            ))}
          </div>
        )
      ) : null}

      {tab === 'history' ? (
        <ol style={{ ...stack, margin: 0, padding: 0, listStyle: 'none' }}>
          {history.map((entry, index) => (
            <li key={`${entry.at}-${entry.event}-${index}`}>
              <div>
                {fill(t(`marketplaceRequests.history.${entry.event}`), {
                  name: entry.partner ? nameOf(entry.partner) : '',
                })}
              </div>
              <div style={quiet}>
                <time dateTime={entry.at}>{fmtDateTime(entry.at)}</time>
                {entry.note ? (
                  <>
                    {' · '}
                    <bdi>{entry.note}</bdi>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {dialog?.kind === 'post' || dialog?.kind === 'change' ? (
        <AudienceDialog
          mode={dialog.kind}
          request={request}
          names={names}
          organizationId={organizationId}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === 'close' ||
      dialog?.kind === 'discard' ||
      dialog?.kind === 'expire' ||
      dialog?.kind === 'reopen' ? (
        <StatusDialog kind={dialog.kind} requestId={requestId} onClose={close} />
      ) : null}
      {dialog?.kind === 'offer' ? (
        <OfferDialog
          mode={dialog.mode}
          offer={dialog.offer}
          requestId={requestId}
          subject={nameOf(dialog.offer.supplier_organization_id)}
          currency={currency}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === 'withdrawAward' ? (
        <WithdrawAwardDialog
          awardId={str(dialog.award.id)}
          name={nameOf(dialog.award.supplier_organization_id)}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === 'finish' ? (
        <FinishDialog
          work={dialog.work}
          contract={contracts.find((contract) => contract.id === dialog.work.contract_id) ?? {}}
          title={str(rec(dialog.work.summary).title) || title}
          onClose={close}
        />
      ) : null}
    </div>
  );
}

/** Awards straight from the offers list. The list has no price or terms, so the request is read first. */
export function AwardFromList({
  requestId,
  offerId,
  currency,
  onClose,
}: {
  requestId: string;
  offerId: string;
  currency?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const query = useRequestWorkspace(requestId);
  const offer = recs(query.data?.offers).find((entry) => entry.id === offerId);
  if (offer) {
    const name = str(rec(query.data?.organization_names)[str(offer.supplier_organization_id)]);
    return (
      <OfferDialog
        mode="award"
        offer={offer}
        requestId={requestId}
        subject={name || t('marketplaceRequests.partner.unnamed')}
        currency={currency}
        onClose={onClose}
      />
    );
  }
  return (
    <Modal open title={t('marketplaceRequests.award.open')} onClose={onClose}>
      {query.isSuccess ? (
        <StateView kind="error" hint={t('marketplaceRequests.errors.offer_not_found')} />
      ) : (
        <QueryState
          query={query}
          capability={CAP.MARKETPLACE_REQUESTS_READ}
          failed={t('marketplaceRequests.request.failed')}
        />
      )}
    </Modal>
  );
}
