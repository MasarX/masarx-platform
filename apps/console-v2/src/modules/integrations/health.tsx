// integrations/health.tsx: provider health, with each provider's safety switches beside it.
// Backed by registry reads for provider_health_latest and circuit_breaker_dashboard.

import { useMemo, useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { KPICard } from '@/components/KPICard';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { Button } from '@/components/Button';
import { Drawer } from '@/components/Drawer';
import { useProbeProviderCircuit, useResourceList, useResetProviderCircuit } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { lookupRow } from '@/lib/api';
import { fill, fillNodes, useI18n } from '@/lib/i18n';
import { CountTabs } from './CountTabs';
import {
  joinProviderRows,
  type CircuitBreakerRow,
  type ProviderHealthRow,
  type ProviderRow,
} from './_provider-health';
import {
  PersonChip,
  ProviderHealthDrawer,
  ProviderStatusChip,
  SwitchChip,
  type SwitchAction,
  type SwitchError,
  type SwitchReadback,
} from './ProviderHealthDrawer';

type HealthView = 'all' | 'problems';

function statusTone(row: ProviderRow): string | undefined {
  return row.status ? lookupRow('provider_health', row.status)?.tone : undefined;
}

function hasProblem(row: ProviderRow): boolean {
  const tone = statusTone(row);
  return (
    tone === 'warn' || tone === 'danger' || row.needs_person || !['closed', 'none'].includes(row.switch_state)
  );
}

function useHealthColumns(): Array<DataTableColumn<ProviderRow>> {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  return useMemo(() => {
    const percent = (raw: unknown) =>
      raw == null ? '—' : <bdi>{fmtNumber(Number(raw), { style: 'percent', maximumFractionDigits: 1 })}</bdi>;
    return [
      {
        key: 'provider_name',
        label: t('integrationsHealth.columns.provider'),
        sortable: true,
        filterable: true,
        render: (_raw, row) => <bdi title={row.provider_id}>{row.provider_name}</bdi>,
      },
      {
        key: 'success_rate_24h',
        phone: 'detail',
        label: t('integrationsHealth.columns.success'),
        align: 'right',
        sortable: true,
        render: percent,
      },
      {
        key: 'avg_latency_ms',
        phone: 'detail',
        label: t('integrationsHealth.columns.avgLatency'),
        align: 'right',
        sortable: true,
        render: (raw) =>
          raw == null ? (
            '—'
          ) : (
            <bdi>
              {fmtNumber(Math.round(Number(raw)), {
                style: 'unit',
                unit: 'millisecond',
                unitDisplay: 'short',
              })}
            </bdi>
          ),
      },
      {
        key: 'error_rate_24h',
        label: t('integrationsHealth.columns.errorRate'),
        align: 'right',
        sortable: true,
        render: percent,
      },
      {
        key: 'switch_state',
        phone: 'more',
        label: t('integrationsHealth.columns.safetySwitch'),
        sortable: true,
        filterable: true,
        searchText: (row) => t(`integrationsHealth.switchState.${row.switch_state}`),
        render: (_raw, row) => <SwitchChip state={row.switch_state} raw={row.switches[0]?.state} />,
      },
      {
        key: 'next_try_at',
        label: t('integrationsHealth.columns.nextProbe'),
        sortable: true,
        render: (raw) => (raw ? <bdi>{fmtDateTime(String(raw))}</bdi> : '—'),
      },
      {
        key: 'status',
        phone: 'status',
        label: t('integrationsHealth.columns.status'),
        sortable: true,
        filterable: true,
        render: (_raw, row) => <ProviderStatusChip value={row.status} />,
      },
      {
        key: 'needs_person',
        label: t('integrationsHealth.columns.intervention'),
        sortable: true,
        render: (raw) => <PersonChip required={Boolean(raw)} />,
      },
      {
        key: 'error_message',
        label: t('integrationsHealth.columns.lastError'),
        filterable: true,
        hidden: true,
        render: (raw) => (raw ? <bdi>{String(raw)}</bdi> : '—'),
      },
      {
        key: 'created_at',
        label: t('integrationsHealth.columns.lastCheck'),
        sortable: true,
        hidden: true,
        render: (raw) => (raw ? <bdi>{fmtDateTime(String(raw))}</bdi> : '—'),
      },
    ];
  }, [t, fmtDateTime, fmtNumber]);
}

export function HealthModule({ sections }: { sections?: ReactNode } = {}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const columns = useHealthColumns();
  const canRead = useCapability(CAP.INTEGRATIONS_READ);
  const canWriteIntegrations = useCapability(CAP.INTEGRATIONS_WRITE);
  const canWriteIntegrationPlugins = useCapability(CAP.INTEGRATION_PLUGINS_WRITE);
  const canReset = canWriteIntegrations || canWriteIntegrationPlugins;
  const [view, setView] = useState<HealthView>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [readback, setReadback] = useState<SwitchReadback | null>(null);
  const [switchError, setSwitchError] = useState<SwitchError | null>(null);
  const [openProviderId, setOpenProviderId] = useState<string | null>(null);
  const resetMutation = useResetProviderCircuit();
  const probeMutation = useProbeProviderCircuit();
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);
  const healthQuery = useResourceList<ProviderHealthRow>(
    'provider_health_latest',
    undefined,
    readQueryOptions,
  );
  const breakerQuery = useResourceList<CircuitBreakerRow>(
    'circuit_breaker_dashboard',
    undefined,
    readQueryOptions,
  );
  const providers = useMemo(
    () => joinProviderRows(healthQuery.data?.rows ?? [], breakerQuery.data?.rows ?? []),
    [healthQuery.data, breakerQuery.data],
  );
  const problems = useMemo(() => providers.filter(hasProblem), [providers]);

  const refreshTelemetry = async () => {
    setRefreshing(true);
    try {
      await Promise.all([healthQuery.refetch(), breakerQuery.refetch()]);
      setRefreshedAt(new Date().toISOString());
    } finally {
      setRefreshing(false);
    }
  };

  const refreshButton = (
    <Button
      key="refresh"
      label={
        refreshing
          ? t('integrationsHealth.healthModule.refreshing')
          : t('integrationsHealth.healthModule.refreshTelemetry')
      }
      iconName="refresh"
      kind="ghost"
      disabled={refreshing}
      onClick={() => void refreshTelemetry()}
    />
  );

  const page = (children: ReactNode, actions: ReactNode[] = [], pills: ReactNode[] = []) => (
    <div className="page">
      <PageHeader
        moduleKey="int-health"
        eyebrow={t('integrationsHealth.healthModule.integrations')}
        titleAccent={t('integrationsHealth.healthModule.titleAccent')}
        titlePlain={t('integrationsHealth.healthModule.titlePlain')}
        pills={pills}
        actions={actions}
      />
      {sections}
      {children}
    </div>
  );

  if (!canRead) {
    return page(
      <StateView
        kind="denied"
        capability={CAP.INTEGRATIONS_READ}
        hint={t('integrationsHealth.healthModule.youDoNotHave')}
      />,
    );
  }
  if (healthQuery.isLoading || breakerQuery.isLoading) return page(<StateView kind="loading" />);
  if (healthQuery.error || breakerQuery.error) {
    return page(
      <StateView
        kind="error"
        onRetry={() => void Promise.all([healthQuery.refetch(), breakerQuery.refetch()])}
      />,
    );
  }

  const switches = providers.flatMap((row) => row.switches);
  const stopped = providers.filter((row) => row.switch_state === 'open');
  const stoppedCount = switches.filter((row) => String(row.state).toLowerCase() === 'open').length;
  const slow = providers.filter((row) => statusTone(row) === 'warn');
  const personCount = switches.filter((row) => row.manual_intervention_required).length;
  const goodCount = providers.filter((row) => statusTone(row) === 'good').length;
  const nextStoppedTry = stopped
    .map((row) => row.next_try_at)
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const selected = providers.find((row) => row.provider_id === openProviderId) ?? null;
  const pending: SwitchAction | null = resetMutation.isPending
    ? 'reset'
    : probeMutation.isPending
      ? 'probe'
      : null;

  const openProvider = (providerId: string | null) => {
    setSwitchError(null);
    setReadback(null);
    setOpenProviderId(providerId);
  };

  const runSwitchAction = async (action: SwitchAction, row: CircuitBreakerRow) => {
    if (!canReset || pending) return;
    setSwitchError(null);
    setReadback(null);
    const target = { provider_id: row.provider_id, operation_name: row.operation_name };
    try {
      const result =
        action === 'reset'
          ? await resetMutation.mutateAsync({ ...target, reason: 'Console Provider Health operator reset' })
          : await probeMutation.mutateAsync({ ...target, reason: 'Console Provider Health recovery probe' });
      await refreshTelemetry();
      setReadback({
        ...target,
        state: String(result.state ?? 'closed'),
        health_status: String(result.health_status ?? 'healthy'),
        decision_log_id: result.decision_log_id ? String(result.decision_log_id) : undefined,
        correlation_id: result.correlation_id ? String(result.correlation_id) : undefined,
        decision_point: action === 'reset' ? 'operator_reset' : 'recovery_probe',
      });
    } catch (err) {
      setSwitchError({
        ...target,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return page(
    <>
      <div className="kpi-strip">
        <KPICard
          label={t('integrationsHealth.healthModule.providers')}
          value={fmtNumber(providers.length)}
          tone="neutral"
        />
        <KPICard
          label={t('integrationsHealth.healthModule.healthy')}
          value={fmtNumber(goodCount)}
          tone="good"
        />
        <KPICard
          label={t('integrationsHealth.healthModule.degraded')}
          value={fmtNumber(slow.length)}
          tone="warn"
          delta={slow.length === 1 ? <bdi>{slow[0]!.provider_name}</bdi> : undefined}
        />
        <KPICard
          label={t('integrationsHealth.healthModule.openBreakers')}
          value={fmtNumber(stoppedCount)}
          tone={stoppedCount ? 'danger' : 'good'}
          delta={
            nextStoppedTry
              ? fillNodes(t('integrationsHealth.healthModule.nextTryAt'), {
                  time: <bdi>{fmtDateTime(nextStoppedTry)}</bdi>,
                })
              : undefined
          }
        />
        <KPICard
          label={t('integrationsHealth.healthModule.needsIntervention')}
          value={fmtNumber(personCount)}
          tone={personCount ? 'danger' : 'good'}
        />
      </div>
      <CountTabs
        label={t('integrationsHealth.views.label')}
        value={view}
        onChange={setView}
        tabs={[
          { id: 'all', label: t('integrationsHealth.views.all'), count: providers.length },
          { id: 'problems', label: t('integrationsHealth.views.problems'), count: problems.length },
        ]}
      />
      <DataTable<ProviderRow>
        columns={columns}
        rows={view === 'problems' ? problems : providers}
        viewKey="provider_health"
        entityKind={t('integrationsHealth.healthModule.rowKind')}
        searchKeys={['provider_name', 'provider_id', 'switch_state', 'status', 'error_message']}
        emptyText={
          view === 'problems' && providers.length > 0
            ? t('integrationsHealth.healthModule.noProblems')
            : t('integrationsHealth.healthModule.noProviders')
        }
        getRowClass={(row) => (row.switch_state === 'open' || row.needs_person ? 'is-risk' : undefined)}
        onRowClick={(row) => openProvider(row.provider_id)}
      />
      <Drawer
        open={openProviderId != null}
        title={
          selected
            ? fill(t('integrationsHealth.healthModule.providerHealthFor'), {
                provider: selected.provider_name,
              })
            : t('integrationsHealth.healthModule.providerHealth')
        }
        size="lg"
        footer={refreshButton}
        onClose={() => openProvider(null)}
      >
        {selected ? (
          <ProviderHealthDrawer
            row={selected}
            readback={readback}
            error={switchError}
            pending={pending}
            onAction={(action, row) => void runSwitchAction(action, row)}
          />
        ) : (
          <StateView kind="empty" hint={t('integrationsHealth.healthModule.theSelectedProviderSignal')} />
        )}
      </Drawer>
    </>,
    [refreshButton],
    refreshedAt
      ? [
          <span key="refresh" className="chip chip--xs" role="status">
            {fillNodes(t('integrationsHealth.healthModule.refreshed'), {
              value: <bdi>{fmtDateTime(refreshedAt)}</bdi>,
            })}
          </span>,
        ]
      : [],
  );
}
