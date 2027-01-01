// tenants.tsx: platform staff see every tenant's health and usage, change its status and open it as support.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Icon } from '@/components/Icon';
import { KPICard, type KPITone } from '@/components/KPICard';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { TENANT_STATUSES } from '@/lib/data-source/tenants';
import type {
  SupportSession,
  TenantDirectoryCursor,
  TenantDirectoryQuery,
  TenantGroup,
  TenantAction,
  TenantDetail,
  TenantHealth,
  TenantRow,
} from '@/lib/data-source/tenants';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import {
  usePlatformTenantDetail,
  usePlatformTenants,
  useSupportAccessStart,
  useSupportSessions,
  useTenantLifecycleChange,
} from '@/lib/tenant-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { useScopeRefresh } from '@/lib/useScopeRefresh';
import { ModuleTabPanel, ModuleTabs } from './module-tabs';
import {
  EndSessionButton,
  PanelSection,
  ReasonForm,
  SessionList,
  SessionStatusChip,
  TenantStatusChip,
} from './tenant-parts';
import { ToolFacts } from './tool-tabs';

type Tab = 'tenants' | 'support';
type PanelAction = TenantAction | 'support_access';

const HEALTH_KIND: Record<TenantHealth, ChipKind> = { good: 'good', attention: 'warn', blocked: 'danger' };
const BILLING_KIND: Record<string, ChipKind> = { active: 'good', trial: 'info', suspended: 'danger' };
const ACTIONS: readonly PanelAction[] = [
  'support_access',
  'reactivate',
  'cancel_closure',
  'suspend',
  'schedule_closure',
  'close',
  'erase',
];
const NEEDS_NAME: ReadonlySet<PanelAction> = new Set(['close', 'erase']);
const DURATIONS = [15, 30, 60, 120, 240];

const GROUPS: Record<TenantGroup, KPITone> = {
  total: 'neutral',
  active: 'good',
  attention: 'warn',
  stopped: 'danger',
};
const GROUP_KEYS = Object.keys(GROUPS) as TenantGroup[];

function billingLabel(value: string | null, t: Translate): string {
  return value ? (catalogLabel(t, 'platformOrganizations.billingStatus', value) ?? value) : '—';
}

function tenantColumns(t: Translate): DataTableColumn<TenantRow>[] {
  const label = (key: string) => t(`platformTenants.columns.${key}`);
  return [
    {
      key: 'name',
      label: label('name'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <bdi>{row.name}</bdi>,
    },
    {
      key: 'lifecycle_status',
      label: label('status'),
      sortable: true,
      filterable: true,
      searchText: (row) => t(`platformTenants.status.${row.lifecycle_status}`),
      render: (_raw, row) => <TenantStatusChip status={row.lifecycle_status} />,
    },
    {
      key: 'health',
      label: label('health'),
      sortable: true,
      filterable: true,
      searchText: (row) => t(`platformTenants.health.${row.health}`),
      render: (_raw, row) => (
        <Chip size="xs" kind={HEALTH_KIND[row.health]} label={t(`platformTenants.health.${row.health}`)} />
      ),
    },
    {
      key: 'billing_status',
      label: label('billing'),
      sortable: true,
      filterable: true,
      searchText: (row) => billingLabel(row.billing_status, t),
      render: (_raw, row) =>
        row.billing_status ? (
          <Chip
            size="xs"
            kind={BILLING_KIND[row.billing_status] ?? 'neutral'}
            label={billingLabel(row.billing_status, t)}
          />
        ) : (
          '—'
        ),
    },
    { key: 'active_users', label: label('users'), type: 'number', align: 'right', sortable: true },
    { key: 'shipments_30d', label: label('shipments'), type: 'number', align: 'right', sortable: true },
    { key: 'last_activity_at', label: label('lastActivity'), format: 'datetime', sortable: true },
    { key: 'failed_work', label: label('failed'), type: 'number', align: 'right', sortable: true },
  ];
}

function sessionColumns(t: Translate, when: (value: string) => string): DataTableColumn<SupportSession>[] {
  const label = (key: string) => t(`platformTenants.columns.${key}`);
  return [
    {
      key: 'organization_name',
      label: label('name'),
      sortable: true,
      filterable: true,
      render: (raw) => <bdi>{String(raw)}</bdi>,
    },
    {
      key: 'staff_name',
      label: label('staff'),
      sortable: true,
      filterable: true,
      render: (raw) => <bdi>{String(raw ?? '—')}</bdi>,
    },
    { key: 'reason', label: label('reason'), filterable: true, render: (raw) => <bdi>{String(raw)}</bdi> },
    {
      key: 'status',
      label: label('status'),
      sortable: true,
      filterable: true,
      searchText: (row) => t(`platformTenants.session.${row.status}`),
      render: (_raw, row) => <SessionStatusChip status={row.status} />,
    },
    {
      key: 'allow_changes',
      label: label('access'),
      sortable: true,
      filterable: true,
      searchText: (row) => t(`platformTenants.access.${row.allow_changes ? 'changes' : 'view'}`),
      render: (raw) => t(`platformTenants.access.${raw ? 'changes' : 'view'}`),
    },
    { key: 'started_at', label: label('started'), format: 'datetime', sortable: true },
    {
      key: 'expires_at',
      label: label('ends'),
      sortable: true,
      render: (_raw, row) => <bdi>{when(row.ended_at ?? row.expires_at)}</bdi>,
    },
    {
      key: 'can_end',
      label: t('platformTenants.end'),
      render: (_raw, row) => <EndSessionButton session={row} />,
    },
  ];
}

function SupportForm({
  tenant,
  maxMinutes,
  onClose,
}: {
  tenant: TenantRow;
  maxMinutes: number;
  onClose: () => void;
}) {
  const { t, tCount } = useI18n();
  // The policy's own limit is always offered, also when it lies between two steps.
  const durations = [...DURATIONS.filter((value) => value < maxMinutes), maxMinutes];
  const [minutes, setMinutes] = useState(Math.min(60, maxMinutes));
  const [allowChanges, setAllowChanges] = useState(false);
  const start = useSupportAccessStart();
  const refreshScope = useScopeRefresh();
  const go = useConsoleNavigator();
  return (
    <ReasonForm
      action="support_access"
      explain={t('platformTenants.explain.support_access')}
      extra={
        <>
          <div className="field">
            <label className="field__label" htmlFor="support-minutes">
              {t('platformTenants.form.duration')}
            </label>
            <select
              id="support-minutes"
              value={minutes}
              onChange={(event) => setMinutes(Number(event.target.value))}
            >
              {durations.map((value) => (
                <option key={value} value={value}>
                  {tCount('platformTenants.form.minutes', value)}
                </option>
              ))}
            </select>
          </div>
          <label className="tenant-check">
            <input
              type="checkbox"
              checked={allowChanges}
              onChange={(event) => setAllowChanges(event.target.checked)}
            />
            {t('platformTenants.form.allowChanges')}
          </label>
        </>
      }
      onCancel={onClose}
      onSubmit={async (reason) => {
        await start.mutateAsync({ organization_id: tenant.id, reason, minutes, allow_changes: allowChanges });
        onClose();
        await refreshScope();
        go('/');
      }}
    />
  );
}

function LifecycleForm({
  tenant,
  action,
  onClose,
}: {
  tenant: TenantRow;
  action: TenantAction;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const change = useTenantLifecycleChange();
  return (
    <ReasonForm
      action={action}
      explain={t(`platformTenants.explain.${action}`)}
      pendingText={action === 'erase' ? t('platformTenants.form.erasing') : undefined}
      failedText={action === 'erase' ? t('platformTenants.form.eraseFailed') : undefined}
      confirmName={NEEDS_NAME.has(action) ? tenant.name : undefined}
      onCancel={onClose}
      onSubmit={async (reason, confirmName) => {
        await change.mutateAsync({
          organization_id: tenant.id,
          action,
          reason,
          ...(confirmName === undefined ? {} : { confirm_name: confirmName }),
        });
        pushToast(fill(t(`platformTenants.done.${action}`), { name: tenant.name }), 'good');
        onClose();
      }}
    />
  );
}

function TenantPanel({
  id,
  onAction,
}: {
  id: string;
  onAction: (action: PanelAction, detail: TenantDetail) => void;
}) {
  const { t, fmtNumber, fmtDateTime } = useI18n();
  const detail = usePlatformTenantDetail(id);
  if (detail.isLoading) return <StateView kind="loading" />;
  if (detail.isError || !detail.data) {
    return (
      <StateView
        kind="error"
        title={t('platformTenants.detailFailed')}
        onRetry={() => void detail.refetch()}
      />
    );
  }
  const { tenant, allowed_actions: allowed, history, sessions, admins } = detail.data;
  const panel = (key: string) => t(`platformTenants.panel.${key}`);
  const column = (key: string) => t(`platformTenants.columns.${key}`);
  const date = (value: string | null) => <bdi>{value ? fmtDateTime(value) : '—'}</bdi>;
  const problems = (
    [
      ['exceptions', tenant.open_exceptions],
      ['webhooks', tenant.failed_webhooks_7d],
      ['runs', tenant.failed_runs_7d],
    ] as const
  ).filter(([, count]) => count > 0);
  return (
    <div data-testid="tenant-panel">
      <div className="tenant-actions">
        <TenantStatusChip status={tenant.lifecycle_status} />
        {tenant.lifecycle_reason ? <bdi>{tenant.lifecycle_reason}</bdi> : null}
      </div>
      {tenant.is_own_organization ? <p className="tenant-note">{panel('ownOrganization')}</p> : null}
      <div className="tenant-actions">
        {ACTIONS.filter((action) => allowed.includes(action)).map((action) => (
          <Button
            key={action}
            size="sm"
            label={t(`platformTenants.action.${action}`)}
            kind={
              action === 'support_access'
                ? 'primary'
                : action === 'erase' || action === 'close'
                  ? 'danger'
                  : undefined
            }
            onClick={() => onAction(action, detail.data)}
          />
        ))}
      </div>
      <PanelSection title={panel('usage')}>
        <ToolFacts
          rows={[
            ...(tenant.closure_scheduled_for
              ? [[panel('closes'), date(tenant.closure_scheduled_for)] as [string, ReactNode]]
              : []),
            [column('users'), fmtNumber(tenant.active_users)],
            [column('shipments'), fmtNumber(tenant.shipments_30d)],
            [panel('previous'), fmtNumber(tenant.shipments_prev_30d)],
            [column('lastActivity'), date(tenant.last_activity_at)],
            [column('billing'), billingLabel(tenant.billing_status, t)],
            [panel('created'), date(tenant.created_at)],
          ]}
        />
      </PanelSection>
      <PanelSection title={panel('attention')}>
        {problems.length ? (
          <ToolFacts rows={problems.map(([key, count]) => [panel(key), fmtNumber(count)])} />
        ) : (
          <p className="tenant-note">{panel('nothing')}</p>
        )}
      </PanelSection>
      <PanelSection title={panel('history')}>
        {history.length ? (
          <ul className="tenant-list">
            {history.map((entry) => (
              <li key={entry.id}>
                <div className="tenant-list__text">
                  <span>{t(`platformTenants.action.${entry.action}`, entry.action)}</span>
                  {entry.reason ? <bdi>{entry.reason}</bdi> : null}
                  <span className="tenant-note">
                    <bdi>{fmtDateTime(entry.at)}</bdi> · <bdi>{entry.actor_name ?? '—'}</bdi>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="tenant-note">{panel('noHistory')}</p>
        )}
      </PanelSection>
      <PanelSection title={panel('support')}>
        <SessionList sessions={sessions} emptyText={t('platformTenants.noSessions')} />
      </PanelSection>
      {admins.length ? (
        <PanelSection title={panel('admins')}>
          <ul className="tenant-list">
            {admins.map((admin) => (
              <li key={`${admin.email}-${admin.name}`}>
                <div className="tenant-list__text">
                  <bdi>{admin.name ?? '—'}</bdi>
                  <bdi className="tenant-note">{admin.email ?? '—'}</bdi>
                </div>
              </li>
            ))}
          </ul>
        </PanelSection>
      ) : null}
    </div>
  );
}

function SupportTab() {
  const { t, fmtDateTime } = useI18n();
  const query = useSupportSessions(true);
  const columns = useMemo(() => sessionColumns(t, fmtDateTime), [t, fmtDateTime]);
  if (query.isLoading) return <StateView kind="loading" />;
  if (query.isError) {
    return (
      <StateView
        kind="error"
        title={t('platformTenants.sessionsFailed')}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <DataTable<SupportSession>
      viewKey="platform.support-sessions"
      columns={columns}
      rows={query.data?.sessions ?? []}
      allowSelection={false}
      emptyText={t('platformTenants.noSessions')}
    />
  );
}

export function TenantsModule() {
  const { t, fmtNumber } = useI18n();
  const { isPlatformUser } = useIdentity();
  const canRead = useCapability(CAP.ORGANIZATIONS_READ);
  const allowed = canRead && isPlatformUser();
  const [tab, setTab] = useState<Tab>('tenants');
  const [group, setGroup] = useState<TenantGroup>('total');
  const [typed, setTyped] = useState('');
  const [filters, setFilters] = useState<
    Pick<TenantDirectoryQuery, 'search' | 'lifecycle_status' | 'billing_status'>
  >({});
  const [cursors, setCursors] = useState<TenantDirectoryCursor[]>([]);
  useEffect(() => {
    if (typed.trim() === (filters.search ?? '')) return;
    const timer = setTimeout(() => {
      setFilters((previous) => ({ ...previous, search: typed.trim() }));
      setCursors([]);
    }, 300);
    return () => clearTimeout(timer);
  }, [typed, filters.search]);
  const { query, counts } = usePlatformTenants(
    { ...filters, group },
    cursors.at(-1) ?? null,
    allowed && tab === 'tenants',
  );
  const next = query.data?.next_cursor;
  const drawer = useDrawer();
  const modal = useModal();
  const columns = useMemo(() => tenantColumns(t), [t]);
  const rows = useMemo(
    () =>
      (query.data?.tenants ?? []).map((row) => ({
        ...row,
        failed_work: row.failed_webhooks_7d + row.failed_runs_7d,
      })),
    [query.data],
  );

  const openAction = (action: PanelAction, { tenant, support_session_max_minutes }: TenantDetail) => {
    const onClose = () => modal.close();
    modal.open({
      title: `${t(`platformTenants.action.${action}`)} · ${tenant.name}`,
      body:
        action === 'support_access' ? (
          <SupportForm tenant={tenant} maxMinutes={support_session_max_minutes} onClose={onClose} />
        ) : (
          <LifecycleForm tenant={tenant} action={action} onClose={onClose} />
        ),
    });
  };

  return (
    <div className="page page--split-table" data-testid="tenants-page">
      <PageHeader
        eyebrow={t('platformTenants.eyebrow')}
        titleAccent={t('platformTenants.title')}
        titlePlain=""
      />
      {!allowed ? (
        <StateView
          kind="denied"
          capability={canRead ? undefined : CAP.ORGANIZATIONS_READ}
          hint={t('platformTenants.platformOnly')}
        />
      ) : (
        <>
          <ModuleTabs<Tab>
            idPrefix="tenants"
            label={t('platformTenants.title')}
            active={tab}
            onChange={setTab}
            tabs={[
              { key: 'tenants', label: t('platformTenants.tabs.tenants') },
              { key: 'support', label: t('platformTenants.tabs.support') },
            ]}
          />
          <ModuleTabPanel idPrefix="tenants" active={tab}>
            {tab === 'support' ? (
              <SupportTab />
            ) : (
              <>
                <div
                  className="kpi-strip kpi-strip--compact"
                  role="group"
                  aria-label={t('platformTenants.kpi.group')}
                >
                  {GROUP_KEYS.map((key) => (
                    <KPICard
                      key={key}
                      label={t(`platformTenants.kpi.${key}`)}
                      value={counts ? fmtNumber(counts[key]) : '—'}
                      tone={GROUPS[key]}
                      pressed={group === key}
                      onToggle={() => {
                        setGroup(group === key ? 'total' : key);
                        setCursors([]);
                      }}
                    />
                  ))}
                </div>
                <div className="view-bar">
                  <div className="field" style={{ marginBottom: 0 }}>
                    <select
                      aria-label={t('platformTenants.columns.status')}
                      value={filters.lifecycle_status ?? ''}
                      onChange={({ target }) => {
                        setFilters({
                          ...filters,
                          lifecycle_status: TENANT_STATUSES.find((key) => key === target.value),
                        });
                        setCursors([]);
                      }}
                    >
                      <option value="">{t('platformTenants.allStatuses')}</option>
                      {TENANT_STATUSES.map((key) => (
                        <option key={key} value={key}>
                          {t(`platformTenants.status.${key}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field" style={{ marginBottom: 0 }}>
                    <select
                      aria-label={t('platformTenants.columns.billing')}
                      value={filters.billing_status ?? ''}
                      onChange={({ target }) => {
                        setFilters({ ...filters, billing_status: target.value || undefined });
                        setCursors([]);
                      }}
                    >
                      <option value="">{t('platformTenants.allBilling')}</option>
                      {Object.keys(BILLING_KIND).map((key) => (
                        <option key={key} value={key}>
                          {billingLabel(key, t)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="view-bar__spacer" />
                  <nav className="view-bar__group" aria-label={t('platformRecords.pages')}>
                    <span role="status">
                      {query.isSuccess
                        ? fill(t('platformTenants.page'), { page: fmtNumber(cursors.length + 1) })
                        : null}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t('platformRecords.previousPage')}
                      disabled={!cursors.length}
                      onClick={() => setCursors(cursors.slice(0, -1))}
                    >
                      <Icon name="chevL" size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t('platformRecords.nextPage')}
                      disabled={!next}
                      onClick={() => next && setCursors([...cursors, next])}
                    >
                      <Icon name="chevR" size={14} />
                    </button>
                  </nav>
                </div>
                <DataTable<TenantRow>
                  viewKey="platform.tenants"
                  columns={columns}
                  rows={query.isError ? [] : rows}
                  serverSearch={{
                    label: t('shell.tenantPicker.search'),
                    value: typed,
                    onChange: setTyped,
                    maxLength: 200,
                    state: query.isPending ? (
                      <StateView kind="loading" />
                    ) : query.isError ? (
                      <StateView
                        kind="error"
                        title={t('platformTenants.loadFailed')}
                        onRetry={() => void query.refetch()}
                      />
                    ) : null,
                  }}
                  allowSelection={false}
                  emptyText={t(
                    group !== 'total' || filters.search || filters.lifecycle_status || filters.billing_status
                      ? 'platformTenants.noMatch'
                      : 'platformTenants.empty',
                  )}
                  onRowClick={(row) =>
                    drawer.open({
                      title: <bdi>{row.name}</bdi>,
                      body: <TenantPanel id={row.id} onAction={openAction} />,
                    })
                  }
                />
              </>
            )}
          </ModuleTabPanel>
        </>
      )}
      {drawer.node}
      {modal.node}
    </div>
  );
}
