// Plans and subscriptions: MasarX staff price plans, give organizations a plan and confirm payments.
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KPICard } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useResolveSettings } from '@/lib/queries';
import * as billing from '@/lib/data-source/saas-billing';
import type {
  AdminPlan,
  AdminSubscription,
  BillingAdminOverview,
  BillingInterval,
  BillingPolicy,
  Entitlements,
  PlanSummary,
  SaasInvoice,
} from '@/lib/data-source/saas-billing';
import { ModuleTabPanel, ModuleTabs } from '../platform/module-tabs';
import {
  CheckField,
  Field,
  InvoiceDocument,
  OneLineForm,
  SAAS_BILLING_KEY,
  StatusChip,
  TextField,
  UsageList,
  invoiceColumns,
  useBillingAction,
  useBillingText,
} from './shared';

type Tab = 'subscriptions' | 'plans' | 'invoices' | 'settings';

const numberOrNull = (value: string) => (value.trim() === '' ? null : Number(value));
const textOf = (value: number | boolean | null | undefined) =>
  typeof value === 'number' ? String(value) : '';

function PlanEditor({
  plan,
  data,
  onDone,
}: {
  plan: AdminPlan | null;
  data: BillingAdminOverview;
  onDone: () => void;
}) {
  const { t, named } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_PLANS_WRITE);
  const version = plan?.draft ?? plan?.published ?? null;
  const tenantCurrencyResolution = useResolveSettings('tenant_currency', undefined);
  const tenantCurrencyValue = (tenantCurrencyResolution.data?.value as { iso_code?: unknown } | undefined)
    ?.iso_code;
  const tenantCurrency =
    typeof tenantCurrencyValue === 'string' ? tenantCurrencyValue.trim().toUpperCase() : '';
  const [form, setForm] = useState({
    plan_key: plan?.plan_key ?? '',
    name_en: plan?.name_en ?? '',
    name_ar: plan?.name_ar ?? '',
    description_en: plan?.description_en ?? '',
    description_ar: plan?.description_ar ?? '',
    currency: version?.currency?.trim().toUpperCase() || tenantCurrency,
    price_month: textOf(version?.price_month),
    price_year: textOf(version?.price_year),
    trial_days: String(version?.trial_days ?? 0),
    is_public: plan?.is_public ?? true,
    is_default: plan?.is_default ?? false,
  });
  const [limits, setLimits] = useState<Entitlements>(version?.entitlements ?? {});
  const effectiveCurrency = (form.currency.trim() || tenantCurrency).toUpperCase();
  const set = (key: keyof typeof form) => (value: string | boolean) =>
    setForm((old) => ({ ...old, [key]: value }));
  const save = useBillingAction(async (publish: boolean) => {
    const saved = await billing.saas_save_plan_v1({
      ...form,
      currency: effectiveCurrency,
      id: plan?.id ?? null,
      price_month: numberOrNull(form.price_month),
      price_year: numberOrNull(form.price_year),
      trial_days: Number(form.trial_days || 0),
      entitlements: limits,
    });
    if (publish) await billing.saas_set_plan_state_v1(String(saved.id ?? plan?.id), 'publish');
  }, onDone);
  const move = useBillingAction(
    (action: 'archive' | 'restore') => billing.saas_set_plan_state_v1(plan!.id, action),
    onDone,
  );
  // Editing only the texts of a published plan needs no new version.
  const samePrice =
    plan?.published != null &&
    plan.draft === null &&
    JSON.stringify([form.currency, form.price_month, form.price_year, form.trial_days, limits]) ===
      JSON.stringify([
        plan.published.currency,
        textOf(plan.published.price_month),
        textOf(plan.published.price_year),
        String(plan.published.trial_days),
        plan.published.entitlements,
      ]);
  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(false);
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="saas-fields" disabled={!canWrite}>
        {plan ? null : (
          <TextField
            label={t('admin.planKey')}
            hint={t('admin.planKeyHint')}
            dir="ltr"
            value={form.plan_key}
            onChange={set('plan_key')}
            required
          />
        )}
        <TextField
          label={t('admin.nameEn')}
          dir="ltr"
          value={form.name_en}
          onChange={set('name_en')}
          required
        />
        <TextField
          label={t('admin.nameAr')}
          dir="rtl"
          value={form.name_ar}
          onChange={set('name_ar')}
          required
        />
        <TextField
          label={t('admin.descriptionEn')}
          dir="ltr"
          value={form.description_en}
          onChange={set('description_en')}
        />
        <TextField
          label={t('admin.descriptionAr')}
          dir="rtl"
          value={form.description_ar}
          onChange={set('description_ar')}
        />
        <TextField
          label={t('admin.currency')}
          dir="ltr"
          value={form.currency || tenantCurrency}
          onChange={set('currency')}
          required
        />
        <TextField
          label={t('admin.priceMonth')}
          hint={t('admin.priceHint')}
          type="number"
          value={form.price_month}
          onChange={set('price_month')}
        />
        <TextField
          label={t('admin.priceYear')}
          type="number"
          value={form.price_year}
          onChange={set('price_year')}
        />
        <TextField
          label={t('admin.trialDays')}
          type="number"
          value={form.trial_days}
          onChange={set('trial_days')}
        />
      </fieldset>
      <h3>{t('admin.limits')}</h3>
      <p className="field__hint">{t('admin.limitsHint')}</p>
      <fieldset className="saas-fields" disabled={!canWrite}>
        {data.entitlements.map((item) =>
          item.kind === 'feature' ? (
            <CheckField
              key={item.key}
              label={named(item)}
              checked={limits[item.key] === true}
              onChange={(value) => setLimits((old) => ({ ...old, [item.key]: value }))}
            />
          ) : (
            <TextField
              key={item.key}
              label={named(item)}
              type="number"
              value={textOf(limits[item.key])}
              onChange={(value) => setLimits((old) => ({ ...old, [item.key]: numberOrNull(value) }))}
            />
          ),
        )}
        <CheckField label={t('admin.isPublic')} checked={form.is_public} onChange={set('is_public')} />
        <CheckField label={t('admin.isDefault')} checked={form.is_default} onChange={set('is_default')} />
      </fieldset>
      {plan?.published ? <p className="field__hint">{t('admin.versionHint')}</p> : null}
      {canWrite ? (
        <div className="saas-actions">
          <Button
            type="submit"
            label={t(samePrice ? 'admin.save' : 'admin.saveDraft')}
            kind={samePrice ? 'primary' : undefined}
            disabled={save.isPending || !effectiveCurrency}
          />
          {samePrice || plan?.status === 'archived' ? null : (
            <Button
              label={t('admin.publish')}
              kind="primary"
              disabled={
                save.isPending || !form.name_en.trim() || !form.name_ar.trim() || !form.plan_key.trim()
              }
              onClick={() => save.mutate(true)}
            />
          )}
          {plan ? (
            <Button
              kind="ghost"
              label={t(plan.status === 'archived' ? 'admin.restore' : 'admin.archive')}
              disabled={move.isPending}
              onClick={() => move.mutate(plan.status === 'archived' ? 'restore' : 'archive')}
            />
          ) : null}
        </div>
      ) : null}
    </form>
  );
}

const limitPeriods = [
  { period: 'day', label: 'admin.daily' },
  { period: 'month', label: 'monthly' },
  { period: 'year', label: 'yearly' },
] as const;

function hasLimitSnapshot(
  snapshot: billing.AgreedLimitsSnapshot | null | undefined,
): snapshot is billing.AgreedLimitsSnapshot {
  return (
    !!snapshot &&
    typeof snapshot.version_id === 'string' &&
    !!snapshot.version_id &&
    Array.isArray(snapshot.rows) &&
    snapshot.rows.every(
      (row) =>
        typeof row?.metric_key === 'string' &&
        limitPeriods.some(({ period }) => row.period === period) &&
        Number.isFinite(row.max) &&
        row.max >= 0,
    )
  );
}

function AgreedLimits({
  id,
  usage,
  snapshot,
  onDone,
}: {
  id: string;
  usage: PlanSummary['usage'];
  snapshot: billing.AgreedLimitsSnapshot;
  onDone: () => void;
}) {
  const { t, named } = useBillingText();
  // A background refresh must never attach a newer version to an old draft.
  const [draft, setDraft] = useState<{
    original: billing.AgreedLimitsSnapshot;
    values: Record<string, string>;
  } | null>(null);
  const original = draft?.original ?? snapshot;
  const [reason, setReason] = useState('');
  const [conflict, setConflict] = useState(false);
  const stale = conflict || original.version_id !== snapshot.version_id;
  const caps = new Map<string, number | null>();
  for (const row of original.rows) {
    const key = `${row.metric_key}:${row.period}`;
    caps.set(key, caps.has(key) ? null : row.max);
  }
  const groups = usage
    .filter((item) => item.kind !== 'feature')
    .map((item) => ({
      item,
      fields: limitPeriods.map(({ period, label }) => {
        const key = `${item.key}:${period}`;
        const cap = caps.get(key);
        return { key, period, label, cap, value: draft?.values[key] ?? textOf(cap) };
      }),
    }));
  const changes = groups.flatMap(({ item, fields }) =>
    fields.flatMap(({ period, cap, value }) => {
      const max = numberOrNull(value);
      if (cap === null || (cap ?? null) === max) return [];
      return [{ metric_key: item.key, period, max }];
    }),
  );
  const save = useBillingAction(async () => {
    try {
      return await billing.saas_save_agreed_limits_v1(
        id,
        { version_id: original.version_id, changes },
        reason.trim(),
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'saas_agreed_limits_stale') {
        setConflict(true);
        throw new Error(t('admin.limitsChanged'));
      }
      throw new Error(t('admin.limitsFailed'));
    }
  }, onDone);
  const blocked =
    stale ||
    save.isPending ||
    !reason.trim() ||
    !changes.length ||
    changes.some(({ max }) => max !== null && (!Number.isFinite(max) || max < 0));
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) save.mutate(undefined);
      }}
    >
      <h3>{t('admin.agreedLimits')}</h3>
      <p className="field__hint">{t('admin.agreedHint')}</p>
      {groups.map(({ item, fields }) => (
        <fieldset key={item.key} className="saas-fields" disabled={stale || save.isPending}>
          <legend className="field__label">{t(`admin.metricNames.${item.key}`, named(item))}</legend>
          {fields.map(({ key, label, cap, value }) => (
            <Field key={key} label={t(label)} hint={cap === null ? t('admin.conflictingLimits') : undefined}>
              {(inputId) => (
                <input
                  id={inputId}
                  type="number"
                  min="0"
                  step="any"
                  disabled={cap === null}
                  value={value}
                  onChange={(event) => {
                    const next = event.target.value;
                    setDraft((old) => ({ original, values: { ...old?.values, [key]: next } }));
                  }}
                />
              )}
            </Field>
          ))}
        </fieldset>
      ))}
      <TextField label={t('admin.reason')} value={reason} onChange={setReason} required />
      {stale ? <p role="alert">{t('admin.limitsChanged')}</p> : null}
      <Button type="submit" label={t('admin.saveLimits')} kind="primary" disabled={blocked} />
    </form>
  );
}

function SubscriptionPanel({
  row,
  data,
  onDone,
}: {
  row: AdminSubscription;
  data: BillingAdminOverview;
  onDone: () => void;
}) {
  const { t, named } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_PLANS_WRITE);
  const detail = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'organization', row.id],
    queryFn: () => billing.saas_admin_organization_v1(row.id),
  });
  const plans = data.plans.filter((plan) => plan.status === 'active' && plan.published);
  const [planId, setPlanId] = useState(
    row.plan_version_id && plans.some((p) => p.published!.plan_version_id === row.plan_version_id)
      ? row.plan_version_id
      : '',
  );
  const [interval, setInterval] = useState<BillingInterval>(row.billing_interval ?? 'month');
  const [customPrice, setCustomPrice] = useState(textOf(row.custom_price));
  const [trialDays, setTrialDays] = useState('0');
  const [issueInvoice, setIssueInvoice] = useState(true);
  const assign = useBillingAction(
    () =>
      billing.saas_assign_plan_v1({
        organization_id: row.id,
        plan_version_id: planId,
        interval,
        custom_price: numberOrNull(customPrice),
        trial_days: Number(trialDays || 0),
        issue_invoice: issueInvoice,
      }),
    onDone,
  );
  const end = useBillingAction((reason: string) => billing.saas_end_subscription_v1(row.id, reason), onDone);
  return (
    <div className="saas-stack">
      {detail.isPending ? (
        <StateView kind="loading" />
      ) : detail.isError ? (
        <StateView kind="error" onRetry={() => void detail.refetch()} />
      ) : (
        <UsageList usage={detail.data.usage} />
      )}
      {canWrite ? (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (planId) assign.mutate(undefined);
            }}
          >
            <h3>{t('admin.setPlan')}</h3>
            <div className="saas-fields">
              <Field label={t('plan')}>
                {(id) => (
                  <select id={id} value={planId} required onChange={(event) => setPlanId(event.target.value)}>
                    <option value="">{t('admin.choosePlan')}</option>
                    {plans.map((plan) => (
                      <option key={plan.id} value={plan.published!.plan_version_id}>
                        {named(plan)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label={t('billedEvery')}>
                {(id) => (
                  <select
                    id={id}
                    value={interval}
                    onChange={(event) => setInterval(event.target.value as BillingInterval)}
                  >
                    <option value="month">{t('monthly')}</option>
                    <option value="year">{t('yearly')}</option>
                  </select>
                )}
              </Field>
              <TextField
                label={t('admin.agreedPrice')}
                hint={t('admin.agreedPriceHint')}
                type="number"
                value={customPrice}
                onChange={setCustomPrice}
              />
              <TextField
                label={t('admin.trialDays')}
                type="number"
                value={trialDays}
                onChange={setTrialDays}
              />
              <CheckField label={t('admin.issueInvoice')} checked={issueInvoice} onChange={setIssueInvoice} />
            </div>
            <p className="field__hint">{t('admin.setPlanHint')}</p>
            <Button
              type="submit"
              label={t('admin.setPlan')}
              kind="primary"
              disabled={!planId || assign.isPending}
            />
          </form>
          {detail.data?.subscription ? (
            hasLimitSnapshot(detail.data.agreed_limits) ? (
              <AgreedLimits
                key={row.id}
                id={row.id}
                usage={detail.data.usage}
                snapshot={detail.data.agreed_limits}
                onDone={onDone}
              />
            ) : (
              <p role="alert">{t('admin.limitsUnavailable')}</p>
            )
          ) : null}
          {row.status !== 'none' && row.status !== 'canceled' ? (
            <section>
              <h3>{t('admin.end')}</h3>
              <OneLineForm
                label={t('admin.reason')}
                action={t('admin.endNow')}
                danger
                busy={end.isPending}
                onSubmit={(reason) => end.mutate(reason)}
              />
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function InvoiceReview({ invoice, onDone }: { invoice: SaasInvoice; onDone: () => void }) {
  const { t } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_PLANS_WRITE);
  const [mode, setMode] = useState<'reject' | 'void' | null>(null);
  const review = useBillingAction(
    (args: { action: 'confirm' | 'reject' | 'void'; note?: string }) =>
      billing.saas_review_invoice_v1(invoice.id, args.action, args.note),
    onDone,
  );
  const reported = invoice.payment?.status === 'reported';
  return (
    <div className="saas-stack">
      <InvoiceDocument invoice={invoice} />
      <div className="saas-actions">
        <Button label={t('invoice.print')} iconName="download" onClick={() => window.print()} />
        {canWrite && invoice.status === 'open' ? (
          <>
            {reported ? (
              <>
                <Button
                  label={t('admin.confirmPayment')}
                  kind="primary"
                  disabled={review.isPending}
                  onClick={() => review.mutate({ action: 'confirm' })}
                />
                <Button label={t('admin.rejectPayment')} onClick={() => setMode('reject')} />
              </>
            ) : null}
            <Button label={t('admin.voidInvoice')} kind="ghost" onClick={() => setMode('void')} />
          </>
        ) : null}
      </div>
      {mode ? (
        <OneLineForm
          key={mode}
          label={t('admin.reason')}
          action={t(mode === 'void' ? 'admin.voidInvoice' : 'admin.rejectPayment')}
          danger
          busy={review.isPending}
          onSubmit={(note) => review.mutate({ action: mode, note })}
        />
      ) : canWrite && invoice.status === 'open' && !reported ? (
        <OneLineForm
          label={t('invoice.transferReference')}
          action={t('admin.recordPayment')}
          busy={review.isPending}
          onSubmit={(note) => review.mutate({ action: 'confirm', note })}
        />
      ) : null}
    </div>
  );
}

function BillingSettings({ data }: { data: BillingAdminOverview }) {
  const { t } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_PLANS_WRITE);
  const [policy, setPolicy] = useState<BillingPolicy>(data.billing_policy);
  const [taxPercent, setTaxPercent] = useState(
    String(Number((data.billing_policy.tax_rate * 100).toFixed(4))),
  );
  const [enforced, setEnforced] = useState(data.enforced);
  const save = useBillingAction(() =>
    billing.saas_save_billing_settings_v1(
      { ...policy, tax_rate: Number((Number(taxPercent || 0) / 100).toFixed(6)) },
      enforced,
    ),
  );
  const seller = (key: keyof BillingPolicy['seller']) => ({
    value: policy.seller[key] ?? '',
    onChange: (value: string) => setPolicy((old) => ({ ...old, seller: { ...old.seller, [key]: value } })),
  });
  const bank = (key: keyof BillingPolicy['bank_transfer']) => ({
    value: policy.bank_transfer[key] ?? '',
    onChange: (value: string) =>
      setPolicy((old) => ({ ...old, bank_transfer: { ...old.bank_transfer, [key]: value } })),
  });
  return (
    <form
      className="saas-grid"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(undefined);
      }}
    >
      <fieldset className="card saas-section" disabled={!canWrite}>
        <h2>{t('settings.seller')}</h2>
        <TextField label={t('details.legalName')} {...seller('legal_name')} />
        <TextField label={t('vatNumber')} dir="ltr" {...seller('vat_number')} />
        <TextField label={t('details.address')} {...seller('address')} />
        <TextField label={t('details.email')} type="email" dir="ltr" {...seller('email')} />
      </fieldset>
      <fieldset className="card saas-section" disabled={!canWrite}>
        <h2>{t('settings.bank')}</h2>
        <TextField label={t('payment.bank')} {...bank('bank_name')} />
        <TextField label={t('payment.accountName')} {...bank('account_name')} />
        <TextField label={t('payment.iban')} dir="ltr" {...bank('iban')} />
      </fieldset>
      <fieldset className="card saas-section" disabled={!canWrite}>
        <h2>{t('settings.rules')}</h2>
        <TextField
          label={t('settings.tax')}
          type="number"
          value={taxPercent}
          onChange={setTaxPercent}
          required
        />
        <TextField
          label={t('settings.terms')}
          type="number"
          value={String(policy.payment_terms_days)}
          onChange={(value) =>
            setPolicy((old) => ({ ...old, payment_terms_days: Math.round(Number(value)) }))
          }
          required
        />
        <TextField
          label={t('settings.grace')}
          type="number"
          value={String(policy.grace_days)}
          onChange={(value) => setPolicy((old) => ({ ...old, grace_days: Math.round(Number(value)) }))}
          required
        />
        <CheckField label={t('settings.block')} checked={enforced} onChange={setEnforced} />
        <p className="field__hint">{t('settings.blockHint')}</p>
        {canWrite ? (
          <Button type="submit" label={t('settings.save')} kind="primary" disabled={save.isPending} />
        ) : null}
      </fieldset>
    </form>
  );
}

export function PlansModule() {
  const text = useBillingText();
  const { t, named, price, day, fmtCurrency, fmtNumber } = text;
  const { isPlatformUser } = useIdentity();
  const canRead = useCapability(CAP.SAAS_PLANS_READ) && isPlatformUser();
  const canWrite = useCapability(CAP.SAAS_PLANS_WRITE);
  const drawer = useDrawer();
  const [tab, setTab] = useState<Tab>('subscriptions');
  const query = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'admin'],
    queryFn: billing.saas_admin_overview_v1,
    enabled: canRead,
  });
  const data = query.data;
  const openPlan = (plan: AdminPlan | null) =>
    data &&
    drawer.open({
      title: plan ? named(plan) : t('admin.newPlan'),
      body: <PlanEditor plan={plan} data={data} onDone={drawer.close} />,
    });

  const header = (
    <PageHeader
      eyebrow={t('eyebrow')}
      titlePlain={t('admin.title')}
      actions={
        data && canWrite && tab === 'plans'
          ? [
              <Button
                key="new"
                label={t('admin.newPlan')}
                iconName="plus"
                kind="primary"
                onClick={() => openPlan(null)}
              />,
            ]
          : []
      }
    />
  );
  if (!canRead || !data) {
    return (
      <div className="page">
        {header}
        {!canRead ? (
          <StateView kind="denied" capability={CAP.SAAS_PLANS_READ} hint={t('admin.staffOnly')} />
        ) : query.isError ? (
          <StateView kind="error" onRetry={() => void query.refetch()} />
        ) : (
          <StateView kind="loading" />
        )}
      </div>
    );
  }

  const waiting = data.invoices.filter(
    (item) => item.status === 'open' && item.payment?.status === 'reported',
  ).length;
  const overdue = data.invoices.filter((item) => item.overdue);
  const tabs = [
    { key: 'subscriptions' as const, label: t('admin.tabs.subscriptions'), count: data.subscriptions.length },
    { key: 'plans' as const, label: t('admin.tabs.plans'), count: data.plans.length },
    { key: 'invoices' as const, label: t('admin.tabs.invoices'), count: data.invoices.length },
    { key: 'settings' as const, label: t('admin.tabs.settings') },
  ];
  const subscriptionColumns: Array<DataTableColumn<AdminSubscription>> = [
    { key: 'organization_name', label: t('admin.organization'), phone: 'name' },
    {
      key: 'status',
      label: t('state'),
      phone: 'status',
      render: (_raw, row) => <StatusChip status={row.status} />,
      searchText: (row) => t(`status.${row.status}`),
    },
    {
      key: 'plan_name_en',
      label: t('plan'),
      render: (_raw, row) => named(row, 'plan_name') || '—',
      searchText: (row) => named(row, 'plan_name'),
    },
    {
      key: 'price',
      label: t('price'),
      type: 'number',
      align: 'right',
      render: (_raw, row) =>
        row.currency && row.billing_interval ? price(row.price, row.currency, row.billing_interval) : '—',
    },
    {
      key: 'current_period_end',
      label: t('periodEnd'),
      type: 'date',
      render: (_raw, row) => (row.current_period_end ? day(row.current_period_end) : '—'),
    },
    {
      key: 'unpaid',
      label: t('unpaid'),
      type: 'number',
      align: 'right',
      render: (_raw, row) => (row.unpaid > 0 ? fmtCurrency(row.unpaid, row.currency ?? undefined) : '—'),
    },
  ];
  const planColumns: Array<DataTableColumn<AdminPlan>> = [
    {
      key: 'name_en',
      label: t('plan'),
      phone: 'name',
      render: (_raw, row) => named(row),
      searchText: (row) => named(row),
    },
    {
      key: 'status',
      label: t('state'),
      phone: 'status',
      render: (_raw, row) => (
        <span className="saas-actions">
          <StatusChip status={row.status} />
          {row.published && row.draft ? <Chip label={t('admin.unpublished')} kind="warn" size="xs" /> : null}
          {row.is_default ? <Chip label={t('admin.default')} kind="info" size="xs" /> : null}
        </span>
      ),
      searchText: (row) => t(`status.${row.status}`),
    },
    ...(['month', 'year'] as const).map((interval) => ({
      key: `price_${interval}`,
      label: t(interval === 'month' ? 'admin.priceMonth' : 'admin.priceYear'),
      align: 'right' as const,
      sortable: false,
      filterable: false,
      render: (_raw: unknown, row: AdminPlan) => {
        const version = row.published ?? row.draft;
        return version ? price(version[`price_${interval}`], version.currency, interval) : '—';
      },
    })),
    {
      key: 'subscribers',
      label: t('admin.subscribers'),
      type: 'number',
      align: 'right',
      render: (_raw, row) => fmtNumber(row.subscribers),
    },
  ];

  return (
    <div className="page">
      {header}
      <ModuleTabs idPrefix="saas-plans" label={t('admin.title')} tabs={tabs} active={tab} onChange={setTab} />
      <div className="saas-body">
        <ModuleTabPanel idPrefix="saas-plans" active={tab}>
          {tab === 'subscriptions' ? (
            <>
              <div className="kpi-strip">
                <KPICard
                  label={t('admin.kpi.subscribed')}
                  value={fmtNumber(
                    data.subscriptions.filter((row) => !['none', 'canceled'].includes(row.status)).length,
                  )}
                />
                <KPICard
                  label={t('admin.kpi.noPlan')}
                  value={fmtNumber(data.subscriptions.filter((row) => row.status === 'none').length)}
                />
                <KPICard
                  label={t('admin.kpi.waiting')}
                  value={fmtNumber(waiting)}
                  tone={waiting > 0 ? 'warn' : 'neutral'}
                />
                <KPICard
                  label={t('admin.kpi.overdue')}
                  value={fmtNumber(overdue.length)}
                  tone={overdue.length > 0 ? 'danger' : 'neutral'}
                />
              </div>
              <DataTable
                columns={subscriptionColumns}
                rows={data.subscriptions}
                viewKey="saas-plans.subscriptions"
                onRowClick={(row) =>
                  drawer.open({
                    title: row.organization_name,
                    body: <SubscriptionPanel row={row} data={data} onDone={drawer.close} />,
                  })
                }
              />
            </>
          ) : tab === 'plans' ? (
            <DataTable
              columns={planColumns}
              rows={data.plans}
              viewKey="saas-plans.plans"
              onRowClick={openPlan}
            />
          ) : tab === 'invoices' ? (
            <DataTable
              columns={invoiceColumns(text, true)}
              rows={data.invoices}
              viewKey="saas-plans.invoices"
              emptyText={t('invoice.none')}
              onRowClick={(row) =>
                drawer.open({
                  title: fill(t('admin.invoiceOf'), {
                    number: row.invoice_number,
                    name: row.organization_name,
                  }),
                  body: <InvoiceReview invoice={row} onDone={drawer.close} />,
                })
              }
            />
          ) : (
            <BillingSettings data={data} />
          )}
        </ModuleTabPanel>
      </div>
      {drawer.node}
    </div>
  );
}
