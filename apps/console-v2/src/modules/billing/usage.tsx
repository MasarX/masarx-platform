import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import * as billing from '@/lib/data-source/saas-billing';
import { fill } from '@/lib/i18n';
import { ToolFacts } from '../platform/tool-tabs';
import { SAAS_BILLING_KEY, useBillingText } from './shared';

type Scoped = { scope: readonly [string, string] };

function ReadResult<T>({ query, children }: { query: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  if (query.isPending) return <StateView kind="loading" />;
  return children(query.data);
}

function Metric({ row }: { row: billing.UsageMetric }) {
  const { named, t } = useBillingText();
  return (
    <span>
      {named(row) || <bdi>{row.metric_key}</bdi>}{' '}
      {row.unit && row.unit !== 'count' ? <bdi>({t(`units.${row.unit}`, row.unit)})</bdi> : null}
    </span>
  );
}

export function UsageProjection({ scope }: Scoped) {
  const { t, fmtNumber } = useBillingText();
  const projection = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'usage-projection', ...scope],
    queryFn: billing.saas_usage_projection_v1,
  });
  return (
    <section className="card" aria-label={t('usageProjection')}>
      <h2>{t('usageProjection')}</h2>
      <ReadResult query={projection}>
        {({ rows }) =>
          rows.length ? (
            <ul className="saas-list">
              {rows.map((row) => (
                <li key={JSON.stringify([row.metric_key, row.unit])}>
                  <Metric row={row} />
                  <span>
                    {t('actual')} <bdi>{fmtNumber(row.quantity)}</bdi>
                  </span>
                  <strong>
                    {t('projected')} <bdi>{fmtNumber(row.projected_quantity)}</bdi>
                  </strong>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('noProjection')}</p>
          )
        }
      </ReadResult>
    </section>
  );
}

export function UsageHistory({ scope }: Scoped) {
  const { t, fmtDateTime, fmtNumber } = useBillingText();
  const [pages, setPages] = useState<Array<billing.UsageHistoryPage['cursor']>>([null]);
  const cursor = pages.at(-1) ?? null;
  const history = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'usage-history', ...scope, cursor],
    queryFn: () => billing.saas_usage_history_v1(25, cursor),
  });
  const next = history.data?.has_more && !history.isError ? history.data.cursor : null;
  return (
    <section className="card" aria-label={t('usageHistory')}>
      <div className="saas-head">
        <h2>{t('usageHistory')}</h2>
        <div className="saas-actions">
          <Button
            iconName="chevL"
            label={t('newer')}
            disabled={pages.length === 1}
            onClick={() => setPages(pages.slice(0, -1))}
          />
          <Button
            iconName="chevR"
            label={t('older')}
            disabled={!next || history.isFetching}
            onClick={() => next && setPages([...pages, next])}
          />
        </div>
      </div>
      <ReadResult query={history}>
        {({ rows }) =>
          rows.length ? (
            <>
              <span role="status" className="muted">
                {fill(t('usagePage'), { page: fmtNumber(pages.length) })}
              </span>
              <ul className="saas-list">
                {rows.map((row) => (
                  <li key={row.id}>
                    <bdi>{fmtDateTime(row.occurred_at)}</bdi>
                    <Metric row={row} />
                    <bdi>{fmtNumber(row.quantity)}</bdi>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p role="status" className="muted">
              {t('usageHistoryEmpty')}
            </p>
          )
        }
      </ReadResult>
    </section>
  );
}

export function BillingOperations({ scope, canWrite }: Scoped & { canWrite: boolean }) {
  const { t, fmtDateTime, fmtNumber } = useBillingText();
  const dashboard = useQuery({
    queryKey: [...SAAS_BILLING_KEY, 'operations', ...scope],
    queryFn: billing.saas_billing_operations_dashboard_v1,
  });
  const replay = useMutation({
    mutationFn: (row: billing.BillingOperationsDashboard['dunning'][number]) =>
      billing.saas_billing_dunning_replay_v1(row.invoice_id, row.attempt_no),
    onSettled: async () => {
      await dashboard.refetch();
    },
    retry: false,
  });
  return (
    <section className="card" aria-label={t('operations.title')}>
      <h2>{t('operations.title')}</h2>
      <ReadResult query={dashboard}>
        {({ metrics, renewals, dunning }) => (
          <>
            {metrics.runs ? (
              <ToolFacts
                rows={[
                  [
                    t('operations.success'),
                    fmtNumber(metrics.succeeded / metrics.runs, {
                      style: 'percent',
                      maximumFractionDigits: 1,
                    }),
                  ],
                  [
                    t('operations.delay'),
                    metrics.p95_delay_seconds == null
                      ? '—'
                      : fmtNumber(metrics.p95_delay_seconds, { style: 'unit', unit: 'second' }),
                  ],
                  [t('operations.retry'), fmtNumber(metrics.retry)],
                  [t('operations.dead_letter'), fmtNumber(metrics.dead_letter)],
                ]}
              />
            ) : (
              <p className="muted">{t('operations.empty')}</p>
            )}
            {renewals.length ? (
              <details>
                <summary>{t('operations.renewals')}</summary>
                <ul className="saas-list">
                  {renewals.map((row) => (
                    <li key={row.id}>
                      <bdi>{fmtDateTime(row.subscription_period_end)}</bdi>
                      <span>{t(`operations.${row.status}`)}</span>
                      {row.next_attempt_at ? <bdi>{fmtDateTime(row.next_attempt_at)}</bdi> : null}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {dunning.length ? <h3>{t('operations.dunning')}</h3> : null}
            <ul className="saas-list">
              {dunning.map((row) => (
                <li key={row.invoice_id}>
                  <bdi>{row.invoice_number}</bdi>
                  <span>{t(`operations.${row.state}`)}</span>
                  {row.next_attempt_at || row.grace_until ? (
                    <bdi>{fmtDateTime(row.next_attempt_at ?? row.grace_until!)}</bdi>
                  ) : null}
                  {canWrite && row.can_replay ? (
                    <Button
                      label={t('operations.replay')}
                      ariaLabel={fill(t('operations.replayFor'), { invoice: row.invoice_number })}
                      disabled={replay.isPending}
                      onClick={() => replay.mutate(row)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
            {replay.isError ? <p role="alert">{t('operations.failed')}</p> : null}
            {replay.isSuccess ? <p role="status">{t('operations.queued')}</p> : null}
          </>
        )}
      </ReadResult>
    </section>
  );
}
