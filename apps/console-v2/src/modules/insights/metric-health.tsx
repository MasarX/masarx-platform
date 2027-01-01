import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '@/components/PageHeader';
import { Chip, type ChipKind } from '@/components/Chip';
import { Drawer } from '@/components/Drawer';
import { StateView } from '@/components/StateView';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fillNodes, useI18n } from '@/lib/i18n';
import { isReadDenied } from '@/lib/requests-jobs-queries';
import { rpc } from '@/lib/supabase';

export interface MetricHealthRow {
  organization_id: string | null;
  metric_key: string;
  resource_key: string | null;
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

function metricLabel(row: MetricHealthRow) {
  return [row.metric_key, row.resource_key].filter(Boolean).join(' / ');
}

function tone(row: MetricHealthRow): ChipKind {
  if (row.alert_severity === 'critical') return 'danger';
  if (row.alert_severity === 'warning') return 'warn';
  return 'good';
}

export function MetricHealthModule() {
  const { user, currentTenantId, isPlatformUser, isTenantUser, supportSession } = useIdentity();
  const tenantId = supportSession?.organization_id ?? currentTenantId();
  // The default platform lens includes the owner's home organization. A tenant switch
  // or support visit must narrow the RPC, even with platform permissions.
  const platformWide = isPlatformUser() && !supportSession && tenantId === user.organization_id;
  const organizationId = platformWide ? null : tenantId;
  const canRead =
    useCapability(CAP.OBSERVABILITY_READ) &&
    Boolean(user.id && tenantId) &&
    (isPlatformUser() || (isTenantUser() && tenantId === user.organization_id));
  const { t, fmtNumber, fmtTime } = useI18n();
  const trigger = useRef<HTMLTableRowElement>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const query = useQuery({
    queryKey: [
      'ops_metric_rollups',
      user.id,
      user.access_scope_type,
      tenantId,
      organizationId,
      supportSession?.id,
    ],
    enabled: canRead,
    queryFn: async () => {
      const rows =
        (await rpc<MetricHealthRow[]>('get_ops_metric_owner_rollups_v1', {
          p_metric_key: null,
          p_organization_id: organizationId,
          p_window_minutes: 60,
        })) ?? [];
      if (organizationId && rows.some((row) => row.organization_id !== organizationId)) {
        throw new Error('Metric rollup scope mismatch');
      }
      return rows;
    },
    retry: false,
    staleTime: 30_000,
  });
  const latest = canRead && query.isSuccess ? query.data : [];
  const key = (row: MetricHealthRow) =>
    JSON.stringify([row.organization_id, row.metric_key, row.resource_key]);
  const selected = latest.find((row) => key(row) === selection);

  return (
    <div className="page" data-testid="metric-health-page">
      <PageHeader
        moduleKey="metricHealth"
        pills={[<Chip key="window" label={t('insightsMetrics.window')} kind="info" size="xs" />]}
      />
      {!canRead || isReadDenied(query.error) ? (
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={t('insightsMetrics.states.denied')}
        />
      ) : query.isError ? (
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
        <div className="dt" role="region" aria-label={t('insightsMetrics.tableLabel')}>
          <table className="dt__table">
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
                  key={key(row)}
                  tabIndex={0}
                  aria-haspopup="dialog"
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setSelection(key(row));
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    event.currentTarget.click();
                  }}
                >
                  <td>
                    <bdi>{metricLabel(row)}</bdi>
                    {platformWide && (
                      <div>
                        <bdi>{row.organization_id ?? t('insightsMetrics.drawer.global')}</bdi>
                      </div>
                    )}
                  </td>
                  <td>{fmtNumber(row.sample_count)}</td>
                  <td>{row.p95 == null ? '—' : fmtNumber(row.p95)}</td>
                  <td>
                    <bdi>{fmtNumber(row.error_rate, { style: 'percent', maximumFractionDigits: 3 })}</bdi>
                  </td>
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
        <Drawer
          open
          title={fillNodes(t('insightsMetrics.drawer.title'), { metric: <bdi>{metricLabel(selected)}</bdi> })}
          returnFocusRef={trigger}
          onClose={() => setSelection(null)}
        >
          <dl data-testid="metric-health-drawer">
            <dt>{t('insightsMetrics.columns.metric')}</dt>
            <dd>
              <bdi>{metricLabel(selected)}</bdi>
            </dd>
            <dt>{t('insightsMetrics.columns.samples')}</dt>
            <dd>{fmtNumber(selected.sample_count)}</dd>
            <dt>{t('insightsMetrics.drawer.percentiles')}</dt>
            <dd>
              <bdi>
                {[selected.p50, selected.p95, selected.p99]
                  .map((value) => (value == null ? '—' : fmtNumber(value)))
                  .join(' / ')}
              </bdi>
            </dd>
            <dt>{t('insightsMetrics.drawer.window')}</dt>
            <dd>
              <bdi>{fmtTime(selected.window_end)}</bdi>
            </dd>
            <dt>{t('insightsMetrics.drawer.scope')}</dt>
            <dd>
              <bdi>{selected.organization_id ?? t('insightsMetrics.drawer.global')}</bdi>
            </dd>
          </dl>
        </Drawer>
      ) : null}
    </div>
  );
}
