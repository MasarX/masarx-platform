import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '@/components/PageHeader';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { rpc } from '@/lib/supabase';

export interface MetricHealthRow {
  organization_id: string | null;
  metric_key: string;
  window_start: string;
  window_end: string;
  sample_count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg_value: number | null;
  max_value: number | null;
  error_rate: number;
  alert_severity: 'warning' | 'critical' | null;
}

const METRICS = [
  'request_latency',
  'db_query_latency',
  'db_pool_utilization',
  'db_wal_bytes',
  'db_partition_health',
  'edge_invocation',
  'queue_dwell',
  'queue_lag',
  'webhook_failure_rate',
  'tenant_resource_usage',
] as const;

function tone(row: MetricHealthRow): ChipKind {
  if (row.alert_severity === 'critical') return 'danger';
  if (row.alert_severity === 'warning') return 'warn';
  return 'good';
}

export function MetricHealthModule() {
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { currentTenantId, isPlatformUser } = useIdentity();
  const { t, fmtNumber, fmtTime } = useI18n();
  const [selected, setSelected] = useState<MetricHealthRow | null>(null);
  const query = useQuery({
    queryKey: ['ops_metric_rollups', currentTenantId(), isPlatformUser()],
    enabled: canRead,
    queryFn: async () =>
      (await rpc<MetricHealthRow[]>('get_ops_metric_owner_rollups_v1', {
        p_metric_key: null,
        p_organization_id: isPlatformUser() ? null : currentTenantId(),
        p_window_minutes: 60,
      })) ?? [],
    staleTime: 30_000,
  });
  const latest = useMemo(() => {
    const byMetric = new Map<string, MetricHealthRow>();
    for (const row of query.data ?? []) {
      const previous = byMetric.get(row.metric_key);
      if (!previous || row.window_end > previous.window_end) byMetric.set(row.metric_key, row);
    }
    return METRICS.map((key) => byMetric.get(key)).filter((row): row is MetricHealthRow => Boolean(row));
  }, [query.data]);

  if (!canRead) {
    return (
      <div className="page" data-testid="metric-health-page">
        <PageHeader
          moduleKey="metricHealth"
          eyebrow={t('insightsMetrics.eyebrow')}
          titleAccent={t('insightsMetrics.titleAccent')}
          titlePlain={t('insightsMetrics.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={t('insightsMetrics.states.denied')}
        />
      </div>
    );
  }
  return (
    <div className="page" data-testid="metric-health-page">
      <PageHeader
        moduleKey="metricHealth"
        eyebrow={t('insightsMetrics.eyebrow')}
        titleAccent={t('insightsMetrics.titleAccent')}
        titlePlain={t('insightsMetrics.titlePlain')}
        pills={[<Chip key="window" label={t('insightsMetrics.window')} kind="info" size="xs" />]}
      />
      {query.isError ? (
        <StateView
          kind="error"
          hint={t('insightsMetrics.states.error')}
          onRetry={() => void query.refetch()}
        />
      ) : query.isLoading ? (
        <StateView kind="loading" hint={t('insightsMetrics.states.loading')} />
      ) : latest.length === 0 ? (
        <StateView kind="empty" hint={t('insightsMetrics.states.empty')} />
      ) : (
        <div className="table-wrap" role="region" aria-label={t('insightsMetrics.tableLabel')}>
          <table className="data-table">
            <thead>
              <tr>
                <th>{t('insightsMetrics.columns.metric')}</th>
                <th>{t('insightsMetrics.columns.samples')}</th>
                <th>{t('insightsMetrics.columns.p95')}</th>
                <th>{t('insightsMetrics.columns.errorRate')}</th>
                <th>{t('insightsMetrics.columns.status')}</th>
              </tr>
            </thead>
            <tbody>
              {latest.map((row) => (
                <tr
                  key={row.metric_key}
                  tabIndex={0}
                  onClick={() => setSelected(row)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setSelected(row);
                  }}
                >
                  <td>
                    <bdi>{row.metric_key}</bdi>
                  </td>
                  <td>{fmtNumber(row.sample_count)}</td>
                  <td>{row.p95 == null ? '—' : fmtNumber(row.p95)}</td>
                  <td>{fmtNumber(row.error_rate * 100)}%</td>
                  <td>
                    <Chip
                      label={
                        row.alert_severity
                          ? t(`insightsMetrics.alert.${row.alert_severity}`)
                          : t('insightsMetrics.healthy')
                      }
                      kind={tone(row)}
                      size="xs"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected ? (
        <aside
          className="drawer"
          role="dialog"
          aria-label={fill(t('insightsMetrics.drawer.title'), { metric: selected.metric_key })}
          data-testid="metric-health-drawer"
        >
          <button type="button" className="button button--ghost" onClick={() => setSelected(null)}>
            {t('insightsMetrics.drawer.close')}
          </button>
          <h2>
            <bdi>{selected.metric_key}</bdi>
          </h2>
          <dl>
            <dt>{t('insightsMetrics.columns.samples')}</dt>
            <dd>{fmtNumber(selected.sample_count)}</dd>
            <dt>{t('insightsMetrics.drawer.percentiles')}</dt>
            <dd>
              {[selected.p50, selected.p95, selected.p99]
                .map((value) => (value == null ? '—' : fmtNumber(value)))
                .join(' / ')}
            </dd>
            <dt>{t('insightsMetrics.drawer.window')}</dt>
            <dd>{fmtTime(selected.window_end)}</dd>
            <dt>{t('insightsMetrics.drawer.scope')}</dt>
            <dd>
              <bdi>{selected.organization_id ?? t('insightsMetrics.drawer.global')}</bdi>
            </dd>
          </dl>
        </aside>
      ) : null}
    </div>
  );
}
