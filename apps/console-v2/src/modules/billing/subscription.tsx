// Plan and billing: an organization's own MasarX plan, use against its limits, invoices and ways to pay.
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KPICard } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import * as billing from '@/lib/data-source/saas-billing';
import type {
  BillingInterval,
  BillingOverview,
  BillingProfile,
  PlanVersion,
  SaasInvoice,
} from '@/lib/data-source/saas-billing';
import { ModuleTabPanel, ModuleTabs } from '../platform/module-tabs';
import { ToolFacts } from '../platform/tool-tabs';
import {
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

type Tab = 'overview' | 'invoices' | 'payment' | 'history';

function PlanChange({
  plan,
  interval,
  onDone,
}: {
  plan: PlanVersion;
  interval: BillingInterval;
  onDone: () => void;
}) {
  const { t, named, price, day, fmtCurrency, fmtNumber } = useBillingText();
  const quote = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'quote', plan.plan_version_id, interval],
    queryFn: () => billing.saas_plan_change_quote_v1(plan.plan_version_id, interval),
    staleTime: 0,
    retry: false,
  });
  const change = useBillingAction(
    (version: number) => billing.saas_change_plan_v1(plan.plan_version_id, interval, version),
    onDone,
  );
  if (quote.isPending) return <StateView kind="loading" />;
  if (quote.isError) return <StateView kind="error" title={t('change.cannot')} hint={quote.error.message} />;
  const q = quote.data;
  return (
    <div>
      <ToolFacts
        rows={[
          [t('plan'), named(plan)],
          [t('price'), price(q.price, q.currency, interval)],
          [
            t('change.when'),
            fill(t(`change.effect.${q.effect}`), {
              date: day(q.effective_at),
              days: fmtNumber(q.trial_days),
            }),
          ],
          ...(q.total_now > 0
            ? ([
                [t('change.chargeNow'), fmtCurrency(q.charge_now, q.currency)],
                [t('change.tax'), fmtCurrency(q.tax_now, q.currency)],
                [t('change.totalNow'), <strong key="total">{fmtCurrency(q.total_now, q.currency)}</strong>],
              ] as Array<[string, React.ReactNode]>)
            : []),
        ]}
      />
      {q.over_limits.length > 0 ? (
        <div role="status" className="saas-note saas-note--warn">
          <strong>{t('change.overLimits')}</strong>
          <ul>
            {q.over_limits.map((item) => (
              <li key={item.key}>
                {named(item)}:{' '}
                {fill(t('usedOf'), { used: fmtNumber(item.used), limit: fmtNumber(item.limit) })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Button
        label={t('change.confirm')}
        kind="primary"
        disabled={change.isPending}
        onClick={() => change.mutate(q.subscription_version)}
      />
    </div>
  );
}

function Plans({
  data,
  onPick,
}: {
  data: BillingOverview;
  onPick: (plan: PlanVersion, interval: BillingInterval) => void;
}) {
  const { t, named, price, fmtNumber } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_BILLING_WRITE);
  const [interval, setInterval] = useState<BillingInterval>(data.subscription?.billing_interval ?? 'month');
  const running = data.subscription && data.subscription.status !== 'canceled' ? data.subscription : null;
  return (
    <section className="card" id="saas-plans" tabIndex={-1} aria-label={t('plans')}>
      <div className="saas-head">
        <h2>{t('plans')}</h2>
        <div role="group" aria-label={t('billedEvery')} className="saas-actions">
          {(['month', 'year'] as const).map((item) => (
            <Button
              key={item}
              size="sm"
              label={t(item === 'month' ? 'monthly' : 'yearly')}
              ariaPressed={interval === item}
              onClick={() => setInterval(item)}
            />
          ))}
        </div>
      </div>
      {data.plans.length === 0 ? (
        <StateView kind="empty" title={t('noPlans')} hint={t('noPlansHint')} />
      ) : null}
      <div className="saas-plans">
        {data.plans.map((plan) => {
          const amount = interval === 'year' ? plan.price_year : plan.price_month;
          const current =
            running?.plan.plan_version_id === plan.plan_version_id && running.billing_interval === interval;
          return (
            <article
              key={plan.plan_id}
              className={`saas-plan${current ? ' is-current' : ''}`}
              aria-label={named(plan)}
            >
              <h3>{named(plan)}</h3>
              <p className="muted">{named(plan, 'description')}</p>
              <p className="saas-plan__price">{price(amount, plan.currency, interval)}</p>
              <ul>
                {data.usage.map((item) => {
                  const value = plan.entitlements[item.key];
                  if (item.kind === 'feature' && value !== true) return null;
                  return (
                    <li key={item.key}>
                      {named(item)}
                      {item.kind === 'feature' ? null : (
                        <strong>{typeof value === 'number' ? fmtNumber(value) : t('unlimited')}</strong>
                      )}
                    </li>
                  );
                })}
              </ul>
              {current ? (
                <Chip label={t('currentPlan')} kind="good" />
              ) : amount === null ? (
                <span className="muted">{t('askUsHint')}</span>
              ) : canWrite ? (
                <Button
                  label={t('choose')}
                  ariaLabel={fill(t('chooseNamed'), { plan: named(plan) })}
                  onClick={() => onPick(plan, interval)}
                />
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function Payment({ data }: { data: BillingOverview }) {
  const { t } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_BILLING_WRITE);
  const [profile, setProfile] = useState<BillingProfile>(
    data.profile ?? {
      legal_name: '',
      vat_number: '',
      billing_email: '',
      address: '',
      purchase_reference: '',
    },
  );
  const [adding, setAdding] = useState(false);
  const save = useBillingAction(billing.saas_save_billing_profile_v1);
  const method = useBillingAction(
    (args: { action: 'add' | 'default' | 'remove'; id?: string; label?: string }) =>
      billing.saas_payment_method_v1(args.action, args.id, args.label),
    () => setAdding(false),
  );
  const bank = data.bank_transfer;
  const set = (key: keyof BillingProfile) => (value: string) =>
    setProfile((old) => ({ ...old, [key]: value }));
  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(profile);
  }
  return (
    <div className="saas-grid">
      <section className="card">
        <h2>{t('payment.transferTo')}</h2>
        {bank.iban ? (
          <>
            <ToolFacts
              rows={[
                [t('payment.bank'), bank.bank_name ?? '—'],
                [t('payment.accountName'), bank.account_name ?? '—'],
                [
                  t('payment.iban'),
                  <bdi key="iban" className="mono">
                    {bank.iban}
                  </bdi>,
                ],
              ]}
            />
            <Button
              label={t('payment.copyIban')}
              iconName="copy"
              size="sm"
              onClick={() =>
                void navigator.clipboard.writeText(bank.iban!).then(
                  () => pushToast(t('payment.copied'), 'good'),
                  () => pushToast(t('payment.copyFailed'), 'danger'),
                )
              }
            />
            <p className="muted">{t('payment.afterTransfer')}</p>
          </>
        ) : (
          <p className="muted">{t('payment.noBank')}</p>
        )}
      </section>
      <section className="card">
        <div className="saas-head">
          <h2>{t('payment.methods')}</h2>
          {canWrite && !adding ? (
            <Button label={t('payment.add')} iconName="plus" size="sm" onClick={() => setAdding(true)} />
          ) : null}
        </div>
        {data.payment_methods.length === 0 && !adding ? (
          <p className="muted">{t('payment.noMethods')}</p>
        ) : null}
        <ul className="saas-list">
          {data.payment_methods.map((item) => (
            <li key={item.id}>
              <span>
                <strong>{item.label}</strong>
                <span className="muted">
                  {' '}
                  · {t(`payment.kind.${item.kind}`)}{' '}
                  {item.card_last4 ? <bdi>•••• {item.card_last4}</bdi> : null}
                </span>
              </span>
              <span className="saas-actions">
                {item.is_default ? <Chip label={t('payment.default')} kind="good" size="xs" /> : null}
                {canWrite && !item.is_default ? (
                  <Button
                    size="sm"
                    label={t('payment.makeDefault')}
                    disabled={method.isPending}
                    onClick={() => method.mutate({ action: 'default', id: item.id })}
                  />
                ) : null}
                {canWrite ? (
                  <Button
                    size="sm"
                    kind="ghost"
                    label={t('payment.remove')}
                    ariaLabel={fill(t('payment.removeNamed'), { name: item.label })}
                    disabled={method.isPending}
                    onClick={() => method.mutate({ action: 'remove', id: item.id })}
                  />
                ) : null}
              </span>
            </li>
          ))}
        </ul>
        {adding ? (
          <OneLineForm
            label={t('payment.accountLabel')}
            action={t('payment.add')}
            busy={method.isPending}
            onSubmit={(label) => method.mutate({ action: 'add', label })}
          />
        ) : null}
      </section>
      <form className="card" onSubmit={submit}>
        <h2>{t('details.title')}</h2>
        <fieldset className="saas-fields" disabled={!canWrite}>
          <TextField
            label={t('details.legalName')}
            value={profile.legal_name}
            onChange={set('legal_name')}
            required
          />
          <TextField
            label={t('details.email')}
            type="email"
            dir="ltr"
            value={profile.billing_email}
            onChange={set('billing_email')}
            required
          />
          <TextField
            label={t('vatNumber')}
            dir="ltr"
            value={profile.vat_number ?? ''}
            onChange={set('vat_number')}
          />
          <TextField label={t('details.address')} value={profile.address ?? ''} onChange={set('address')} />
          <TextField
            label={t('purchaseReference')}
            value={profile.purchase_reference ?? ''}
            onChange={set('purchase_reference')}
          />
        </fieldset>
        <p className="field__hint">{t('details.hint')}</p>
        {canWrite ? (
          <Button type="submit" label={t('details.save')} kind="primary" disabled={save.isPending} />
        ) : null}
      </form>
    </div>
  );
}

function InvoicePanel({ invoice, onDone }: { invoice: SaasInvoice; onDone: () => void }) {
  const { t } = useBillingText();
  const canWrite = useCapability(CAP.SAAS_BILLING_WRITE);
  const report = useBillingAction(
    (reference: string) => billing.saas_report_payment_v1(invoice.id, reference),
    onDone,
  );
  return (
    <div className="saas-stack">
      <InvoiceDocument invoice={invoice} />
      <div className="saas-actions">
        <Button label={t('invoice.print')} iconName="download" onClick={() => window.print()} />
      </div>
      {canWrite && invoice.status === 'open' && invoice.payment?.status !== 'reported' ? (
        <OneLineForm
          label={t('invoice.transferReference')}
          action={t('invoice.report')}
          busy={report.isPending}
          onSubmit={(reference) => report.mutate(reference)}
        />
      ) : null}
    </div>
  );
}

export function SubscriptionModule() {
  const text = useBillingText();
  const { t, named, price, day, fmtCurrency, fmtDateTime } = text;
  const canRead = useCapability(CAP.SAAS_BILLING_READ);
  const canWrite = useCapability(CAP.SAAS_BILLING_WRITE);
  const drawer = useDrawer();
  const [tab, setTab] = useState<Tab>('overview');
  const query = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'own'],
    queryFn: billing.saas_billing_overview_v1,
    enabled: canRead,
  });
  const usageHistory = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'usage-history'],
    queryFn: () => billing.saas_usage_history_v1(),
    enabled: canRead,
  });
  const operations = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'operations'],
    queryFn: billing.saas_billing_operations_dashboard_v1,
    enabled: canRead,
  });
  const projection = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'usage-projection'],
    queryFn: billing.saas_usage_projection_v1,
    enabled: canRead,
  });
  const keep = useBillingAction(() => billing.saas_set_cancellation_v1(false));
  const cancel = useBillingAction(
    (reason: string) => billing.saas_set_cancellation_v1(true, reason),
    drawer.close,
  );

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader eyebrow={t('eyebrow')} titlePlain={t('title')} />
        <StateView kind="denied" capability={CAP.SAAS_BILLING_READ} />
      </div>
    );
  }
  const data = query.data;
  if (!data) {
    return (
      <div className="page">
        <PageHeader eyebrow={t('eyebrow')} titlePlain={t('title')} />
        {query.isError ? (
          <StateView kind="error" onRetry={() => void query.refetch()} />
        ) : (
          <StateView kind="loading" />
        )}
      </div>
    );
  }

  const sub = data.subscription;
  const running = sub !== null && sub.status !== 'canceled';
  const open = data.invoices.filter((item) => item.status === 'open');
  const unpaid = open.reduce((sum, item) => sum + item.total, 0);
  const tabs = (['overview', 'invoices', 'payment', 'history'] as const).map((key) => ({
    key,
    label: t(`tabs.${key}`),
    ...(key === 'invoices' ? { count: data.invoices.length } : {}),
  }));
  const eventColumns: Array<DataTableColumn<BillingOverview['events'][number] & Record<string, unknown>>> = [
    {
      key: 'created_at',
      label: t('history.when'),
      type: 'datetime',
      render: (_raw, row) => fmtDateTime(row.created_at),
    },
    {
      key: 'event_type',
      label: t('history.what'),
      phone: 'name',
      render: (_raw, row) => t(`events.${row.event_type}`, row.event_type),
      searchText: (row) => t(`events.${row.event_type}`, row.event_type),
    },
    {
      key: 'plan_name_en',
      label: t('plan'),
      render: (_raw, row) => named(row, 'plan_name') || '—',
      searchText: (row) => named(row, 'plan_name'),
    },
    {
      key: 'actor_name',
      label: t('history.who'),
      render: (_raw, row) => row.actor_name ?? t('history.system'),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('eyebrow')}
        titlePlain={t('title')}
        pills={sub ? [<StatusChip key="status" status={sub.status} />] : []}
        actions={
          canWrite && data.plans.length > 0
            ? [
                <Button
                  key="change"
                  label={t(running ? 'changePlan' : 'choosePlan')}
                  kind={tab === 'payment' ? undefined : 'primary'}
                  onClick={() => {
                    setTab('overview');
                    requestAnimationFrame(() => {
                      const plans = document.getElementById('saas-plans');
                      plans?.scrollIntoView({ block: 'start' });
                      plans?.focus({ preventScroll: true });
                    });
                  }}
                />,
              ]
            : []
        }
      />
      <ModuleTabs idPrefix="saas-billing" label={t('title')} tabs={tabs} active={tab} onChange={setTab} />
      <div className="saas-body">
        <ModuleTabPanel idPrefix="saas-billing" active={tab}>
          {tab === 'overview' ? (
            <div className="saas-stack">
              <div className="kpi-strip">
                <KPICard label={t('plan')} value={sub ? named(sub.plan) : t('noPlan')} />
                <KPICard
                  label={t('price')}
                  value={sub ? price(sub.price, sub.plan.currency, sub.billing_interval) : '—'}
                  delta={sub ? t('beforeTax') : null}
                />
                <KPICard
                  label={t(
                    sub?.status === 'trialing'
                      ? 'trialEnds'
                      : sub?.cancel_at_period_end || !running
                        ? 'ends'
                        : 'renews',
                  )}
                  value={sub ? day(sub.current_period_end) : '—'}
                />
                <KPICard
                  label={t('unpaid')}
                  value={open[0] ? fmtCurrency(unpaid, open[0].currency) : t('nothing')}
                  tone={open.some((item) => item.overdue) ? 'danger' : 'neutral'}
                />
              </div>
              {sub?.status === 'past_due' || sub?.status === 'suspended' ? (
                <div role="alert" className="saas-note saas-note--warn">
                  <span>{t(`notice.${sub.status}`)}</span>
                  <Button label={t('seeInvoices')} size="sm" onClick={() => setTab('invoices')} />
                </div>
              ) : null}
              {running && (sub.cancel_at_period_end || sub.scheduled_plan) ? (
                <div role="status" className="saas-note">
                  <span>
                    {fill(t(sub.cancel_at_period_end ? 'notice.canceling' : 'notice.changing'), {
                      date: day(sub.current_period_end),
                      plan: sub.scheduled_plan ? named(sub.scheduled_plan) : '',
                    })}
                  </span>
                  {canWrite ? (
                    <Button
                      label={t('keepPlan')}
                      size="sm"
                      disabled={keep.isPending}
                      onClick={() => keep.mutate(undefined)}
                    />
                  ) : null}
                </div>
              ) : null}
              <section className="card">
                <h2>{t('usage')}</h2>
                <UsageList usage={data.usage} />
              </section>
              {projection.data ? (
                <section className="card" aria-label={t('usageProjection')}>
                  <h2>{t('usageProjection')}</h2>
                  <DataTable
                    columns={[
                      { key: 'metric_key', label: t('history.what') },
                      { key: 'quantity', label: t('usage'), type: 'number' },
                      { key: 'events', label: t('usageHistory'), type: 'number' },
                    ]}
                    rows={projection.data.rows}
                    viewKey="saas-billing.usage-projection"
                    emptyText={t('usageHistoryEmpty')}
                  />
                </section>
              ) : null}
              {operations.data ? (
                <section className="card" aria-label={t('operations.title')}>
                  <h2>{t('operations.title')}</h2>
                  <div className="kpi-strip">
                    <KPICard
                      label={t('operations.renewals')}
                      value={String(operations.data.renewals.length)}
                    />
                    <KPICard label={t('operations.dunning')} value={String(operations.data.dunning.length)} />
                    <KPICard label={t('operations.metrics')} value={String(operations.data.metrics.length)} />
                  </div>
                </section>
              ) : null}
              <section className="card" aria-label={t('usageHistory')}>
                <h2>{t('usageHistory')}</h2>
                {usageHistory.data?.rows.length ? (
                  <DataTable
                    columns={[
                      {
                        key: 'occurred_at',
                        label: t('history.when'),
                        type: 'datetime',
                        render: (_raw, row) => fmtDateTime(row.occurred_at),
                      },
                      { key: 'metric_key', label: t('history.what') },
                      { key: 'quantity', label: t('usage'), type: 'number' },
                    ]}
                    rows={usageHistory.data.rows}
                    viewKey="saas-billing.usage-history"
                    emptyText={t('usageHistoryEmpty')}
                  />
                ) : (
                  <p className="muted">{t('usageHistoryEmpty')}</p>
                )}
                {usageHistory.data?.has_more ? <p className="muted">{t('usageHistoryMore')}</p> : null}
              </section>
              <Plans
                data={data}
                onPick={(plan, interval) =>
                  drawer.open({
                    title: fill(t('change.title'), { plan: named(plan) }),
                    body: <PlanChange plan={plan} interval={interval} onDone={drawer.close} />,
                  })
                }
              />
              {running && canWrite && !sub.cancel_at_period_end ? (
                <div>
                  <Button
                    label={t('cancel.open')}
                    kind="ghost"
                    onClick={() =>
                      drawer.open({
                        title: t('cancel.title'),
                        body: (
                          <>
                            <p>{fill(t('cancel.hint'), { date: day(sub.current_period_end) })}</p>
                            <OneLineForm
                              label={t('cancel.reason')}
                              action={t('cancel.confirm')}
                              danger
                              busy={false}
                              onSubmit={(reason) => cancel.mutate(reason)}
                            />
                          </>
                        ),
                      })
                    }
                  />
                </div>
              ) : null}
            </div>
          ) : tab === 'invoices' ? (
            <DataTable
              columns={invoiceColumns(text)}
              rows={data.invoices}
              viewKey="saas-billing.invoices"
              emptyText={t('invoice.none')}
              onRowClick={(row) =>
                drawer.open({
                  title: row.invoice_number,
                  body: <InvoicePanel invoice={row} onDone={drawer.close} />,
                })
              }
            />
          ) : tab === 'payment' ? (
            <Payment data={data} />
          ) : (
            <DataTable
              columns={eventColumns}
              rows={data.events}
              viewKey="saas-billing.history"
              emptyText={t('history.none')}
            />
          )}
        </ModuleTabPanel>
      </div>
      {drawer.node}
    </div>
  );
}
