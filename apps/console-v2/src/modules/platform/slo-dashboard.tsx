import { useState } from 'react';
import { Chip } from '@/components/Chip';
import { KPICard } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { useCapability, useIdentity } from '@/lib/identity';
import { fill, useI18n } from '@/lib/i18n';
import { useQuery } from '@tanstack/react-query';
import * as Tabs from '@radix-ui/react-tabs';
import { hasConsoleLiveBackend, ui_list_resource_complete, ui_slo_windows_v1 } from '@/lib/api';
import {
  SERVICES,
  cadence,
  buildSloServiceState,
  type AlertKind,
  windows,
  type SloAlertEvent,
} from './slo-service-state';

const tones = { healthy: 'good', outage: 'danger', recovering: 'warn', unavailable: 'warn' } as const;

export function SloDashboardModule() {
  const { t, fmtDateTime, fmtNumber, dir } = useI18n();
  const identity = useIdentity();
  const canRead = useCapability(CAP.OBSERVABILITY_READ) && identity.isPlatformUser();
  const [alertKind, setAlertKind] = useState<AlertKind>('fast_page');
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['platform-slo', identity.user.id, hasConsoleLiveBackend()],
    enabled: canRead,
    refetchInterval: cadence,
    queryFn: async () => {
      const [summaries, events] = await Promise.all([
        ui_slo_windows_v1(windows),
        ui_list_resource_complete<SloAlertEvent>('ops_slo_alert_events', {
          sort: { key: 'occurred_at', dir: 'desc' },
        }),
      ]);
      return { summaries: new Map(summaries.map((row) => [row.service_id, row])), events: events.rows };
    },
  });
  const now = query.dataUpdatedAt;
  const events = query.data?.events ?? [];
  const states = SERVICES.map((service) =>
    buildSloServiceState(service, query.data?.summaries.get(service.id), events, alertKind, now),
  );
  const selected = states.find((state) => state.service.id === selectedServiceId);
  const outages = states.filter((state) => state.state === 'outage').length;
  const recoveries = states.filter((state) => state.state === 'recovering').length;
  const remaining = states.every((s) => s.errorBudgetRemaining != null)
    ? states.reduce((sum, s) => sum + (s.errorBudgetRemaining ?? 0), 0) / states.length
    : null;
  const budget = (value: number | null) =>
    value == null
      ? t('platformSlo.state.unavailable')
      : fmtNumber(value, { style: 'percent', maximumFractionDigits: 2 });

  const page = (body: React.ReactNode) => (
    <div className="page" data-testid="slo-dashboard">
      <PageHeader
        eyebrow={t('platformSlo.page.eyebrow')}
        titleAccent={t('platformSlo.page.titleAccent')}
        titlePlain={t('platformSlo.page.titlePlain')}
        actions={
          canRead
            ? [
                <Button
                  key="refresh"
                  label={t('platformSlo.actions.refresh')}
                  iconName="refresh"
                  kind="ghost"
                  onClick={() => void query.refetch()}
                />,
              ]
            : []
        }
      />
      {body}
    </div>
  );

  if (!canRead)
    return page(
      <StateView kind="denied" capability={CAP.OBSERVABILITY_READ} hint={t('platformSlo.page.denied')} />,
    );
  if (query.isLoading) return page(<StateView kind="loading" title={t('platformSlo.page.loading')} />);
  if (query.error)
    return page(
      <StateView kind="error" title={t('platformSlo.page.error')} onRetry={() => void query.refetch()} />,
    );

  return page(
    <>
      <div className="kpi-strip" data-testid="slo-kpis">
        <KPICard label={t('platformSlo.kpi.services')} value={fmtNumber(states.length)} />
        <KPICard
          label={t('platformSlo.kpi.outages')}
          value={fmtNumber(outages)}
          tone={outages ? 'danger' : states.every((s) => s.state !== 'unavailable') ? 'good' : 'neutral'}
        />
        <KPICard
          label={t('platformSlo.kpi.recovering')}
          value={fmtNumber(recoveries)}
          tone={recoveries ? 'warn' : 'good'}
        />
        <KPICard
          label={t('platformSlo.kpi.budgetRemaining')}
          value={budget(remaining)}
          tone={
            remaining == null ? 'neutral' : remaining <= 0.1 ? 'danger' : remaining <= 0.35 ? 'warn' : 'good'
          }
        />
      </div>
      <Tabs.Root value={alertKind} dir={dir} onValueChange={(kind) => setAlertKind(kind as AlertKind)}>
        <Tabs.List className="tabs" aria-label={t('platformSlo.burnRate.label')}>
          {(['fast_page', 'slow_ticket'] as const).map((kind) => (
            <Tabs.Trigger
              key={kind}
              value={kind}
              className={alertKind === kind ? 'tabs__tab is-active' : 'tabs__tab'}
            >
              {t(`platformSlo.burnRate.${kind}`)}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <Tabs.Content
          value={alertKind}
          data-testid="slo-service-grid"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
            gap: 'var(--s-3)',
          }}
        >
          {states.map((state) => (
            <button
              key={state.service.id}
              type="button"
              className="card"
              onClick={() => setSelectedServiceId(state.service.id)}
              aria-describedby={`slo-metrics-${state.service.id}`}
              aria-label={fill(t('platformSlo.service.openDetails'), { service: state.service.id })}
              style={{ textAlign: 'start', overflowWrap: 'anywhere' }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                <strong>
                  <bdi>{state.service.id}</bdi>
                </strong>
                <Chip
                  label={t(`platformSlo.state.${state.state}`)}
                  kind={tones[state.state]}
                  size="xs"
                  data-testid={`slo-state-${state.service.id}`}
                />
              </div>
              <div
                id={`slo-metrics-${state.service.id}`}
                style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 14 }}
              >
                <span>
                  <small>{t('platformSlo.service.burnRate')}</small>
                  <br />
                  <bdi>
                    {state.burnRate == null || state.shortBurnRate == null
                      ? '—'
                      : [state.burnRate, state.shortBurnRate]
                          .map((rate) => fmtNumber(rate, { maximumFractionDigits: 1 }) + '×')
                          .join(' / ')}
                  </bdi>
                </span>
                <span>
                  <small>{t('platformSlo.service.budget')}</small>
                  <br />
                  <bdi>{budget(state.errorBudgetRemaining)}</bdi>
                </span>
              </div>
              <div style={{ marginTop: 12, color: 'var(--ink-2)' }}>
                <small>
                  <bdi>
                    {state.samples[0]
                      ? fmtDateTime(state.samples[0].sampled_at)
                      : t('platformSlo.service.noProbe')}
                  </bdi>
                </small>
              </div>
            </button>
          ))}
        </Tabs.Content>
      </Tabs.Root>
      {selected ? (
        <section
          className="card"
          data-testid="slo-service-detail"
          aria-labelledby="slo-detail-title"
          style={{ marginTop: 16, padding: 16 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
            <h2 id="slo-detail-title" style={{ margin: 0 }}>
              <bdi>{selected.service.id}</bdi>
            </h2>
            <Button label={t('common.close')} kind="ghost" onClick={() => setSelectedServiceId(null)} />
          </div>
          <div className="table-wrap" style={{ overflowX: 'auto', marginTop: 12 }}>
            <table>
              <caption className="sr-only">{t('platformSlo.service.history')}</caption>
              <thead>
                <tr>
                  <th>{t('platformSlo.history.time')}</th>
                  <th>{t('platformSlo.history.result')}</th>
                  <th>{t('platformSlo.history.latency')}</th>
                  <th>{t('platformSlo.history.failure')}</th>
                </tr>
              </thead>
              <tbody>
                {!selected.samples.length && (
                  <tr>
                    <td colSpan={4}>{t('platformSlo.service.noProbe')}</td>
                  </tr>
                )}
                {selected.samples.map((sample) => (
                  <tr key={sample.id}>
                    <td>
                      <bdi>{fmtDateTime(sample.sampled_at)}</bdi>
                    </td>
                    <td>
                      <Chip
                        label={
                          sample.success ? t('platformSlo.state.healthy') : t('platformSlo.state.outage')
                        }
                        kind={sample.success ? 'good' : 'danger'}
                        size="xs"
                      />
                    </td>
                    <td>
                      <bdi>
                        {sample.latency_ms == null
                          ? '—'
                          : fill(t('platformSlo.history.latencyValue'), {
                              value: fmtNumber(sample.latency_ms),
                            })}
                      </bdi>
                    </td>
                    <td>
                      <bdi>{sample.failure_code ?? '—'}</bdi>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>,
  );
}
