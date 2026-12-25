// bank-recon-table.tsx: the account selector, the match table and the statement line drawer.
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { useBankAccountBalance } from '@/lib/queries';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import {
  signedAmount,
  type BankAccountRow,
  type BankLineView,
  type BankReconMatchPolicy,
  type BankReconMatchTarget,
} from './_bank-match';
import { agingBucket } from './_matcher';
import { DetailRow } from './_shared';
import { FinanceTabs } from './_tabs';
import { waitingLabel } from './_time';

export function BankAccountSelector({
  accounts,
  selectedId,
  onSelect,
  ...cardProps
}: {
  accounts: BankAccountRow[];
  selectedId: string;
  onSelect: (account: BankAccountRow) => void;
  now: Date;
  suspenseAgingSlaHours: number;
  openItemsWarnThreshold: number;
}) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t('financeUi.bank.accounts')}
      style={{ display: 'flex', gap: '10px', padding: '12px 16px', overflowX: 'auto', flex: 'none' }}
    >
      {accounts.map((account) => (
        <BankAccountCard
          key={account.id}
          account={account}
          selected={account.id === selectedId}
          onSelect={onSelect}
          {...cardProps}
        />
      ))}
    </div>
  );
}

/** Owns its balance query, so a match refreshes only the account it changed. */
function BankAccountCard({
  account,
  selected,
  onSelect,
  now,
  suspenseAgingSlaHours,
  openItemsWarnThreshold,
}: {
  account: BankAccountRow;
  selected: boolean;
  onSelect: (account: BankAccountRow) => void;
  now: Date;
  suspenseAgingSlaHours: number;
  openItemsWarnThreshold: number;
}) {
  const { t, fmtCurrency, fmtNumber, fmtRelative } = useI18n();
  const { data } = useBankAccountBalance(account.id);
  const last4 = account.iban_last4 || account.account_last4;
  const bank = account.bank_name?.trim() ?? '';
  const waiting =
    data && data.balance < 0 && data.last_match_at ? waitingLabel(data.last_match_at, now, fmtNumber) : null;
  return (
    <button
      type="button"
      className="card"
      aria-pressed={selected}
      onClick={() => onSelect(account)}
      style={{
        flex: '1 0 230px',
        maxWidth: '360px',
        textAlign: 'start',
        borderColor: selected ? 'var(--accent)' : undefined,
        background: selected ? 'var(--accent-soft)' : undefined,
      }}
    >
      <span style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <bdi style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{account.name}</bdi>
        {data ? (
          data.open_items > 0 ? (
            <Chip
              label={fill(t('financeUi.bank.openLines'), { n: fmtNumber(data.open_items) })}
              kind={data.open_items > openItemsWarnThreshold ? 'warn' : 'info'}
              size="xs"
              title={fill(t('bankRecon.card.openThreshold'), { n: openItemsWarnThreshold })}
            />
          ) : (
            <Chip
              label={t(data.last_match_at ? 'financeUi.bank.allMatched' : 'financeUi.bank.noLines')}
              kind={data.last_match_at ? 'good' : 'neutral'}
              size="xs"
              title={
                data.last_match_at
                  ? `${t('bankRecon.fields.lastMatch')}: ${fmtRelative(data.last_match_at, now.getTime())}`
                  : undefined
              }
            />
          )
        ) : null}
      </span>
      <span
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          marginTop: '6px',
        }}
      >
        <bdi style={{ color: 'var(--ink-3)' }}>
          {[bank, last4 ? `•••• ${last4}` : ''].filter(Boolean).join(' · ')}
        </bdi>
        <bdi style={{ fontWeight: 600, color: data && data.balance < 0 ? 'var(--danger-ink)' : undefined }}>
          {data ? fmtCurrency(data.balance, account.currency) : '—'}
        </bdi>
      </span>
      {waiting ? (
        <span style={{ display: 'block', marginTop: '6px' }}>
          <Chip
            label={fill(t('financeUi.bank.waiting'), { time: waiting })}
            kind={agingBucket(data!.last_match_at!, now, suspenseAgingSlaHours).tone}
            size="xs"
            title={fill(t('bankRecon.card.unresolvedTitle'), { age: waiting, hours: suspenseAgingSlaHours })}
          />
        </span>
      ) : null}
    </button>
  );
}

type LineTab = 'open' | 'matched' | 'all';

function matchState(view: BankLineView): { key: 'matched' | 'ready' | 'choose' | 'none'; kind: ChipKind } {
  if (view.state === 'matched') return { key: 'matched', kind: 'good' };
  if (view.possible.length === 0) return { key: 'none', kind: 'neutral' };
  return view.possible.length === 1 ? { key: 'ready', kind: 'info' } : { key: 'choose', kind: 'warn' };
}

function MatchChip({ view }: { view: BankLineView }) {
  const { t } = useI18n();
  const state = matchState(view);
  return <Chip label={t(`financeUi.bank.status.${state.key}`)} kind={state.kind} size="xs" />;
}

export function BankLinesTable({
  views,
  onOpen,
  onUnmatch,
  unmatchDisabledReason,
}: {
  views: BankLineView[];
  onOpen: (view: BankLineView) => void;
  onUnmatch: (view: BankLineView) => void;
  unmatchDisabledReason?: string;
}) {
  const { t, tCount, fmtCurrency, fmtDateTime } = useI18n();
  const [tab, setTab] = useState<LineTab>('open');
  const open = views.filter((view) => view.state === 'open');
  const matched = views.filter((view) => view.state === 'matched');
  const rows = { open, matched, all: views }[tab];
  const label = (key: string) => t(`financeUi.bank.columns.${key}`);

  const columns: Array<DataTableColumn<BankLineView>> = [
    {
      key: 'occurred_at',
      phone: 'detail',
      label: label('date'),
      sortable: true,
      render: (_raw, view) => (
        <bdi title={fmtDateTime(view.occurred_at)}>
          {fmtDateTime(view.occurred_at, { day: 'numeric', month: 'short', year: 'numeric' })}
        </bdi>
      ),
    },
    {
      key: 'text',
      phone: 'name',
      label: label('line'),
      sortable: true,
      render: (_raw, view) => <bdi>{view.text}</bdi>,
    },
    {
      key: 'bank_amount',
      phone: 'detail',
      label: label('bankAmount'),
      align: 'right',
      sortable: true,
      render: (_raw, view) => <bdi>{fmtCurrency(view.bank_amount, view.line.currency)}</bdi>,
    },
    {
      key: 'record',
      label: label('record'),
      sortable: true,
      render: (_raw, view) =>
        view.record ? (
          <span>{view.record}</span>
        ) : (
          <span style={{ color: 'var(--ink-3)' }}>
            {view.possible.length
              ? tCount('financeUi.bank.possible', view.possible.length)
              : t('financeUi.bank.possible.zero')}
          </span>
        ),
    },
    {
      key: 'our_amount',
      label: label('ourAmount'),
      align: 'right',
      sortable: true,
      render: (_raw, view) =>
        view.our_amount == null ? (
          '—'
        ) : (
          <bdi>{fmtCurrency(view.our_amount, view.match?.currency ?? view.line.currency)}</bdi>
        ),
    },
    {
      key: 'state',
      phone: 'status',
      label: label('match'),
      sortable: true,
      render: (_raw, view) => <MatchChip view={view} />,
    },
  ];

  const rowActions: Array<DataTableAction<BankLineView>> = [
    { label: t('financeUi.bank.openLine'), icon: 'eye', kind: 'primary', onClick: onOpen },
    {
      label: t('financeUi.bank.unmatch'),
      icon: 'close',
      kind: 'danger',
      capability: CAP.FINANCE_WRITE,
      hidden: (view) => !view.match,
      disabled: Boolean(unmatchDisabledReason),
      disabledReason: unmatchDisabledReason,
      onClick: onUnmatch,
    },
  ];

  return (
    <FinanceTabs
      label={t('financeUi.bank.tabs.label')}
      tabs={[
        { key: 'open', label: t('financeUi.bank.tabs.open'), count: open.length },
        { key: 'matched', label: t('financeUi.bank.tabs.matched'), count: matched.length },
        { key: 'all', label: t('financeUi.bank.tabs.all'), count: views.length },
      ]}
      active={tab}
      onChange={setTab}
    >
      <DataTable<BankLineView>
        columns={columns}
        rows={rows}
        viewKey="bank_recon_lines"
        emptyText={t(
          tab === 'open' && views.length > 0 ? 'financeUi.bank.emptyOpen' : 'financeUi.bank.empty',
        )}
        onRowClick={onOpen}
        rowActions={rowActions}
      />
    </FinanceTabs>
  );
}

function AmountCard({ title, amount, note }: { title: string; amount: string | null; note: ReactNode }) {
  return (
    <div className="card" style={{ flex: '1 1 160px' }}>
      <div className="eyebrow">{title}</div>
      <div style={{ fontSize: '18px', fontWeight: 600, marginTop: '4px' }}>
        <bdi>{amount ?? '—'}</bdi>
      </div>
      <div style={{ color: 'var(--ink-3)', marginTop: '4px', overflowWrap: 'anywhere' }}>{note}</div>
    </div>
  );
}

export function BankLineDetails({
  view,
  account,
  policy,
  matchDisabledReason,
  onMatch,
}: {
  view: BankLineView;
  account: BankAccountRow;
  policy: BankReconMatchPolicy;
  matchDisabledReason?: string;
  onMatch: (target: BankReconMatchTarget) => void;
}) {
  const { t, fmtCurrency, fmtDateTime, fmtNumber } = useI18n();
  const line = view.line;
  const word = (key: string) => t(`financeUi.bank.line.${key}`);
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <MatchChip view={view} />
        <bdi>{fmtDateTime(line.occurred_at)}</bdi>
      </div>
      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '12px' }}>
        <AmountCard
          title={word('bank')}
          amount={fmtCurrency(view.bank_amount, line.currency)}
          note={<bdi>{account.name}</bdi>}
        />
        <AmountCard
          title={word('ours')}
          amount={
            view.our_amount == null
              ? null
              : fmtCurrency(view.our_amount, view.match?.currency ?? line.currency)
          }
          note={view.record ?? word('notChosen')}
        />
      </div>
      <div className="card" style={{ marginTop: '12px' }}>
        <DetailRow k={word('reference')} v={<bdi style={{ overflowWrap: 'anywhere' }}>{line.id}</bdi>} mono />
      </div>

      {view.state === 'open' ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '14px' }}>
            {word('possible')}
          </h3>
          {view.possible.length === 0 ? (
            <p className="state__hint">{word('possibleNone')}</p>
          ) : (
            <table className="dt__table" aria-label={word('possible')}>
              <thead>
                <tr>
                  <th>{word('record')}</th>
                  <th className="cell-num">{word('amount')}</th>
                  <th>
                    <span className="sr-only">{word('match')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.possible.map((target) => (
                  <tr key={target.key} style={{ cursor: 'default' }}>
                    <td>{target.label}</td>
                    <td className="cell-num">
                      <bdi>
                        {fmtCurrency(
                          signedAmount(line, target.expectedAmount),
                          target.currency ?? line.currency,
                        )}
                      </bdi>
                    </td>
                    <td style={{ textAlign: 'end' }}>
                      <Button
                        label={word('match')}
                        ariaLabel={fill(word('matchRecord'), { record: target.label })}
                        size="sm"
                        capability={CAP.FINANCE_WRITE}
                        disabled={Boolean(matchDisabledReason)}
                        title={matchDisabledReason}
                        onClick={() => onMatch(target)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}

      <h3 className="eyebrow" style={{ marginTop: '14px' }}>
        {word('rules')}
      </h3>
      <div className="card">
        <DetailRow
          k={word('days')}
          v={<bdi>{`${fmtNumber(policy.window_days_before)} / ${fmtNumber(policy.window_days_after)}`}</bdi>}
        />
        <DetailRow
          k={word('difference')}
          v={<bdi>{fmtCurrency(policy.amount_tolerance, line.currency)}</bdi>}
        />
        <DetailRow k={word('unique')} v={word(policy.require_unique ? 'yes' : 'no')} />
      </div>
    </div>
  );
}
