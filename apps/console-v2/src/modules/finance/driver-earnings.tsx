// driver-earnings.tsx: what the organization pays drivers for finished work, and what those rules paid.
// Off until finance turns it on. No amount is ever suggested.
import { useCallback, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KvGrid } from '@/components/KvGrid';
import { Modal } from '@/components/Modal';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  EARNING_KINDS,
  type DriverEarnings as Earnings,
  type EarningKind,
  type EarningPolicy,
  type EarningRow,
  type EarningRule,
  type EarningState,
} from '@/lib/data-source/driver-earnings';
import {
  useDriverEarnings,
  useRetryDriverEarnings,
  useSaveDriverEarningsPolicy,
  useWalletBreakdown,
} from '@/lib/driver-earnings-queries';
import { fill, useI18n } from '@/lib/i18n';
import { resolveIntlLocale } from '@/lib/i18n-catalog';
import { useCapability } from '@/lib/identity';
import { refusalKey } from '@/lib/refusal';
import { isReadDenied } from '@/lib/requests-jobs-queries';

const TEXT = 'driverEarnings';
const TONE: Record<EarningState, ChipKind> = {
  waiting: 'warn',
  credited: 'good',
  reversed: 'neutral',
  not_paid: 'neutral',
  failed: 'danger',
};
const REFUSALS = [
  'driver_earnings_invalid_amount',
  'driver_earnings_invalid_start_date',
  'driver_earnings_currency_mismatch',
  'driver_earnings_rule_required',
  'driver_earnings_invalid_rules',
];
const WALLET_PARTS = [
  'earning_completed_stop',
  'earning_delivered_shipment',
  'earning_finished_run',
  'earning_taken_back',
  'adjustment',
  'payout',
];
const errorKey = (error: unknown) => refusalKey(error, `${TEXT}.errors`, REFUSALS, 'failed');
const isAmount = (value: string) => /^\d{1,5}(\.\d{1,3})?$/.test(value) && Number(value) > 0;

function useMoney() {
  const { fmtNumber } = useI18n();
  // Up to three decimals: some currencies have them, and a rule must show exactly what it pays.
  return (amount: string, currency: string | null) =>
    fmtNumber(Number(amount), {
      ...(currency && { style: 'currency', currency }),
      minimumFractionDigits: Number(amount) % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 3,
    });
}

/** A calendar day, the same in every time zone. */
function useDay() {
  const { locale } = useI18n();
  return useCallback(
    (day: string) =>
      new Intl.DateTimeFormat(resolveIntlLocale(locale), { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(`${day}T00:00:00Z`),
      ),
    [locale],
  );
}

function RuleList({ rules }: { rules: EarningRule[] }) {
  const { t } = useI18n();
  const money = useMoney();
  const day = useDay();
  return (
    <KvGrid
      rows={rules.map((rule) => ({
        key: rule.kind,
        label: t(`${TEXT}.kind.${rule.kind}`),
        value: [
          money(rule.amount, rule.currency),
          rule.starts_on && fill(t(`${TEXT}.from`), { date: day(rule.starts_on) }),
        ]
          .filter(Boolean)
          .join(' · '),
        editable: false,
      }))}
    />
  );
}

interface Row extends EarningRow {
  driver: string;
  work: string;
  reference: string;
  state_label: string;
  note: string;
}

export function DriverEarnings({ switcher }: { switcher?: ReactNode }) {
  const { t, fmtNumber } = useI18n();
  const money = useMoney();
  const day = useDay();
  const canRead = useCapability(CAP.FINANCE_READ);
  const query = useDriverEarnings(canRead);
  const [editing, setEditing] = useState(false);
  const data = query.data;

  const rows = useMemo<Row[]>(
    () =>
      (data?.items ?? []).map((item) => ({
        ...item,
        driver:
          [item.driver_name, item.driver_code].filter(Boolean).join(' · ') || t(`${TEXT}.unknownDriver`),
        work: t(`${TEXT}.kind.${item.kind}`),
        reference:
          item.tracking_number ?? (item.run_date ? fill(t(`${TEXT}.run`), { date: day(item.run_date) }) : ''),
        state_label: t(`${TEXT}.state.${item.state}`),
        note: !item.finished
          ? t(`${TEXT}.reasonText.take_back`)
          : item.reason
            ? t(`${TEXT}.reasonText.${item.reason}`)
            : '',
      })),
    [data, t, day],
  );

  const columns: Array<DataTableColumn<Row>> = [
    {
      key: 'driver',
      label: t(`${TEXT}.column.driver`),
      sortable: true,
      filterable: true,
      phone: 'name',
      render: (raw) => <bdi>{String(raw)}</bdi>,
    },
    {
      key: 'state_label',
      label: t(`${TEXT}.column.status`),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (raw, row) => <Chip label={String(raw)} kind={TONE[row.state]} size="xs" />,
    },
    { key: 'work', label: t(`${TEXT}.column.work`), sortable: true, filterable: true, phone: 'detail' },
    {
      key: 'amount',
      label: t(`${TEXT}.column.amount`),
      align: 'right',
      sortable: true,
      phone: 'detail',
      render: (raw, row) => (raw == null ? '—' : <bdi>{money(String(raw), row.currency)}</bdi>),
    },
    {
      key: 'reference',
      label: t(`${TEXT}.column.reference`),
      filterable: true,
      phone: 'more',
      render: (raw) => <bdi>{String(raw || '—')}</bdi>,
    },
    {
      key: 'occurred_at',
      label: t(`${TEXT}.column.finished`),
      format: 'datetime',
      sortable: true,
      phone: 'more',
    },
    { key: 'note', label: t(`${TEXT}.column.note`), filterable: true, phone: 'more' },
  ];

  const denied = <StateView kind="denied" capability={CAP.FINANCE_READ} hint={t(`${TEXT}.denied`)} />;
  let content;
  if (!canRead) content = denied;
  else if (query.isLoading) content = <StateView kind="loading" />;
  else if (query.error || !data) {
    content = isReadDenied(query.error) ? (
      denied
    ) : (
      <StateView kind="error" title={t(`${TEXT}.loadError`)} onRetry={() => void query.refetch()} />
    );
  } else {
    content = (
      <>
        {data.failed > 0 ? <FailedNote failed={data.failed} /> : null}
        <RulesCard data={data} />
        {rows.length ? (
          <>
            {data.total > rows.length ? (
              <p className="state__hint">
                {fill(t(`${TEXT}.newest`), {
                  shown: fmtNumber(rows.length),
                  total: fmtNumber(data.total),
                })}
              </p>
            ) : null}
            <DataTable<Row> columns={columns} rows={rows} viewKey="driver_earnings" allowSelection={false} />
          </>
        ) : (
          <StateView kind="empty" title={t(`${TEXT}.empty`)} hint={t(`${TEXT}.emptyHint`)} />
        )}
      </>
    );
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow={t(`${TEXT}.eyebrow`)}
        titlePlain={t(`${TEXT}.title`)}
        actions={[
          <span key="views">{switcher}</span>,
          ...(data
            ? [
                <Button
                  key="rules"
                  label={t(data.policy ? `${TEXT}.change` : `${TEXT}.setUp`)}
                  kind="primary"
                  capability={CAP.FINANCE_WRITE}
                  onClick={() => setEditing(true)}
                />,
              ]
            : []),
        ]}
      />
      {content}
      {editing && data ? <RulesForm data={data} onClose={() => setEditing(false)} /> : null}
    </div>
  );
}

function RulesCard({ data }: { data: Earnings }) {
  const { t, fmtDateTime } = useI18n();
  const policy = data.policy;
  const on = policy?.enabled === true;
  const stale = on && policy.rules.some((rule) => rule.currency !== data.currency);
  return (
    <section className="card" aria-label={t(`${TEXT}.rules`)} style={{ marginBlockEnd: 14 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <h2 style={{ margin: 0, fontSize: 14 }}>{t(`${TEXT}.rules`)}</h2>
        <Chip label={t(on ? `${TEXT}.on` : `${TEXT}.off`)} kind={on ? 'good' : 'neutral'} size="xs" />
      </div>
      <p className="state__hint">{t(on ? `${TEXT}.onHint` : `${TEXT}.offHint`)}</p>
      {stale ? (
        <p role="alert" className="stale-banner">
          {fill(t(`${TEXT}.currencyChanged`), { currency: data.currency ?? '—' })}
        </p>
      ) : null}
      {on ? <RuleList rules={policy.rules} /> : null}
      {policy?.changed_at ? (
        <p className="field__hint">
          {fill(t(policy.changed_by_name ? `${TEXT}.changedBy` : `${TEXT}.changed`), {
            when: fmtDateTime(policy.changed_at),
            name: policy.changed_by_name ?? '',
          })}
        </p>
      ) : null}
    </section>
  );
}

function FailedNote({ failed }: { failed: number }) {
  const { t, fmtNumber } = useI18n();
  const canWrite = useCapability(CAP.FINANCE_WRITE);
  const retry = useRetryDriverEarnings();

  async function run() {
    try {
      const { still_failed: left } = await retry.mutateAsync();
      pushToast(
        left ? fill(t(`${TEXT}.stillFailed`), { count: fmtNumber(left) }) : t(`${TEXT}.retried`),
        left ? 'warn' : 'good',
      );
    } catch (failure) {
      pushToast(t(errorKey(failure)), 'danger');
    }
  }

  return (
    <div role="alert" className="stale-banner stale-banner--danger" style={{ marginBlockEnd: 14 }}>
      <span style={{ flex: 1 }}>{fill(t(`${TEXT}.failed`), { count: fmtNumber(failed) })}</span>
      {canWrite ? (
        <Button
          label={t(`${TEXT}.retry`)}
          kind="ghost"
          disabled={retry.isPending}
          onClick={() => void run()}
        />
      ) : null}
    </div>
  );
}

type Draft = Record<EarningKind, { amount: string; startsOn: string }>;

function RulesForm({ data, onClose }: { data: Earnings; onClose: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const save = useSaveDriverEarningsPolicy();
  const currency = data.currency;
  const wasOn = data.policy?.enabled === true;
  const [enabled, setEnabled] = useState(wasOn);
  const [draft, setDraft] = useState<Draft>(() => {
    // An amount in another currency means something else now, so it must be entered again.
    const kept = (kind: EarningKind) =>
      data.policy?.rules.find((rule) => rule.kind === kind && rule.currency === currency);
    return Object.fromEntries(
      EARNING_KINDS.map((kind) => [
        kind,
        { amount: kept(kind)?.amount ?? '', startsOn: kept(kind)?.starts_on ?? '' },
      ]),
    ) as Draft;
  });
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rules: EarningRule[] = EARNING_KINDS.filter((kind) => draft[kind].amount).map((kind) => ({
    kind,
    amount: draft[kind].amount,
    currency: currency ?? '',
    ...(draft[kind].startsOn && { starts_on: draft[kind].startsOn }),
  }));
  const problem = !currency
    ? t(`${TEXT}.form.noCurrency`)
    : rules.some((rule) => !isAmount(rule.amount))
      ? t(`${TEXT}.errors.driver_earnings_invalid_amount`)
      : enabled && !rules.length
        ? t(`${TEXT}.form.needRule`)
        : null;
  const turnsOn = enabled && !wasOn;

  function edit(kind: EarningKind, patch: Partial<Draft[EarningKind]>) {
    setDraft((now) => ({ ...now, [kind]: { ...now[kind], ...patch } }));
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (problem || save.isPending) return;
    if (turnsOn && !confirming) {
      setError(null);
      setConfirming(true);
      return;
    }
    setError(null);
    const policy: EarningPolicy = { enabled, rules };
    try {
      await save.mutateAsync({ organizationId: data.organization_id, policy });
      pushToast(
        t(turnsOn ? `${TEXT}.turnedOn` : wasOn && !enabled ? `${TEXT}.turnedOff` : `${TEXT}.saved`),
        'good',
      );
      onClose();
    } catch (failure) {
      setConfirming(false);
      setError(t(errorKey(failure)));
    }
  }

  if (confirming) {
    return (
      <Modal
        open
        title={t(`${TEXT}.confirm.title`)}
        onClose={onClose}
        footer={
          <>
            <Button label={t(`${TEXT}.form.back`)} kind="ghost" onClick={() => setConfirming(false)} />
            <Button
              label={t(`${TEXT}.confirm.action`)}
              kind="primary"
              disabled={save.isPending}
              onClick={() => void submit()}
            />
          </>
        }
      >
        <p>{t(`${TEXT}.confirm.body`)}</p>
        <RuleList rules={rules} />
        <p className="state__hint">{`${t(`${TEXT}.confirm.past`)} ${t(`${TEXT}.form.undone`)}`}</p>
      </Modal>
    );
  }

  return (
    <Modal
      open
      title={t(data.policy ? `${TEXT}.change` : `${TEXT}.setUp`)}
      onClose={onClose}
      footer={
        <>
          <Button label={t(`${TEXT}.form.cancel`)} kind="ghost" onClick={onClose} />
          <button
            type="submit"
            form={`${id}-form`}
            className="btn btn--primary"
            disabled={Boolean(problem) || save.isPending}
          >
            {t(turnsOn ? `${TEXT}.form.next` : `${TEXT}.form.save`)}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} noValidate onSubmit={(event) => void submit(event)}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBlockEnd: 10 }}>
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          {t(`${TEXT}.form.enabled`)}
        </label>
        <p className="state__hint">{t(`${TEXT}.form.intro`)}</p>
        {EARNING_KINDS.map((kind) => (
          <fieldset key={kind} style={{ border: 0, margin: 0, marginBlockEnd: 12, padding: 0 }}>
            <legend className="field__label">{t(`${TEXT}.kind.${kind}`)}</legend>
            <p id={`${id}-${kind}-hint`} className="field__hint" style={{ margin: 0 }}>
              {t(`${TEXT}.kindHint.${kind}`)}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              <div className="field" style={{ flex: '1 1 140px' }}>
                <label htmlFor={`${id}-${kind}-amount`} className="field__label">
                  {fill(t(`${TEXT}.form.amount`), { currency: currency ?? '—' })}
                </label>
                <input
                  id={`${id}-${kind}-amount`}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  disabled={!currency}
                  aria-describedby={`${id}-${kind}-hint`}
                  value={draft[kind].amount}
                  onChange={(event) => edit(kind, { amount: event.target.value.trim() })}
                />
              </div>
              <div className="field" style={{ flex: '1 1 140px' }}>
                <label htmlFor={`${id}-${kind}-start`} className="field__label">
                  {t(`${TEXT}.form.startsOn`)}
                </label>
                <input
                  id={`${id}-${kind}-start`}
                  type="date"
                  disabled={!currency}
                  value={draft[kind].startsOn}
                  onChange={(event) => edit(kind, { startsOn: event.target.value })}
                />
              </div>
            </div>
          </fieldset>
        ))}
        <p className="state__hint">{t(`${TEXT}.form.undone`)}</p>
        {problem && (enabled || rules.length || !currency) ? (
          <p className="field__hint" role="status">
            {problem}
          </p>
        ) : null}
        {error ? (
          <p role="alert" style={{ color: 'var(--danger-ink)' }}>
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

/** What a driver's balance is made of: earned by kind of work, taken back, added by hand and paid out. */
export function WalletBreakdown({
  driverUserId,
  currency,
}: {
  driverUserId: string;
  currency: string | null;
}) {
  const { t, fmtNumber } = useI18n();
  const money = useMoney();
  const query = useWalletBreakdown(driverUserId, currency);
  if (!currency || (query.data && !query.data.length)) return null;
  return (
    <section aria-label={t(`${TEXT}.wallet.title`)} style={{ marginBlockStart: 14 }}>
      <h3 style={{ margin: 0, marginBlockEnd: 6, fontSize: 13 }}>{t(`${TEXT}.wallet.title`)}</h3>
      {query.isLoading ? <p className="state__hint">{t(`${TEXT}.wallet.loading`)}</p> : null}
      {query.error ? <p className="state__hint">{t(`${TEXT}.wallet.error`)}</p> : null}
      {query.data ? (
        <KvGrid
          rows={query.data.map((part) => ({
            key: part.key,
            label: `${t(`${TEXT}.wallet.part.${WALLET_PARTS.includes(part.key) ? part.key : 'other'}`)} (${fmtNumber(part.count)})`,
            value: money(part.amount, currency),
            editable: false,
          }))}
        />
      ) : null}
    </section>
  );
}
