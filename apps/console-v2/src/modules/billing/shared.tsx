// Pieces both billing pages use: names in the active language, prices, limits and the invoice.
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import type { DataTableColumn } from '@/components/DataTable';
import { pushToast } from '@/components/toastStore';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { scopeT } from '@/lib/i18n-catalog';
import type { PlanUsage, SaasInvoice } from '@/lib/data-source/saas-billing';

export const SAAS_BILLING_KEY = ['saas_billing'] as const;

const TONES: Record<string, ChipKind> = {
  active: 'good',
  paid: 'good',
  confirmed: 'good',
  trialing: 'info',
  open: 'info',
  reported: 'info',
  past_due: 'warn',
  draft: 'warn',
  overdue: 'danger',
  suspended: 'danger',
  rejected: 'danger',
};

export function useBillingText() {
  const i18n = useI18n();
  const t = scopeT(i18n.t, 'saasBilling');
  return {
    ...i18n,
    t,
    errorMessage: (error: unknown) => t(billingErrorKey(error)),
    /** Picks the name_en or name_ar kind of field. */
    named: (row: object, field = 'name') =>
      String((row as Record<string, unknown>)[`${field}_${i18n.locale}`] ?? ''),
    price: (amount: number | null, currency: string, interval: string) =>
      amount === null
        ? t('askUs')
        : amount === 0
          ? t('free')
          : fill(t(interval === 'year' ? 'perYear' : 'perMonth'), {
              price: i18n.fmtCurrency(amount, currency),
            }),
    day: (iso: string) => i18n.fmtDateTime(iso, { dateStyle: 'medium' }),
  };
}

function billingErrorKey(error: unknown) {
  switch (error instanceof Error ? error.message : '') {
    case 'saas_plan_change_late_invoice':
      return 'change.errors.late_invoice';
    case 'saas_fx_currency_mismatch':
      return 'change.errors.currency_mismatch';
    case 'saas_plan_already_current':
      return 'change.errors.already_current';
    case 'saas_plan_unavailable':
      return 'change.errors.plan_unavailable';
    default:
      return 'actionFailed';
  }
}

/** A change to billing: says it worked, reloads both pages, and shows why it did not. */
export function useBillingAction<A>(run: (args: A) => Promise<unknown>, onDone?: () => void) {
  const { t, errorMessage } = useBillingText();
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      pushToast(t('saved'), 'good');
      onDone?.();
      await client.invalidateQueries({ queryKey: SAAS_BILLING_KEY });
    },
    onError: (error) => pushToast(errorMessage(error), 'danger'),
  });
}

export function StatusChip({ status }: { status: string }) {
  const { t } = useBillingText();
  return <Chip label={t(`status.${status}`, status)} kind={TONES[status] ?? 'neutral'} size="xs" />;
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children(id)}
      {hint ? <span className="field__hint">{hint}</span> : null}
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  hint,
  type = 'text',
  required,
  dir,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  type?: 'text' | 'email' | 'number';
  required?: boolean;
  dir?: 'ltr' | 'rtl';
}) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <input
          id={id}
          type={type}
          value={value}
          required={required}
          dir={dir}
          min={type === 'number' ? 0 : undefined}
          step={type === 'number' ? 'any' : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

export function CheckField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="saas-check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

/** One required line of text and a button, for reasons and references. */
export function OneLineForm({
  label,
  action,
  danger,
  busy,
  onSubmit,
}: {
  label: string;
  action: string;
  danger?: boolean;
  busy: boolean;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim()) onSubmit(text.trim());
  }
  return (
    <form onSubmit={submit}>
      <TextField label={label} value={text} onChange={setText} required />
      <Button
        type="submit"
        label={action}
        kind={danger ? 'danger' : 'primary'}
        disabled={busy || !text.trim()}
      />
    </form>
  );
}

export function UsageList({ usage }: { usage: PlanUsage[] }) {
  const { t, named, fmtNumber } = useBillingText();
  return (
    <ul className="saas-usage">
      {usage.map((item) => {
        const name = named(item);
        if (item.kind === 'feature') {
          return (
            <li key={item.key} className="saas-usage__row">
              <span>{name}</span>
              <Chip
                label={t(item.within_plan ? 'included' : 'notIncluded')}
                kind={item.within_plan ? 'good' : 'neutral'}
                size="xs"
              />
            </li>
          );
        }
        const used = item.used ?? 0;
        const share = item.limit === null ? 0 : item.limit === 0 ? 1 : Math.min(used / item.limit, 1);
        const tone =
          !item.within_plan || (item.limit !== null && used > item.limit)
            ? 'danger'
            : share >= 0.8
              ? 'warn'
              : 'good';
        const text =
          item.limit === null
            ? fill(t('usedUnlimited'), { used: fmtNumber(used) })
            : fill(t('usedOf'), { used: fmtNumber(used), limit: fmtNumber(item.limit) });
        return (
          <li key={item.key}>
            <div className="saas-usage__row">
              <span>
                {name}
                {item.agreed_limit ? <span className="muted"> · {t('agreedLimit')}</span> : null}
              </span>
              <span className="saas-usage__figures">
                {tone === 'good' ? null : (
                  <Chip label={t(tone === 'danger' ? 'overLimit' : 'nearLimit')} kind={tone} size="xs" />
                )}
                {text}
              </span>
            </div>
            {item.limit === null ? null : (
              <div
                className="saas-usage__track"
                role="meter"
                aria-label={name}
                aria-valuemin={0}
                aria-valuemax={item.limit}
                aria-valuenow={Math.min(used, item.limit)}
                aria-valuetext={text}
              >
                <span
                  className={`saas-usage__fill saas-usage__fill--${tone}`}
                  style={{ width: `${share * 100}%` }}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function invoiceColumns(
  text: ReturnType<typeof useBillingText>,
  withOrganization = false,
): Array<DataTableColumn<SaasInvoice>> {
  const { t, day, fmtCurrency } = text;
  const state = (row: SaasInvoice) =>
    row.payment?.status === 'reported' ? 'reported' : row.overdue ? 'overdue' : row.status;
  return [
    { key: 'invoice_number', label: t('invoice.number'), mono: true, phone: 'name' },
    ...(withOrganization ? [{ key: 'organization_name', label: t('admin.organization') }] : []),
    {
      key: 'status',
      label: t('state'),
      phone: 'status',
      render: (_raw, row) => <StatusChip status={state(row)} />,
      searchText: (row) => t(`status.${state(row)}`),
    },
    { key: 'issued_at', label: t('invoice.issued'), type: 'date', render: (_raw, row) => day(row.issued_at) },
    { key: 'due_at', label: t('invoice.due'), type: 'date', render: (_raw, row) => day(row.due_at) },
    {
      key: 'total',
      label: t('invoice.total'),
      type: 'number',
      align: 'right',
      render: (_raw, row) => fmtCurrency(row.total, row.currency),
    },
  ];
}

function Party({ title, party, t }: { title: string; party: Record<string, string>; t: Translate }) {
  return (
    <div>
      <div className="field__label">{title}</div>
      <strong>{party.legal_name || '—'}</strong>
      {party.address ? <div>{party.address}</div> : null}
      {party.vat_number ? (
        <div>
          {t('vatNumber')}: <bdi>{party.vat_number}</bdi>
        </div>
      ) : null}
      {party.purchase_reference ? (
        <div>
          {t('purchaseReference')}: <bdi>{party.purchase_reference}</bdi>
        </div>
      ) : null}
    </div>
  );
}

export function InvoiceDocument({ invoice }: { invoice: SaasInvoice }) {
  const { t, named, day, fmtCurrency, fmtNumber } = useBillingText();
  const money = (amount: number) => fmtCurrency(amount, invoice.currency);
  return (
    <article className="saas-invoice" aria-label={invoice.invoice_number}>
      <header className="saas-invoice__head">
        <h2>
          {t('invoice.title')} <bdi>{invoice.invoice_number}</bdi>
        </h2>
        <StatusChip status={invoice.overdue ? 'overdue' : invoice.status} />
      </header>
      <div className="saas-invoice__parties">
        <Party title={t('invoice.from')} party={invoice.seller} t={t} />
        <Party title={t('invoice.to')} party={invoice.buyer} t={t} />
      </div>
      <p className="muted">
        {fill(t('invoice.dates'), { issued: day(invoice.issued_at), due: day(invoice.due_at) })}
      </p>
      <table>
        <tbody>
          {invoice.lines.map((line) => (
            <tr key={line.kind}>
              <th scope="row">
                {fill(t(`invoice.line.${line.kind}`), { plan: named(line, 'plan_name') })}
                <div className="muted">
                  {fill(t('invoice.period'), {
                    from: day(invoice.period_start),
                    to: day(invoice.period_end),
                  })}
                </div>
              </th>
              <td>{money(line.amount)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row">
              {fill(t('invoice.tax'), {
                rate: fmtNumber(invoice.tax_rate, { style: 'percent', maximumFractionDigits: 2 }),
              })}
            </th>
            <td>{money(invoice.tax_amount)}</td>
          </tr>
          <tr className="saas-invoice__total">
            <th scope="row">{t('invoice.total')}</th>
            <td>{money(invoice.total)}</td>
          </tr>
        </tbody>
      </table>
      {invoice.payment ? (
        <p>
          {t('invoice.payment')}: <StatusChip status={invoice.payment.status} />{' '}
          <bdi>{invoice.payment.reference}</bdi>
          {invoice.payment.review_note ? (
            <span className="muted"> · {invoice.payment.review_note}</span>
          ) : null}
        </p>
      ) : null}
      {invoice.void_reason ? <p className="muted">{invoice.void_reason}</p> : null}
    </article>
  );
}
