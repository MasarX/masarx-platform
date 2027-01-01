// dashboard.tsx — TS/React port of demo-v2/assets/js/modules/dashboard.js
//
// Configurable, multi-view dashboard. Toolbar exposes view switcher / time
// range / refresh interval / freshness / edit mode / add widget. Body is a
// 12-column responsive grid of widgets in S/M/L/XL sizes.
//
// Widget kinds (parity with demo): kpi_strip · queue · activity_feed ·
// status_grid · counter_board · scope_card · commands · planning_os.

import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useScopedSearch } from '@/hooks/useScopedSearch';
import { getSupabaseClient } from '@/lib/supabase';
import { visibleWorkQueues, loadDashboardWork } from '@masarx/ui/dashboard-work';
import { DashboardWorkList } from '@masarx/ui/dashboard-work-list';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { ScopePill } from '@/components/ScopePill';
import { PageHeader } from '@/components/PageHeader';
import { DataTable } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { MAX_WORK_COUNT_TILES, normalizeWorkResourceKey, selectWorkCountTiles } from '@masarx/ui/work-count-tiles';
import { canAccessNavItem, loadNavigation } from '@/shell/navigation';
import {
  useDashboardPeriodFigures,
  useDashboardWorkCounts,
  useTasks,
  useResourceList,
  useDecisionLog,
  useAuditLog,
  useExecutionCards,
  useCodSummary,
  useResolveSettings,
} from '@/lib/queries';
import { pollWhileVisible } from '@/hooks/pollWhileVisible';
import { usePalette } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import { useIdentity, useCapability } from '@/lib/identity';
import { englishT, fill, HOUR_MINUTE, useI18n } from '@/lib/i18n';
import type { Locale } from '@/lib/i18n-catalog';
import { catalogLabel, decisionResourceLabel } from '@/lib/decision-labels';
import { formatDecisionCategory } from '@/shell/Statusbar';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';
import * as api from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import { SEED_MODE_ENABLED } from '@/lib/seed-loader';
import { asNonEmptyString } from '@/lib/data-source/shared';
import { CAP, formatCapabilityRequirement, formatCapabilityTitle } from '@/lib/capabilities';
import { serviceLabel } from './operate/recovery-labels';
import { isShipmentRisk } from './operate/shipment-risk';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { widgetSpans, type WidgetSize } from './dashboard-layout';
import { ActivationChecklist } from './activation-checklist';
import { PeriodFigureCards } from './period-figures';
import { UpgradeNoticesPanel } from './upgrade-notices';
import './dashboard.css';

type WidgetKind =
  | 'kpi_strip'
  | 'queue'
  | 'activity_feed'
  | 'status_grid'
  | 'counter_board'
  | 'scope_card'
  | 'commands'
  | 'planning_os';

interface Widget {
  id: string;
  kind: WidgetKind;
  size: WidgetSize;
  config?: Record<string, unknown>;
}

type Translate = (path: string, fallback?: string) => string;

interface View {
  id: string;
  /** Only views saved before the catalog labels existed carry a stored label. */
  label?: string;
  icon: string;
  widgets: Widget[];
}

const VIEWS_KEY = 'console-v2.dashboard.views';
const ACTIVE_VIEW_KEY = 'console-v2.dashboard.active';

const DEFAULT_VIEWS: Record<string, View> = {
  my_day: {
    id: 'my_day',
    icon: 'user',
    widgets: [
      { id: 'w1', kind: 'kpi_strip', size: 'xl' },
      { id: 'w2', kind: 'queue', size: 'l', config: { resource: 'tasks', filter: 'mine', limit: 6 } },
      { id: 'w3', kind: 'activity_feed', size: 'm', config: { source: 'decision_log', limit: 10 } },
      { id: 'w4', kind: 'commands', size: 'm', config: { limit: 5 } },
    ],
  },
  ops_focus: {
    id: 'ops_focus',
    icon: 'truck',
    widgets: [
      { id: 'w1', kind: 'kpi_strip', size: 'xl' },
      { id: 'w2', kind: 'queue', size: 'l', config: { resource: 'shipments', filter: 'at_risk', limit: 8 } },
      { id: 'w3', kind: 'queue', size: 'l', config: { resource: 'tasks', filter: 'ndr', limit: 6 } },
      { id: 'w4', kind: 'counter_board', size: 'm', config: { source: 'route_runs' } },
      { id: 'w5', kind: 'status_grid', size: 'm', config: { source: 'integration_health' } },
    ],
  },
  finance_focus: {
    id: 'finance_focus',
    icon: 'bolt',
    widgets: [
      { id: 'w1', kind: 'kpi_strip', size: 'xl', config: { domain: 'finance' } },
      { id: 'w2', kind: 'queue', size: 'l', config: { resource: 'settlement_batches', limit: 6 } },
      { id: 'w3', kind: 'counter_board', size: 'm', config: { source: 'cod' } },
      { id: 'w4', kind: 'activity_feed', size: 'm', config: { source: 'audit_log', limit: 8 } },
    ],
  },
  integration_health: {
    id: 'integration_health',
    icon: 'cloud',
    widgets: [
      { id: 'w1', kind: 'status_grid', size: 'xl', config: { source: 'integration_health' } },
      { id: 'w2', kind: 'queue', size: 'l', config: { resource: 'integration_plugins', limit: 7 } },
      { id: 'w3', kind: 'activity_feed', size: 'm', config: { source: 'webhook_inbox', limit: 8 } },
      { id: 'w4', kind: 'scope_card', size: 'm', config: { category: 'webhook_ingest_policy' } },
    ],
  },
};

// Labels live in the catalog under dashboard.range.<id> and dashboard.refresh.<id>.
const TIME_RANGES = { '15m': 15, '1h': 60, '24h': 1_440, '7d': 10_080, '30d': 43_200 } as const;
type TimeRange = keyof typeof TIME_RANGES;

/** Widgets that count or list what happened in the picked period. The others show the current state. */
const PERIOD_WIDGETS: WidgetKind[] = ['kpi_strip', 'activity_feed', 'counter_board'];

const DAY_HOUR_MINUTE: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', ...HOUR_MINUTE };

/** Rows of the last `minutes`. Sample rows have fixed times, so their period ends at the newest one. */
function rowsInPeriod<T extends object>(rows: T[], field: keyof T, minutes: number): T[] {
  const times = rows.map((row) => Date.parse(String(row[field] ?? '')) || 0);
  const from = (SEED_MODE_ENABLED ? Math.max(...times) : Date.now()) - minutes * 60_000;
  return rows.filter((_, index) => times[index]! >= from);
}

const REFRESH_OPTS = [
  { id: 'off', ms: 0 },
  { id: '30s', ms: 30_000 },
  { id: '1m', ms: 60_000 },
  { id: '5m', ms: 300_000 },
] as const;

function loadViews(): Record<string, View> {
  try {
    const v = JSON.parse(localStorage.getItem(VIEWS_KEY) || 'null');
    if (v && Object.keys(v).length) return v as Record<string, View>;
  } catch {
    /* noop */
  }
  return JSON.parse(JSON.stringify(DEFAULT_VIEWS));
}
function saveViews(views: Record<string, View>): void {
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(views));
  } catch {
    /* noop */
  }
}
function loadActive(): string | null {
  try {
    return localStorage.getItem(ACTIVE_VIEW_KEY);
  } catch {
    return null;
  }
}
function saveActive(id: string): void {
  try {
    localStorage.setItem(ACTIVE_VIEW_KEY, id);
  } catch {
    /* noop */
  }
}

export function DashboardModule() {
  const { scope } = useIdentity();
  const palette = usePalette();
  const queryClient = useQueryClient();
  const { t, fmtTime } = useI18n();
  const viewLabel = (v: View) => t(`dashboard.views.${v.id}`, v.label ?? v.id);

  const [views, setViews] = useState<Record<string, View>>(() => loadViews());
  const [activeViewId, setActiveViewId] = useState<string>(() => loadActive() || 'my_day');
  const [timeRange, setTimeRange] = useState<TimeRange>('24h');
  const [refresh, setRefresh] = useState<string>('off');
  const [editMode, setEditMode] = useState<boolean>(false);
  const [freshness, setFreshness] = useState<number>(() => Date.now());

  const view = views[activeViewId] || Object.values(views)[0]!;

  // Refresh interval timer
  useEffect(() => {
    const opt = REFRESH_OPTS.find((r) => r.id === refresh);
    if (!opt || !opt.ms) return undefined;
    // The time shown is the time the numbers were read again, not just a clock.
    return pollWhileVisible(() => {
      void queryClient.refetchQueries({ type: 'active' }).then(() => setFreshness(Date.now()));
    }, opt.ms);
  }, [refresh, queryClient]);

  function persistViews(next: Record<string, View>) {
    setViews(next);
    saveViews(next);
  }

  function pickView(id: string) {
    setActiveViewId(id);
    saveActive(id);
  }

  // ---------- Toolbar menus ----------
  function resetViews() {
    persistViews(JSON.parse(JSON.stringify(DEFAULT_VIEWS)) as Record<string, View>);
    pushToast(t('dashboard.menu.resetDone'), 'good');
  }
  function openTimeRange() {
    palette.open({
      placeholder: t('dashboard.menu.timeRange'),
      items: (Object.keys(TIME_RANGES) as TimeRange[]).map((r) => ({
        label: t(`dashboard.range.${r}`),
        key: r,
        section: t('dashboard.toolbar.range'),
        onPick: () => setTimeRange(r),
      })),
      onPick: (it) => it.onPick?.(),
    });
  }
  function openRefreshMenu() {
    palette.open({
      placeholder: t('dashboard.menu.autoRefresh'),
      items: REFRESH_OPTS.map((r) => ({
        label: t(`dashboard.refresh.${r.id}`),
        key: r.id,
        section: t('dashboard.toolbar.autoRefresh'),
        onPick: () => setRefresh(r.id),
      })),
      onPick: (it) => it.onPick?.(),
    });
  }
  function openAddWidget() {
    const KINDS: Array<{ kind: WidgetKind; icon: string }> = [
      { kind: 'kpi_strip', icon: 'dashboard' },
      { kind: 'queue', icon: 'list' },
      { kind: 'activity_feed', icon: 'trace' },
      { kind: 'status_grid', icon: 'cloud' },
      { kind: 'counter_board', icon: 'grid' },
      { kind: 'scope_card', icon: 'layers' },
      { kind: 'commands', icon: 'cmd' },
      { kind: 'planning_os', icon: 'kanban' },
    ];
    palette.open({
      placeholder: t('dashboard.menu.addWidget'),
      items: KINDS.map((k) => ({
        label: t(`dashboard.widgetKind.${k.kind}`),
        key: k.kind,
        section: t('dashboard.menu.widgetTypes'),
        onPick: () => {
          const next = { ...views };
          const cur = next[activeViewId] ?? view;
          next[activeViewId] = {
            ...cur,
            widgets: [...cur.widgets, { id: 'w_' + Date.now(), kind: k.kind, size: 'm', config: {} }],
          };
          persistViews(next);
          pushToast(fill(t('dashboard.menu.added'), { name: t(`dashboard.widgetKind.${k.kind}`) }), 'good');
        },
      })),
      onPick: (it) => it.onPick?.(),
    });
  }

  function moveWidget(widgetId: string, dir: -1 | 1) {
    const cur = views[activeViewId];
    if (!cur) return;
    const i = cur.widgets.findIndex((w) => w.id === widgetId);
    if (i < 0) return;
    const j = i + dir;
    if (j < 0 || j >= cur.widgets.length) return;
    const widgets = cur.widgets.slice();
    const [a, b] = [widgets[i]!, widgets[j]!];
    widgets[i] = b;
    widgets[j] = a;
    persistViews({ ...views, [cur.id]: { ...cur, widgets } });
  }
  function removeWidget(widgetId: string) {
    const cur = views[activeViewId];
    if (!cur) return;
    persistViews({ ...views, [cur.id]: { ...cur, widgets: cur.widgets.filter((w) => w.id !== widgetId) } });
    pushToast(t('dashboard.menu.removed'), 'info');
  }
  function cycleWidgetSize(widgetId: string) {
    const sizes: WidgetSize[] = ['s', 'm', 'l', 'xl'];
    const cur = views[activeViewId];
    if (!cur) return;
    persistViews({
      ...views,
      [cur.id]: {
        ...cur,
        widgets: cur.widgets.map((w) => {
          if (w.id !== widgetId) return w;
          const idx = sizes.indexOf(w.size || 'm');
          return { ...w, size: sizes[(idx + 1) % sizes.length]! };
        }),
      },
    });
  }

  const spans = widgetSpans(view.widgets.map((w) => w.size));

  const pills: ReactNode[] = [<ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />];

  return (
    <div className="page">
      <PageHeader
        moduleKey="dashboard"
        pills={pills}
        actions={
          editMode
            ? [
                <Button key="reset" label={t('dashboard.menu.reset')} kind="ghost" onClick={resetViews} />,
                <Button key="add" label={t('dashboard.toolbar.addWidget')} iconName="plus" onClick={openAddWidget} />,
                <Button key="done" label={t('dashboard.toolbar.done')} iconName="check" kind="primary" onClick={() => setEditMode(false)} />,
              ]
            : [
                <Button
                  key="palette"
                  // The shortcut keeps its typing order in RTL (#2599).
                  label={<>{t('dashboard.toolbar.openPalette')}{' · '}<bdi dir="ltr">⌘K</bdi></>}
                  iconName="cmd"
                  kind="ghost"
                  onClick={() => document.getElementById('cmd-trigger')?.click()}
                />,
                <Button key="edit" label={t('dashboard.toolbar.customize')} iconName="dashboard" onClick={() => setEditMode(true)} />,
              ]
        }
      />

      <ActivationChecklist />
      <div className="dash-work"><WorkCountsStrip /></div>
      <UpgradeNoticesPanel />

      {/* Toolbar */}
      <div className="dash-toolbar">
        <div className="dash-toolbar__group dash-toolbar__tabs" role="group" aria-label={t('dashboard.toolbar.switchView')}>
          {Object.values(views).map((v) => (
            <button
              key={v.id}
              className={`dash-tab ${v.id === view.id ? 'is-active' : ''}`}
              aria-pressed={v.id === view.id}
              onClick={() => pickView(v.id)}
              type="button"
            >
              {viewLabel(v)}
            </button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <div className="dash-toolbar__group">
          <button className="btn btn--sm btn--ghost" type="button" onClick={openTimeRange} title={t('dashboard.toolbar.timeRange')}>
            <Icon name="history" size={12} />
            <span>{t(`dashboard.range.${timeRange}`, t('dashboard.toolbar.range'))}</span>
          </button>
          <button className="btn btn--sm btn--ghost" type="button" onClick={openRefreshMenu} title={t('dashboard.toolbar.autoRefresh')}>
            <Icon name="refresh" size={12} />
            <span>{t('dashboard.toolbar.refresh')} <bdi>{t(`dashboard.refresh.${refresh}`, t('dashboard.refresh.off'))}</bdi></span>
          </button>
          <span className="mono dash-toolbar__asof">
            {fill(t('dashboard.toolbar.asOf'), {
              time: fmtTime(freshness),
            })}
          </span>
        </div>
      </div>

      {/* Grid */}
      <div className={`dash-grid ${editMode ? 'is-edit' : ''}`}>
        {view.widgets.map((w, index) => (
          <WidgetCard
            key={w.id}
            widget={w}
            span={spans[index]!}
            isFirst={index === 0}
            isLast={index === view.widgets.length - 1}
            editMode={editMode}
            onCycleSize={() => cycleWidgetSize(w.id)}
            onMoveUp={() => moveWidget(w.id, -1)}
            onMoveDown={() => moveWidget(w.id, 1)}
            onRemove={() => removeWidget(w.id)}
            onConfigure={() => {
              const sizes: WidgetSize[] = ['s', 'm', 'l', 'xl'];
              palette.open({
                placeholder: t('dashboard.menu.widgetConfig'),
                items: sizes.map((s) => ({
                  label: fill(t('dashboard.menu.size'), { size: s.toUpperCase() }),
                  key: s,
                  section: t('dashboard.menu.sizeSection'),
                  onPick: () => {
                    persistViews({
                      ...views,
                      [view.id]: {
                        ...view,
                        widgets: view.widgets.map((ww) => (ww.id === w.id ? { ...ww, size: s } : ww)),
                      },
                    });
                  },
                })),
                onPick: (it) => it.onPick?.(),
              });
            }}
            range={timeRange}
          />
        ))}
      </div>

      {palette.node}
    </div>
  );
}

// ---------- Home work counts (#2322) ----------

// Both dashboards resolve the same queues before considering generic list totals.
export function WorkCountsStrip() {
  const { t, locale, fmtNumber } = useI18n();
  const search = useScopedSearch();
  const go = useConsoleNavigator();
  const identity = useIdentity();
  const pages = useMemo(
    () =>
      loadNavigation()
        .groups.flatMap((group) => group.items)
        .filter((item) => {
          if (!canAccessNavItem(item, identity)) return false;
          // Legacy links can name a different capability from the V2 destination.
          const path = item.routePath.split(/[?#]/, 1)[0];
          if (path === '/operate/pickups') return identity.hasCapability(CAP.PICKUPS_READ);
          if (path === '/operate/exceptions') return identity.hasCapability(CAP.SHIPMENTS_READ);
          return true;
        }),
    [identity],
  );
  const client = getSupabaseClient();
  const scope = { type: identity.currentScopeType(), id: identity.currentScopeId(), tenant: identity.scope.tenant?.id };
  const registry = objectRecord(api.getReadRegistry());
  const readable = (key: string) => {
    const resource = objectRecord(registry[key]);
    const capability = asNonEmptyString(resource.capability_read);
    if (!capability || !identity.hasCapability(capability)) return null;
    const scopes = resource.read_scope_types;
    if (scopes !== undefined && (!Array.isArray(scopes) || !scopes.includes(scope.type))) return null;
    return { filters: resource.filters, capability_read: capability };
  };
  const queues = client ? visibleWorkQueues(
    pages.map(page => ({ path: page.routePath, resourceKey: page.resourceKey })), readable, scope,
  ) : [];
  const filtered = useQuery({
    queryKey: ['dashboard_work', identity.user.id, identity.currentTenantId(), scope, queues, search],
    enabled: Boolean(client && queues.length),
    queryFn: async () => {
      if (!client) return null;
      const readTimeZone = async () => {
        if (scope.type === 'platform') {
          const { data, error } = await client.rpc('resolve_console_settings_v1', {
            p_category: 'tenant_default_timezone', p_context: { organization_id: scope.tenant },
          });
          return error ? null : data?.[0]?.value?.iana;
        }
        const { data, error } = await client.rpc('ui_me_v1');
        return error ? null : data?.timezone;
      };
      return loadDashboardWork(client, queues, { ...scope, readTimeZone }, search);
    },
  });
  const keys = new Set<string>();
  if (!queues.length) {
    for (const { resourceKey } of pages) {
      if (resourceKey && readable(resourceKey)) keys.add(resourceKey);
      if (keys.size === MAX_WORK_COUNT_TILES) break;
    }
  }
  const { data, isLoading } = useDashboardWorkCounts([...keys]);
  if (filtered.isLoading || (keys.size > 0 && isLoading)) return null;
  const work = filtered.data;
  const workLabel = (key: string) => t(`dashboard.work.${key}`);
  const list = work
    ? <DashboardWorkList work={work} label={workLabel} home="/" locale={locale} />
    : filtered.isError ? <p role="status">{workLabel('unavailable')}</p> : null;
  const pageLabel = (page: { routePath: string; label: string }) => {
    const pathname = page.routePath.split(/[?#]/, 1)[0] || '/';
    return t(`routes.titles.${pathname}`, page.label);
  };
  const totals = new Map((data ?? []).map((metric) => [normalizeWorkResourceKey(metric.resource), metric.total]));
  const tiles = selectWorkCountTiles(
    work ? work.counts.map(row => ({ ...row, href: '/' + row.href, label: workLabel(row.key) })) : pages.map((page) => ({
      key: page.resourceKey ?? '',
      label: pageLabel(page),
      href: page.routePath,
      count: page.resourceKey ? totals.get(page.resourceKey) : null,
    })),
  );
  const open = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    go(href);
  };
  if (tiles.length === 0 && list) return <div data-testid="dashboard-work-view-only">{list}</div>;
  if (tiles.length === 0) {
    const first = pages.find((page) => page.routePath && page.routePath !== '/');
    return (
      <p className="state__hint" data-testid="dashboard-work-view-only" style={{ maxWidth: '100%', padding: '12px 16px' }}>
        {t('dashboard.work.noCounts')}
        {first ? (
          <>
            {' '}
            <a href={first.routePath} onClick={(event) => open(event, first.routePath)}>
              {fill(t('dashboard.work.open'), { page: pageLabel(first) })}
            </a>
          </>
        ) : null}
      </p>
    );
  }
  return (
    <>
      {list}
      <section aria-label={t('dashboard.work.title')} className="counter-board dashboard-work" data-testid="dashboard-work-counts">
        {tiles.map((tile) => (
          <a
            key={tile.key}
            href={tile.href}
            className="counter"
            style={{ color: 'inherit', textDecoration: 'none' }}
            onClick={(event) => open(event, tile.href)}
          >
            <div className="counter__value"><bdi>{fmtNumber(tile.count)}</bdi></div>
            <div className="counter__label">{tile.label}</div>
          </a>
        ))}
      </section>
    </>
  );
}

// ---------- Widget shell + content router ----------

interface WidgetCardProps {
  widget: Widget;
  /** Columns this widget takes, so its row is full. */
  span: { wide: number; narrow: number };
  isFirst: boolean;
  isLast: boolean;
  editMode: boolean;
  onCycleSize: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onConfigure: () => void;
  onRemove: () => void;
  range: TimeRange;
}

function WidgetCard({
  widget,
  span,
  isFirst,
  isLast,
  editMode,
  onCycleSize,
  onMoveUp,
  onMoveDown,
  onConfigure,
  onRemove,
  range,
}: WidgetCardProps) {
  const { t } = useI18n();
  const title = widgetTitle(widget, t);
  const go = useConsoleNavigator();
  const all = widget.kind === 'queue' ? QUEUE_PAGES[String(widget.config?.resource ?? '')] : undefined;
  const named = (action: string) => ({ title: t(`dashboard.widget.${action}`), 'aria-label': `${t(`dashboard.widget.${action}`)}: ${title}` });
  return (
    <div
      className={`dash-widget dash-widget--${widget.size || 'm'}`}
      ref={(node) => {
        node?.style.setProperty('--dash-span', String(span.wide));
        node?.style.setProperty('--dash-span-narrow', String(span.narrow));
      }}
    >
      <div className="dash-widget__head">
        <h2 className="eyebrow dash-widget__title">{title}</h2>
        {!editMode && PERIOD_WIDGETS.includes(widget.kind) ? (
          <span className="dash-widget__range">{t(`dashboard.range.${range}`)}</span>
        ) : null}
        {editMode ? (
          <div className="dash-widget__edit-actions">
            <button className="icon-btn" type="button" onClick={onCycleSize} title={t('dashboard.widget.resize')} aria-label={`${(widget.size || 'm').toUpperCase()}. ${t('dashboard.widget.resize')}: ${title}`}>
              {(widget.size || 'm').toUpperCase()}
            </button>
            <button className="icon-btn" type="button" onClick={onMoveUp} disabled={isFirst} {...named('moveUp')}><Icon name="up" size={14} /></button>
            <button className="icon-btn" type="button" onClick={onMoveDown} disabled={isLast} {...named('moveDown')}><Icon name="down" size={14} /></button>
            <button className="icon-btn" type="button" onClick={onConfigure} {...named('configure')}><Icon name="settings" size={14} /></button>
            <button className="icon-btn" type="button" onClick={onRemove} {...named('remove')}><Icon name="close" size={14} /></button>
          </div>
        ) : all ? (
          <a
            className="dash-widget__all"
            href={all}
            aria-label={`${t('dashboard.widget.seeAll')}: ${title}`}
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
              event.preventDefault();
              go(all);
            }}
          >
            {t('dashboard.widget.seeAll')}
          </a>
        ) : null}
      </div>
      <div className="dash-widget__body" tabIndex={0} role="region" aria-label={title}>
        <WidgetBody widget={widget} minutes={TIME_RANGES[range]} />
      </div>
    </div>
  );
}

/** The full page behind each queue widget. */
const QUEUE_PAGES: Record<string, string> = {
  tasks: '/workflows/review-queue',
  shipments: '/operate/shipments',
  settlement_batches: '/finance/settlements',
  integration_plugins: '/integrations/catalog',
};

// Catalog key for a config token; dots would split the lookup path.
const catalogToken = (value: string) => value.replace(/\./g, '_');

function widgetTitle(w: Widget, t: Translate): string {
  const cfg = (w.config ?? {}) as { resource?: string; filter?: string; source?: string; category?: string };
  switch (w.kind) {
    case 'kpi_strip':
      return t('dashboard.widget.kpi');
    case 'queue': {
      const resource = t(`dashboard.resource.${cfg.resource ?? ''}`, t('dashboard.widget.queue'));
      const combined = t(`dashboard.queueTitle.${cfg.resource}_${cfg.filter ?? 'list'}`, '');
      if (combined) return combined;
      const filterKey = cfg.filter ?? 'list';
      const filter = t(`dashboard.filter.${filterKey}`, humanizeKey(cfg.filter));
      return filter ? `${resource} · ${filter}` : resource;
    }
    case 'activity_feed':
      return t(`dashboard.activity.${cfg.source ?? ''}`, t('dashboard.widget.activity'));
    case 'status_grid':
      return t('dashboard.widget.integrationHealth');
    case 'counter_board':
      return cfg.source
        ? fill(t('dashboard.widget.counters'), { name: t(`dashboard.counter.${cfg.source}`, humanizeKey(cfg.source)) })
        : t('dashboard.widget.countersEmpty');
    case 'scope_card':
      return t(`dashboard.settingCategory.${catalogToken(cfg.category ?? '')}`, t('dashboard.widget.settingsPolicy'));
    case 'commands':
      return t('dashboard.widget.commands');
    case 'planning_os':
      return t('dashboard.widget.planningOs');
    default:
      return humanizeKey(w.kind);
  }
}

function WidgetBody({ widget, minutes }: { widget: Widget; minutes: number }) {
  const { t } = useI18n();
  switch (widget.kind) {
    case 'kpi_strip':
      return <KpiStripWidget minutes={minutes} />;
    case 'queue':
      return <QueueWidget config={widget.config ?? {}} />;
    case 'activity_feed':
      return <ActivityFeedWidget config={widget.config ?? {}} minutes={minutes} />;
    case 'status_grid':
      return <StatusGridWidget />;
    case 'counter_board':
      return <CounterBoardWidget config={widget.config ?? {}} minutes={minutes} />;
    case 'scope_card':
      return <ScopeCardWidget config={widget.config ?? {}} />;
    case 'commands':
      return <CommandsWidget config={widget.config ?? {}} />;
    case 'planning_os':
      return <PlanningOsWidget />;
    default:
      return (
        <div className="state__hint" style={{ padding: '12px' }}>{fill(t('dashboard.widget.unknown'), { kind: widget.kind })}</div>
      );
  }
}

// ---------- Widget bodies ----------

interface WidgetRead {
  isLoading: boolean;
  isError: boolean;
  refetch: () => unknown;
}

/**
 * The widget body while its read loads, after it fails (with Retry) or when it has nothing to show;
 * null once there is content. A failed read never looks like an empty one (#2573).
 */
function widgetState(read: WidgetRead, emptyHint?: string): ReactNode {
  if (read.isLoading) return <StateView kind="loading" />;
  if (read.isError) return <StateView kind="error" onRetry={() => void read.refetch()} />;
  if (emptyHint) return <StateView kind="empty" hint={emptyHint} />;
  return null;
}

function KpiStripWidget({ minutes }: { minutes: number }) {
  const { t } = useI18n();
  const { scope } = useIdentity();
  const query = useDashboardPeriodFigures(minutes, scope.tenant?.id);
  const figures = query.data?.figures ?? [];
  const state = widgetState(query, figures.length ? undefined : t('dashboard.widget.noKpis'));
  if (state) return state;
  return (
    <div className="kpi-strip" style={{ borderTop: 'none' }}>
      <PeriodFigureCards figures={figures} />
    </div>
  );
}

/** The kind of task as plain text. A kind the catalog does not know keeps its configured label. */
function taskTypeLabel(value: unknown, t: Translate): string {
  const configured = api.lookupRow('task_type', String(value ?? '')) as { label?: string } | null;
  return catalogLabel(t, 'dashboard.taskType', value) ?? configured?.label ?? humanizeKey(value);
}

function TasksQueueBody({ filter, limit }: { filter: Parameters<typeof useTasks>[0]; limit: number }) {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const query = useTasks(filter);
  const state = widgetState(query);
  if (state) return state;
  const { data } = query;
  return (
    <DataTable
      columns={[
        {
          key: 'id',
          label: t('dashboard.col.task'),
          mono: true,
          sortable: false,
          filterable: false,
          render: (raw, row) =>
            String(
              (row as { reference?: unknown }).reference ??
                (row as { task_id?: unknown }).task_id ??
                raw ??
                '—',
            ),
        },
        { key: 'subject', label: t('dashboard.col.subject'), sortable: false, filterable: false },
        {
          key: 'task_type',
          label: t('dashboard.col.type'),
          sortable: false,
          filterable: false,
          render: (raw) => <span className="state__hint dash-nowrap">{taskTypeLabel(raw, t)}</span>,
        },
        { key: 'status', label: t('dashboard.col.status'), lookup: 'task_status', sortable: false, filterable: false },
        { key: 'sla_due_at', label: t('dashboard.col.due'), format: 'datetime', sortable: false, filterable: false },
      ]}
      rows={(data ?? []).slice(0, limit) as Array<Record<string, unknown>>}
      allowSelection={false}
      onRowClick={(row) => {
        const id = String(row.id ?? '').trim();
        go(id ? `/workflows/review-queue?focus=${encodeURIComponent(id)}` : '/workflows/review-queue');
      }}
    />
  );
}

function ShipmentsQueueBody({ filter, limit }: { filter?: string; limit: number }) {
  const { t, timeZone } = useI18n();
  const go = useConsoleNavigator();
  // The at-risk rows are picked from the page here, so that view needs the whole page.
  const query = useResourceList<Record<string, unknown>>('shipments', filter === 'at_risk' ? undefined : { page_size: limit });
  const state = widgetState(query);
  if (state) return state;
  const { data } = query;
  const rows = data?.rows ?? [];
  // W13-2: derive at-risk via canonical isShipmentRisk() — `risk_flag` was a
  // fictional column on `public.shipments` and is not on the FE row interface.
  // Source of truth: status (failed_attempt) or stalled OFD past promised_delivery_date.
  const filtered = filter === 'at_risk' ? rows.filter((r) => isShipmentRisk(r, timeZone)) : rows;
  return (
      <DataTable
        columns={[
          { key: 'tracking_number', label: t('dashboard.col.tracking'), mono: true, sortable: false, filterable: false },
          {
            key: 'service_type',
            label: t('dashboard.col.service'),
            sortable: false,
            filterable: false,
            render: (raw) => <span className="state__hint dash-nowrap">{serviceLabel(raw, '-', t)}</span>,
          },
          { key: 'destination_city', label: t('dashboard.col.destination'), sortable: false, filterable: false },
          { key: 'status', label: t('dashboard.col.status'), lookup: 'shipment_status', sortable: false, filterable: false },
        ]}
        rows={filtered.slice(0, limit)}
        allowSelection={false}
        onRowClick={(row) => {
          const id = String(row.tracking_number ?? row.shipment_id ?? row.id ?? '').trim();
          go(id ? `/operate/shipments?focus=${encodeURIComponent(id)}` : '/operate/shipments');
        }}
      />
    );
}

function SettlementsQueueBody({ limit }: { limit: number }) {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const query = useResourceList<Record<string, unknown>>('settlement_batches', { page_size: limit });
  const state = widgetState(query);
  if (state) return state;
  const { data } = query;
  return (
    <DataTable
      columns={[
        { key: 'batch_id', label: t('dashboard.col.batch'), mono: true, sortable: false, filterable: false },
        { key: 'kind', label: t('dashboard.col.kind'), lookup: 'settlement_kind', sortable: false, filterable: false },
        { key: 'expected_amount', label: t('dashboard.col.expected'), align: 'right', format: 'currency', sortable: false, filterable: false },
        { key: 'status', label: t('dashboard.col.status'), lookup: 'settlement_status', sortable: false, filterable: false },
      ]}
      rows={(data?.rows ?? []).slice(0, limit)}
      allowSelection={false}
      onRowClick={(row) => {
        const id = String(row.batch_id ?? row.id ?? '').trim();
        go(id ? `/finance/settlements?focus=${encodeURIComponent(id)}` : '/finance/settlements');
      }}
    />
  );
}

function IntegrationsQueueBody({ limit }: { limit: number }) {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const query = useResourceList<Record<string, unknown>>('integration_plugins', { page_size: limit });
  const state = widgetState(query);
  if (state) return state;
  const { data } = query;
  return (
    <DataTable
      columns={[
        { key: 'name', label: t('dashboard.col.plugin'), sortable: false, filterable: false },
        { key: 'vendor', label: t('dashboard.col.vendor'), sortable: false, filterable: false },
        { key: 'status', label: t('dashboard.col.status'), lookup: 'plugin_status', sortable: false, filterable: false },
        { key: 'health', label: t('dashboard.col.health'), align: 'right', format: 'percent', sortable: false, filterable: false },
      ]}
      rows={(data?.rows ?? []).slice(0, limit)}
      allowSelection={false}
      onRowClick={(row) => {
        const id = String(row.plugin_key ?? row.key ?? row.id ?? '').trim();
        go(id ? `/integrations/catalog?focus=${encodeURIComponent(id)}` : '/integrations/catalog');
      }}
    />
  );
}

function QueueWidget({ config }: { config: Record<string, unknown> }) {
  const cfg = config as { resource?: string; filter?: string; limit?: number };
  const limit = cfg.limit || 6;
  const { user } = useIdentity();
  const { t } = useI18n();
  if (cfg.resource === 'tasks') {
    const currentUserId = typeof user.id === 'string' ? user.id.trim() : '';
    const filter =
      cfg.filter === 'mine'
        ? currentUserId
          ? { assigned_to: currentUserId }
          : undefined
        : cfg.filter === 'ndr'
          ? { task_type: 'dispatch_exception_review' }
          : undefined;
    return <TasksQueueBody filter={filter} limit={limit} />;
  }
  if (cfg.resource === 'shipments') return <ShipmentsQueueBody filter={cfg.filter} limit={limit} />;
  if (cfg.resource === 'settlement_batches') return <SettlementsQueueBody limit={limit} />;
  if (cfg.resource === 'integration_plugins') return <IntegrationsQueueBody limit={limit} />;
  return <div className="state__hint" style={{ padding: '12px' }}>{t('dashboard.widget.queueNotConfigured')}</div>;
}

function ActivityFeedWidget({ config, minutes }: { config: Record<string, unknown>; minutes: number }) {
  const cfg = config as { source?: string; limit?: number };
  const limit = cfg.limit || 10;
  const canReadDecisionLog = useCapability(CAP.OBSERVABILITY_READ);
  const canReadAuditLog = useCapability(CAP.AUDIT_LOG_READ);
  const { t } = useI18n();

  if (cfg.source === 'decision_log') {
    return canReadDecisionLog ? (
      <DecisionLogFeed limit={limit} minutes={minutes} />
    ) : (
      <StateView kind="denied" capability={CAP.OBSERVABILITY_READ} />
    );
  }
  if (cfg.source === 'audit_log') {
    return canReadAuditLog ? (
      <AuditLogFeed limit={limit} minutes={minutes} />
    ) : (
      <StateView kind="denied" capability={CAP.AUDIT_LOG_READ} hint={t('dashboard.widget.auditDenied')} />
    );
  }
  if (cfg.source === 'webhook_inbox') return <WebhookInboxFeed limit={limit} minutes={minutes} />;
  return <div className="state__hint" style={{ padding: '12px' }}>{t('dashboard.widget.activityNotConfigured')}</div>;
}

/**
 * A feed row's clock time from the locale formatter, never a split date string: Arabic dates
 * separate with "،", not ",". The `<bdi>` keeps it in place in Arabic rows (#2466).
 */
export function FeedTime({ at, withDate = false }: { at: unknown; withDate?: boolean }) {
  const { fmtTime, fmtDateTime } = useI18n();
  return (
    <span
      className="activity-row__time"
      style={{
        color: 'var(--ink-3)',
        fontSize: '11px',
        minWidth: '52px',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <bdi>{withDate ? fmtDateTime(String(at ?? ''), DAY_HOUR_MINUTE) : fmtTime(String(at ?? ''), HOUR_MINUTE)}</bdi>
    </span>
  );
}

function humanizeKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'Record';
  return value
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

/** The winning scope as a rule; English humanizes an unknown one, others say "Other rule". */
export function decisionScopeLabel(value: unknown, t: Translate, locale: Locale = 'en'): string {
  if (typeof value !== 'string' || !value.trim()) return t('dashboard.scope.default');
  const label = catalogLabel(t, 'dashboard.scope', value);
  if (label) return label;
  return locale === 'en' ? humanizeKey(value) : t('dashboard.scope.other');
}

/** The decision's resource type; English humanizes an unknown type, other locales say "Record". */
export function decisionResourceName(value: unknown, t: Translate, locale: Locale = 'en'): string {
  const label = decisionResourceLabel(value, t);
  if (label) return label;
  const known = typeof value === 'string' && value.trim() !== '';
  return locale === 'en' && known ? humanizeKey(value) : t('decisionLabel.resource.other');
}

function settingValueSummary(value: unknown, t: Translate, tCount: TranslateCount): Array<{ label: string; value: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [{ label: t('dashboard.setting.value'), value: value == null ? t('dashboard.setting.notConfigured') : String(value) }];
  }
  return Object.entries(value as Record<string, unknown>).slice(0, 6).map(([key, raw]) => {
    let display = t('dashboard.setting.configured');
    if (raw == null) display = t('dashboard.setting.notConfigured');
    else if (typeof raw === 'boolean') display = raw ? t('dashboard.setting.enabled') : t('dashboard.setting.disabled');
    else if (typeof raw === 'number') display = String(raw);
    else if (typeof raw === 'string') display = raw.replace(/[_-]+/g, ' ');
    else if (typeof raw === 'object') display = formatPayloadCount(raw, tCount);
    return { label: humanizeKey(key), value: display };
  });
}

function settingsResolutionLabel(value: unknown, t: Translate): string {
  const token = String(value ?? '').trim();
  if (!token) return t('dashboard.setting.resolutionPending');
  return fill(t('dashboard.setting.resolution'), { id: token.slice(-6).toUpperCase() });
}

function DecisionLogFeed({ limit, minutes }: { limit: number; minutes: number }) {
  const { t, locale } = useI18n();
  const go = useConsoleNavigator();
  const query = useDecisionLog({ limit });
  const rows = rowsInPeriod(query.data ?? [], 'timestamp', minutes);
  const state = widgetState(query, rows.length ? undefined : t('dashboard.widget.noDecisions'));
  if (state) return state;
  return (
    <div className="activity-feed">
      {rows.map((d) => (
        <button key={String(d.id)} type="button" className="activity-row" onClick={() => go('/insights/decisions')}>
          <FeedTime at={d.timestamp} withDate={minutes > 1_440} />
          <Chip
            size="xs"
            kind="info"
            label={formatDecisionCategory(d.decision_category, undefined, t, locale)}
          />
          <span style={{ fontSize: '11px', flex: '1 1 80px', minWidth: 0, overflowWrap: 'anywhere' }}>
            {decisionResourceName(d.resource_type, t, locale)}
          </span>
          <span style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
            {decisionScopeLabel(d.resolved_from, t, locale)}
          </span>
        </button>
      ))}
    </div>
  );
}

function AuditLogFeed({ limit, minutes }: { limit: number; minutes: number }) {
  const { user } = useIdentity();
  const { t } = useI18n();
  const query = useAuditLog({ limit });
  const rows = rowsInPeriod(query.data ?? [], 'occurred_at', minutes);
  const state = widgetState(query, rows.length ? undefined : t('dashboard.widget.noAudit'));
  if (state) return state;
  return (
    <div className="activity-feed">
      {rows.map((a, i) => (
        <div key={`${a.id ?? i}`} className="activity-row">
          <FeedTime at={a.occurred_at} withDate={minutes > 1_440} />
          <Chip size="xs" label={catalogLabel(t, 'dashboard.audit.operation', String(a.op).toUpperCase()) ?? t('dashboard.audit.operation.other')} />
          <span style={{ fontSize: '11px', flex: 1 }}>
            {formatAuditSubject(a.table, t)} · <bdi>{formatAuditReference(a.pk, t)}</bdi>
          </span>
          <span style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
            <bdi>{a.actor === user.id && user.name ? user.name : t('dashboard.audit.operator')}</bdi>
          </span>
        </div>
      ))}
    </div>
  );
}

function formatAuditSubject(value: unknown, t: Translate): string {
  const table = String(value ?? '').trim().replace(/^public\./, '');
  if (table === 'settings_versions') return t('dashboard.audit.settingsVersion');
  return decisionResourceLabel(table, t) ?? decisionResourceLabel(table.replace(/s$/, ''), t) ?? t('decisionLabel.resource.other');
}

function formatAuditReference(value: unknown, t: Translate): string {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!raw) return t('dashboard.audit.record');
  const token = raw.split(/[,:|/#_\s-]+/).filter(Boolean).pop() ?? raw;
  return fill(t('dashboard.audit.recordRef'), { id: token.slice(-6).toUpperCase() });
}

function WebhookInboxFeed({ limit, minutes }: { limit: number; minutes: number }) {
  const { t } = useI18n();
  const query = useResourceList<Record<string, unknown>>('webhook_inbox', { sort: { key: 'created_at', dir: 'desc' }, page_size: limit });
  const rows = rowsInPeriod(query.data?.rows ?? [], 'created_at', minutes);
  const state = widgetState(query, rows.length ? undefined : t('dashboard.widget.noWebhooks'));
  if (state) return state;
  return (
    <div className="activity-feed">
      {rows.map((wb, i) => {
        const status = wb.processing_status ?? wb.status;
        return (
          <div key={`${wb.id ?? i}`} className="activity-row">
            <FeedTime at={wb.created_at} withDate={minutes > 1_440} />
            <Chip
              size="xs"
              kind={status === 'processed' ? 'good' : status === 'dead_letter' ? 'danger' : 'neutral'}
              label={catalogLabel(t, 'dashboard.webhook.status', status) ?? t('common.notAvailable')}
            />
            <span style={{ fontSize: '11px', flex: 1 }}>
              {catalogLabel(t, 'dashboard.webhook.event', wb.event_type) ?? t('dashboard.webhook.event.other')}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function StatusGridWidget() {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const query = useResourceList<Record<string, unknown>>('provider_health_latest');
  const rows = query.data?.rows ?? [];
  const state = widgetState(query, rows.length ? undefined : t('dashboard.widget.noProviders'));
  if (state) return state;
  return (
    <div className="status-grid">
      {rows.map((p, i) => (
        <button
          key={`${p.provider_id ?? i}`}
          type="button"
          className={`status-cell status-cell--${String(p.status)}`}
          onClick={() => {
            go('/integrations/health');
          }}
        >
          <span className="mono" style={{ fontWeight: 600, fontSize: '11.5px' }}>{String(p.provider_id)}</span>
          <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-3)', marginTop: '2px' }}>
            {catalogLabel(t, 'dashboard.health', p.status) ?? humanizeKey(p.status)}
          </span>
          <span className="mono" style={{ fontSize: '11px', marginTop: '4px' }}>
            <span>{`${(Number(p.success_rate_24h ?? 0) * 100).toFixed(1)}%`}</span>
            <span style={{ marginInlineStart: '6px', color: 'var(--ink-3)' }}>{fill(t('dashboard.widget.latency'), { ms: String(p.avg_latency_ms ?? 0) })}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function RouteRunsCounters({ minutes }: { minutes: number }) {
  const { t, fmtNumber } = useI18n();
  const { scope } = useIdentity();
  const query = useDashboardPeriodFigures(minutes, scope.tenant?.id);
  const counts = query.data?.route_runs ?? {};
  if (query.data && !query.data.route_runs) return <StateView kind="denied" capability={CAP.ROUTES_READ} />;
  const state = widgetState(query, Object.keys(counts).length ? undefined : t('dashboard.widget.noRouteRuns'));
  if (state) return state;
  return (
    <div className="counter-board">
      {Object.entries(counts).map(([k, v]) => (
        <div key={k} className="counter">
          <div className="counter__value">{fmtNumber(v)}</div>
          <div className="counter__label">{catalogLabel(t, 'dashboard.runStatus', k) ?? humanizeKey(k)}</div>
        </div>
      ))}
    </div>
  );
}

function CodCounters({ minutes }: { minutes: number }) {
  const { fmtCurrency, t } = useI18n();
  const { scope } = useIdentity();
  // No hardcoded tenant fallback. In seed mode scope.tenant.id is populated
  // from seed.current_scope; in live mode IdentityProvider hydrates from
  // the real Supabase session. Empty string signals pre-auth/unset state.
  const query = useCodSummary({ tenant: scope.tenant?.id ?? '' }, minutes);
  const state = widgetState(query);
  if (state) return state;
  const { data } = query;
  const summary = (data ?? {}) as { expected?: number; collected?: number; remitted?: number; variance?: number };
  return (
    <div className="counter-board">
      <div className="counter"><div className="counter__value">{fmtCurrency(summary.expected ?? 0)}</div><div className="counter__label">{t('dashboard.cod.expected')}</div></div>
      <div className="counter"><div className="counter__value">{fmtCurrency(summary.collected ?? 0)}</div><div className="counter__label">{t('dashboard.cod.collected')}</div></div>
      <div className="counter"><div className="counter__value">{fmtCurrency(summary.remitted ?? 0)}</div><div className="counter__label">{t('dashboard.cod.remitted')}</div></div>
      <div className="counter"><div className="counter__value">{fmtCurrency(summary.variance ?? 0)}</div><div className="counter__label">{t('dashboard.cod.variance')}</div></div>
    </div>
  );
}

function CounterBoardWidget({ config, minutes }: { config: Record<string, unknown>; minutes: number }) {
  const cfg = config as { source?: string };
  const { t } = useI18n();
  if (cfg.source === 'route_runs') return <RouteRunsCounters minutes={minutes} />;
  if (cfg.source === 'cod') return <CodCounters minutes={minutes} />;
  return <div className="state__hint" style={{ padding: '12px' }}>{t('dashboard.widget.counterNotConfigured')}</div>;
}

// Stub guard — keep the legacy block below from compiling. We replaced it above.

function ScopeCardWidget({ config }: { config: Record<string, unknown> }) {
  const cfg = config as { category?: string };
  const cat = cfg.category || 'pod.required_evidence';
  const query = useResolveSettings(cat);
  const { data } = query;
  const { scope } = useIdentity();
  const { t, tCount } = useI18n();
  const state = widgetState(query, data ? undefined : t('dashboard.setting.notConfigured'));
  if (state || !data) return state;
  // No hardcoded tenant fallback for the ScopePill display id; pull from
  // the active identity scope when the resolver reports a tenant winner.
  return (
    <div style={{ padding: '12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
        <span className="mono" style={{ fontWeight: 600, fontSize: '12px' }}>{t(`dashboard.settingCategory.${catalogToken(cat)}`, humanizeKey(cat))}</span>
        <ScopePill scopeType={data.resolved_from} scopeId={data.resolved_from === 'global' ? 'global' : (scope.tenant?.id ?? '')} />
        <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-3)' }}>{settingsResolutionLabel(data.settings_resolution_id, t)}</span>
      </div>
      <div
        style={{
          background: 'var(--paper-3)',
          padding: '8px',
          borderRadius: '4px',
          fontSize: '11px',
          display: 'grid',
          gap: '6px',
          margin: 0,
        }}
      >
        {settingValueSummary(data.value, t, tCount).map((item) => (
          <div key={item.label} style={{ display: 'flex', justifyContent: 'space-between', gap: '10px' }}>
            <span style={{ color: 'var(--ink-3)' }}>{item.label}</span>
            <span className="mono" style={{ textAlign: 'end' }}>{item.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CommandsWidget({ config }: { config: Record<string, unknown> }) {
  const cfg = config as { limit?: number };
  const limit = cfg.limit || 5;
  const { t } = useI18n();
  // The registry is read synchronously and fails closed to an empty list, so it has no error state.
  const registry = useMemo(
    () => (api.getCommandRegistry() as CommandRegistryRow[] | null) ?? [],
    [],
  );
  if (!registry.length) return <StateView kind="empty" hint={t('dashboard.widget.noCommands')} />;
  return (
    <div className="dash-commands">
      {registry.slice(0, limit).map((c) => (
        <CommandRow key={c.key} cmd={c} />
      ))}
    </div>
  );
}

interface CommandRegistryRow {
  key: string;
  label: string;
  capability: string;
  execution?: unknown;
  target?: unknown;
  route_targets?: unknown;
}

export function formatCommandExecution(execution: unknown, target?: unknown, t: Translate = englishT): string {
  const formatType = (type: string): string => {
    if (type === 'rpc') return t('dashboard.command.system');
    if (type === 'workflow') return t('dashboard.command.workflow');
    if (type === 'print') return t('dashboard.command.print');
    if (type === 'navigate') return t('dashboard.command.navigate');
    return type ? humanizeKey(type) : t('dashboard.command.default');
  };
  if (typeof execution === 'string') {
    return formatType(execution.trim());
  }
  if (execution && typeof execution === 'object' && !Array.isArray(execution)) {
    const row = execution as Record<string, unknown>;
    const type = typeof row.type === 'string' && row.type.trim()
      ? row.type.trim()
      : typeof row.kind === 'string' && row.kind.trim()
        ? row.kind.trim()
        : typeof row.mode === 'string' && row.mode.trim()
          ? row.mode.trim()
          : 'command';
    return formatType(type);
  }
  void target;
  return t('dashboard.command.default');
}

function commandRouteTarget(cmd: CommandRegistryRow): string | null {
  const routeTargets = cmd.route_targets;
  if (routeTargets && typeof routeTargets === 'object') {
    const consoleTarget = (routeTargets as { console?: unknown }).console;
    if (typeof consoleTarget === 'string' && consoleTarget.trim()) return consoleTarget.trim();
    if (consoleTarget && typeof consoleTarget === 'object') {
      const target = consoleTarget as { path?: unknown; route?: unknown };
      if (typeof target.path === 'string' && target.path.trim()) return target.path.trim();
      if (typeof target.route === 'string' && target.route.trim()) return target.route.trim();
    }
  }
  const target = cmd.target;
  if (target && typeof target === 'object') {
    const route = (target as { path?: unknown; route?: unknown }).path ??
      (target as { path?: unknown; route?: unknown }).route;
    if (typeof route === 'string' && route.trim().startsWith('/')) return route.trim();
  }
  return null;
}

function CommandRow({ cmd }: { cmd: CommandRegistryRow }) {
  const allowed = useCapability(cmd.capability);
  const go = useConsoleNavigator();
  const { t } = useI18n();
  const executionLabel = formatCommandExecution(cmd.execution, cmd.target, t);
  const actionLabel = allowed ? executionLabel : formatCapabilityRequirement(cmd.capability, t);
  const routeTarget = commandRouteTarget(cmd);
  const name = t(`dashboard.command.name.${cmd.key.replace('.', '_')}`, cmd.label);
  const openCommandSurface = () => {
    if (!allowed) {
      pushToast(formatCapabilityTitle(cmd.capability, t), 'warn');
      return;
    }
    if (routeTarget) {
      go(routeTarget);
      return;
    }
    const trigger = document.getElementById('cmd-trigger');
    if (trigger instanceof HTMLElement) {
      trigger.click();
      pushToast(fill(t('dashboard.command.openPalette'), { name }), 'info');
      return;
    }
    pushToast(t('dashboard.command.paletteUnavailable'), 'warn');
  };
  return (
    <button
      className="card dash-command"
      type="button"
      disabled={!allowed}
      title={actionLabel}
      onClick={openCommandSurface}
    >
      <Icon name="cmd" size={14} style={{ color: 'var(--accent)' }} />
      <span className="dash-command__label"><bdi>{name}</bdi></span>
      {allowed ? null : <span className="dash-command__need">{actionLabel}</span>}
    </button>
  );
}

function PlanningOsWidget() {
  const { t } = useI18n();
  const query = useExecutionCards();
  const cards = query.data ?? [];
  const state = widgetState(query, cards.length ? undefined : t('dashboard.widget.noCards'));
  if (state) return state;
  return (
    <div style={{ padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
      {cards.slice(0, 5).map((c) => (
        <div
          key={c.issue_number}
          className="card"
          style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', gap: '8px' }}
        >
          <Chip size="xs" label={`#${c.issue_number}`} />
          <span style={{ flex: 1, fontSize: '12px' }}>{c.title}</span>
          <Chip size="xs" kind={c.status === 'Done' ? 'good' : 'info'} label={c.status} />
        </div>
      ))}
    </div>
  );
}
