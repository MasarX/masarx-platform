// driver-withdrawals.tsx: finance answers withdrawal requests from the driver app and records what drivers earn.
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { Modal } from '@/components/Modal';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import type {
  DriverWithdrawal,
  WithdrawalDecision,
  WithdrawalState,
} from '@/lib/data-source/driver-requests';
import {
  useAdjustDriverWallet,
  useDecideDriverWithdrawal,
  useDriverWithdrawals,
} from '@/lib/driver-requests-queries';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useCompleteResourceList, useResolveSettings } from '@/lib/queries';
import { refusalKey } from '@/lib/refusal';
import { isReadDenied } from '@/lib/requests-jobs-queries';
import { WalletBreakdown } from './driver-earnings';

const TEXT = 'driverRequests.withdrawals';
const TONE: Record<WithdrawalState, ChipKind> = {
  requested: 'warn',
  approved: 'info',
  paid: 'good',
  rejected: 'danger',
};
const REFUSALS = [
  'driver_withdrawal_reason_required',
  'driver_withdrawal_payment_reference_required',
  'driver_withdrawal_state_changed',
  'driver_withdrawal_own_request',
  'driver_withdrawal_not_found',
  'driver_wallet_insufficient_available_balance',
  'driver_wallet_adjustment_own_wallet',
  'driver_wallet_driver_not_found',
  'driver_wallet_invalid_amount',
  'driver_wallet_invalid_currency',
  'driver_wallet_reason_required',
  'driver_wallet_idempotency_conflict',
];
const errorKey = (error: unknown) => refusalKey(error, `${TEXT}.errors`, REFUSALS, 'failed');

interface Row extends DriverWithdrawal {
  driver: string;
  state_label: string;
}

export function DriverWithdrawals({ switcher }: { switcher?: ReactNode }) {
  const { t, fmtNumber, fmtCurrency } = useI18n();
  const canRead = useCapability(CAP.FINANCE_READ);
  const query = useDriverWithdrawals(canRead);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);

  const rows = useMemo<Row[]>(
    () =>
      (query.data?.items ?? []).map((item) => ({
        ...item,
        driver:
          [item.driver_name, item.driver_code].filter(Boolean).join(' · ') ||
          t('driverRequests.unknownDriver'),
        state_label: t(`${TEXT}.state.${item.state}`),
      })),
    [query.data, t],
  );
  const selected = rows.find((row) => row.id === openId) ?? null;
  const money = (raw: unknown, row: Row) =>
    raw == null ? '—' : <bdi>{fmtCurrency(Number(raw), row.currency ?? undefined)}</bdi>;

  const columns: Array<DataTableColumn<Row>> = [
    {
      key: 'driver',
      label: t('driverRequests.driver'),
      sortable: true,
      filterable: true,
      phone: 'name',
      render: (raw) => <bdi>{String(raw)}</bdi>,
    },
    {
      key: 'state_label',
      label: t('driverRequests.status'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (raw, row) => <Chip label={String(raw)} kind={TONE[row.state]} size="xs" />,
    },
    {
      key: 'amount',
      label: t(`${TEXT}.amount`),
      align: 'right',
      sortable: true,
      phone: 'detail',
      render: money,
    },
    {
      key: 'wallet_balance',
      label: t(`${TEXT}.balance`),
      align: 'right',
      sortable: true,
      phone: 'more',
      render: money,
    },
    { key: 'requested_at', label: t(`${TEXT}.asked`), format: 'datetime', sortable: true, phone: 'detail' },
    { key: 'decided_at', label: t(`${TEXT}.answered`), format: 'datetime', sortable: true, phone: 'more' },
    { key: 'payment_reference', label: t(`${TEXT}.paymentReference`), filterable: true, phone: 'more' },
  ];

  const denied = <StateView kind="denied" capability={CAP.FINANCE_READ} hint={t(`${TEXT}.denied`)} />;
  let content;
  if (!canRead) content = denied;
  else if (query.isLoading) content = <StateView kind="loading" />;
  else if (query.error) {
    content = isReadDenied(query.error) ? (
      denied
    ) : (
      <StateView kind="error" title={t(`${TEXT}.loadError`)} onRetry={() => void query.refetch()} />
    );
  } else if (!rows.length) {
    content = <StateView kind="empty" title={t(`${TEXT}.empty`)} hint={t(`${TEXT}.emptyHint`)} />;
  } else {
    content = (
      <>
        {query.data && query.data.total > rows.length ? (
          <p className="state__hint">
            {fill(t('driverRequests.newest'), {
              shown: fmtNumber(rows.length),
              total: fmtNumber(query.data.total),
            })}
          </p>
        ) : null}
        <DataTable<Row>
          columns={columns}
          rows={rows}
          viewKey="driver_withdrawals"
          onRowClick={(row) => setOpenId(row.id)}
          allowSelection={false}
        />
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
          <Button
            key="adjust"
            label={t(`${TEXT}.adjust`)}
            iconName="plus"
            kind="primary"
            capability={CAP.FINANCE_WRITE}
            onClick={() => setAdjusting(true)}
          />,
        ]}
      />
      {content}
      {selected ? (
        <WithdrawalDrawer key={selected.id} row={selected} onClose={() => setOpenId(null)} />
      ) : null}
      {adjusting ? <AdjustBalance onClose={() => setAdjusting(false)} /> : null}
    </div>
  );
}

function WithdrawalDrawer({ row, onClose }: { row: Row; onClose: () => void }) {
  const { t, fmtCurrency, fmtDateTime } = useI18n();
  const fieldId = useId();
  const canWrite = useCapability(CAP.FINANCE_WRITE);
  const decide = useDecideDriverWithdrawal();
  const [asking, setAsking] = useState<'refuse' | 'mark_paid' | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  // One key for each open form, so pressing twice or retrying cannot pay twice.
  const [attempt] = useState(() => crypto.randomUUID());
  const amount = fmtCurrency(row.amount, row.currency ?? undefined);
  const waiting = row.state === 'requested' || row.state === 'approved';
  const short = waiting && row.wallet_balance != null && row.wallet_balance < row.amount;

  async function send(decision: WithdrawalDecision) {
    setError(null);
    try {
      await decide.mutateAsync({
        id: row.id,
        decision,
        idempotencyKey: `${attempt}:${decision}`,
        reason: decision === 'refuse' ? text.trim() : undefined,
        paymentReference: decision === 'mark_paid' ? text.trim() : undefined,
      });
      pushToast(t(`${TEXT}.done.${decision}`), 'good');
      onClose();
    } catch (failure) {
      setError(t(errorKey(failure)));
    }
  }

  function ask(next: 'refuse' | 'mark_paid' | null) {
    setAsking(next);
    setText('');
    setError(null);
  }

  const answerable = waiting && canWrite && !row.is_own;
  const footer = !answerable ? undefined : asking ? (
    <>
      <Button label={t('driverRequests.cancel')} kind="ghost" onClick={() => ask(null)} />
      <Button
        label={t(asking === 'refuse' ? `${TEXT}.refuseAction` : `${TEXT}.markPaid`)}
        kind={asking === 'refuse' ? 'danger' : 'primary'}
        disabled={!text.trim() || decide.isPending}
        onClick={() => void send(asking)}
      />
    </>
  ) : (
    <>
      <Button
        label={t(`${TEXT}.refuse`)}
        kind="ghost"
        disabled={decide.isPending}
        onClick={() => ask('refuse')}
      />
      {row.state === 'requested' ? (
        <Button
          label={t(`${TEXT}.approve`)}
          kind="primary"
          disabled={decide.isPending || short}
          onClick={() => void send('approve')}
        />
      ) : (
        <Button
          label={t(`${TEXT}.markPaid`)}
          kind="primary"
          disabled={decide.isPending || short}
          onClick={() => ask('mark_paid')}
        />
      )}
    </>
  );

  return (
    <Drawer
      open
      title={
        <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <bdi>{amount}</bdi>
          <Chip label={row.state_label} kind={TONE[row.state]} size="xs" />
        </span>
      }
      onClose={onClose}
      footer={footer}
    >
      <KvGrid
        rows={[
          { key: 'driver', label: t('driverRequests.driver'), value: row.driver },
          { key: 'amount', label: t(`${TEXT}.amount`), value: amount },
          ...(row.wallet_balance == null
            ? []
            : [
                {
                  key: 'balance',
                  label: t(`${TEXT}.balance`),
                  value: fmtCurrency(row.wallet_balance, row.currency ?? undefined),
                },
              ]),
          { key: 'asked', label: t(`${TEXT}.asked`), value: fmtDateTime(row.requested_at) },
          ...(row.decided_at
            ? [{ key: 'answered', label: t(`${TEXT}.answered`), value: fmtDateTime(row.decided_at) }]
            : []),
          ...(row.reason ? [{ key: 'reason', label: t('driverRequests.reason'), value: row.reason }] : []),
          ...(row.payment_reference
            ? [{ key: 'reference', label: t(`${TEXT}.paymentReference`), value: row.payment_reference }]
            : []),
        ].map((item) => ({ ...item, editable: false }))}
      />
      <WalletBreakdown driverUserId={row.driver_user_id} currency={row.currency} />
      {waiting && row.is_own ? <p className="state__hint">{t(`${TEXT}.own`)}</p> : null}
      {short ? <p className="state__hint">{t(`${TEXT}.short`)}</p> : null}
      {asking && answerable ? (
        <div className="field" style={{ marginBlockStart: 14 }}>
          <label htmlFor={fieldId} className="field__label">
            {t(asking === 'refuse' ? 'driverRequests.reasonForDriver' : `${TEXT}.paymentReference`)}
          </label>
          {asking === 'refuse' ? (
            <textarea
              id={fieldId}
              rows={3}
              maxLength={500}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          ) : (
            <>
              <input
                id={fieldId}
                dir="auto"
                maxLength={120}
                value={text}
                aria-describedby={`${fieldId}-hint`}
                onChange={(event) => setText(event.target.value)}
              />
              <span id={`${fieldId}-hint`} className="field__hint">
                {`${t(`${TEXT}.paymentReferenceHint`)} ${t(`${TEXT}.markPaidHint`)}`}
              </span>
            </>
          )}
        </div>
      ) : null}
      {error ? (
        <p role="alert" style={{ color: 'var(--danger-ink)' }}>
          {error}
        </p>
      ) : null}
    </Drawer>
  );
}

interface DriverOption extends Record<string, unknown> {
  id: string;
  user_id?: string | null;
  user_full_name?: string | null;
  name?: string | null;
  driver_code?: string | null;
}

function AdjustBalance({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const { scope, currentTenantId, user } = useIdentity();
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const driversQuery = useCompleteResourceList<DriverOption>('drivers');
  const currencyQuery = useResolveSettings(
    'tenant_currency',
    tenantId ? { tenant: { id: tenantId, rank: 2 }, organization_id: tenantId } : undefined,
  );
  const currency = (currencyQuery.data?.value as { iso_code?: string } | undefined)?.iso_code ?? '';
  const adjust = useAdjustDriverWallet();
  // The key stays when details change, so the server refuses a second change after a lost reply.
  const [attempt] = useState(() => crypto.randomUUID());
  const [driver, setDriver] = useState('');
  const [direction, setDirection] = useState<'in' | 'out'>('in');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const drivers = (driversQuery.data?.rows ?? [])
    .map((row) => ({
      id: row.user_id ?? row.id,
      name: [row.user_full_name ?? row.name, row.driver_code].filter(Boolean).join(' · '),
    }))
    .filter((row) => row.name && row.id !== user.id);
  const ready = driver && Number(amount) > 0 && reason.trim() && currency && !adjust.isPending;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setError(null);
    try {
      await adjust.mutateAsync({
        driverUserId: driver,
        direction,
        amount: Number(amount),
        currency,
        reason: reason.trim(),
        idempotencyKey: attempt,
      });
      pushToast(t(`${TEXT}.saved`), 'good');
      onClose();
    } catch (failure) {
      setError(t(errorKey(failure)));
    }
  }

  return (
    <Modal
      open
      title={t(`${TEXT}.adjustTitle`)}
      onClose={onClose}
      footer={
        <>
          <Button label={t('driverRequests.cancel')} kind="ghost" onClick={onClose} />
          <button type="submit" form={`${id}-form`} className="btn btn--primary" disabled={!ready}>
            {t(`${TEXT}.save`)}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={(event) => void save(event)}>
        <p className="state__hint">{t(`${TEXT}.adjustHint`)}</p>
        <div className="field">
          <label htmlFor={`${id}-driver`} className="field__label">
            {t('driverRequests.driver')}
          </label>
          <select id={`${id}-driver`} value={driver} onChange={(event) => setDriver(event.target.value)}>
            <option value="">{t(`${TEXT}.pickDriver`)}</option>
            {drivers.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
          {!driversQuery.isLoading && !drivers.length ? (
            <span className="field__hint">{t(`${TEXT}.noDrivers`)}</span>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-direction`} className="field__label">
            {t(`${TEXT}.direction`)}
          </label>
          <select
            id={`${id}-direction`}
            value={direction}
            onChange={(event) => setDirection(event.target.value as 'in' | 'out')}
          >
            <option value="in">{t(`${TEXT}.add`)}</option>
            <option value="out">{t(`${TEXT}.deduct`)}</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-amount`} className="field__label">
            {currency ? `${t(`${TEXT}.amount`)} (${currency})` : t(`${TEXT}.amount`)}
          </label>
          <input
            id={`${id}-amount`}
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
          {!currency && !currencyQuery.isLoading ? (
            <span className="field__hint">{t(`${TEXT}.errors.driver_wallet_invalid_currency`)}</span>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-reason`} className="field__label">
            {t('driverRequests.reason')}
          </label>
          <textarea
            id={`${id}-reason`}
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        {error ? (
          <p role="alert" style={{ color: 'var(--danger-ink)' }}>
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
