// ui-events.tsx — Insights · UI events (ui_event_log).
//
// Backed by useUiEventLog() (TanStack Query). Columns mirror the canonical
// public.ui_event_log shape (event_type, app, event_context, event_name,
// user_id, meta) so the persisted view stash remains compatible.
//
// J pass additions:
//   • Time-window chip rail (5m / 1h / 24h / 7d / all) clamps `created_at`
//     client-side. URL reflects state.
//   • Row click opens a Drawer with operator-safe activity details.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useUiEventLog, useResourceList } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useDrawer } from '@/hooks/useOverlay';
import { clampByRange, type RangeKey } from './_shared';
import { RangeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { CodeValue, NamedCode } from './_cells';
import { appName, uiEventName } from './_names';
import { usePersonName } from './_people';

// W30 — `UiEventLogDirectoryRow` mirrors the SQL view
// `public.v_ui_event_log_directory`
// (supabase/migrations/202604302830_v_ui_event_log_directory.sql). Read-only
// projection over ui_event_log. Consumed additively as a header summary
// chip + drawer linkage source; the canonical SSOT seam stays
// `useUiEventLog({limit:100})`.
interface UiEventLogDirectoryRow extends Record<string, unknown> {
  id: string;
  path_label: string | null;
  command_label: string | null;
  age_seconds: number | null;
  is_action: boolean;
  has_resolution: boolean;
  has_scope: boolean;
}

// SCHEMA-DRIFT NOTE (W17-4 closure — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §9):
// FE shape now in lockstep with canonical `public.ui_event_log`
// (supabase/migrations/202601162000_ui_event_log.sql:7-22). Prior FE-only
// aliases retired:
//   • occurred_at → created_at (W17-4; was deferred per W11-5 cascade defer)
//   • path        → DROPPED (resolved via event_context / meta->>'path')
//   • command     → DROPPED (resolved via event_name / meta->>'command')
// Canonical-only fields surfaced via projection (event_message, digest,
// settings_resolution_id, scope_type, scope_id) are deferred for G1 expansion
// of the registry projection; the surface is closed for `UiEventRow`
// extended-field drift.
interface UiEventRow extends Record<string, unknown> {
  id?: string;                  // SSOT: ui_event_log.id
  created_at: string;           // SSOT: ui_event_log.created_at
  event_type?: string;          // SSOT: ui_event_log.event_type
  app?: string;                 // SSOT: ui_event_log.app
  event_context?: string;       // SSOT: ui_event_log.event_context
  event_name?: string;          // SSOT: ui_event_log.event_name
  user_id?: string;             // SSOT: ui_event_log.user_id
  meta?: Record<string, unknown>;  // SSOT: ui_event_log.meta (jsonb)
}

/** Resolve path through canonical projection paths. W13-2: `path` was a
 *  fictional top-level column; canonical SSOT is `event_context` or
 *  `meta->>'path'`. */
function pathOf(row: UiEventRow | null | undefined): string | undefined {
  if (!row) return undefined;
  if (typeof row.event_context === 'string' && row.event_context) return row.event_context;
  const fromMeta = row.meta && typeof row.meta === 'object'
    ? (row.meta as { path?: unknown }).path
    : undefined;
  return typeof fromMeta === 'string' ? fromMeta : undefined;
}

/** Resolve command through canonical projection paths. W13-2: same pattern
 *  as `pathOf` — `command` resolves to `event_name` or `meta->>'command'`. */
function commandOf(row: UiEventRow | null | undefined): string | undefined {
  if (!row) return undefined;
  if (typeof row.event_name === 'string' && row.event_name) return row.event_name;
  const fromMeta = row.meta && typeof row.meta === 'object'
    ? (row.meta as { command?: unknown }).command
    : undefined;
  return typeof fromMeta === 'string' ? fromMeta : undefined;
}

function rangeLabelNode(range: RangeKey, t: Translate): ReactNode {
  const key = `insightsEvents.common.rangeValues.${range}`;
  const translated = t(key);
  return translated !== key ? translated : <bdi>{range}</bdi>;
}

const DETAIL_STYLE = { display: 'grid', gap: '6px', fontSize: '12px', textAlign: 'start' } as const;
const MAX_EARLIER = 4;

/** What the same person did right before this event, newest first, from the rows on hand. */
function eventsJustBefore(row: UiEventRow, all: UiEventRow[]): UiEventRow[] {
  if (!row.user_id) return [];
  const at = new Date(row.created_at).getTime();
  return all
    .filter(
      (other) =>
        other.id !== row.id &&
        other.user_id === row.user_id &&
        new Date(other.created_at).getTime() < at,
    )
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, MAX_EARLIER);
}

function UiEventDetails({
  row,
  earlier,
  person,
}: {
  row: UiEventRow;
  earlier: UiEventRow[];
  person: string | null;
}) {
  const { t, locale, fmtDateTime, fmtTime } = useI18n();
  const line = (key: string, value: unknown) => (
    <p className="state__hint">
      {fillNodes(t(`insightsEvents.ui.drawer.${key}`), {
        value: value ? <bdi>{String(value)}</bdi> : t('common.notAvailable'),
      })}
    </p>
  );
  return (
    <div style={{ textAlign: 'start' }} data-testid="ui-events-drawer-body">
      <h3 className="eyebrow">{t('insightsEvents.common.activityDetails')}</h3>
      {line('activity', uiEventName(row.event_type, t, locale))}
      {line('command', commandOf(row))}
      {line('person', person ?? row.user_id)}
      {line('app', appName(row.app, t))}
      {line('area', pathOf(row))}
      {line('recorded', row.created_at ? fmtDateTime(row.created_at) : null)}
      {line('activityReference', row.id)}
      {earlier.length > 0 ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {t('insightsEvents.ui.drawer.justBefore')}
          </h3>
          <ol style={DETAIL_STYLE}>
            {earlier.map((event) => (
              <li key={event.id ?? event.created_at}>
                <bdi>{fmtTime(event.created_at)}</bdi>
                {' · '}
                {uiEventName(event.event_type, t, locale)}
                {(commandOf(event) ?? pathOf(event)) ? (
                  <>
                    {' · '}
                    <bdi className="mono">{commandOf(event) ?? pathOf(event)}</bdi>
                  </>
                ) : null}
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </div>
  );
}

export function UiEventsModule() {
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed gate.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { t, locale, tCount, fmtNumber } = useI18n();
  const personName = usePersonName(canRead);
  const { data, isLoading, isError, refetch } = useUiEventLog({ limit: 100 });
  const drawer = useDrawer();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();

  // W30 — paired projection view `public.v_ui_event_log_directory`
  // (supabase/migrations/202604302830_v_ui_event_log_directory.sql) projects
  // path_label / command_label / age_seconds / is_action / has_resolution /
  // has_scope per ui event row. Consumed additively as a header summary
  // chip + decoration source — the canonical SSOT seam stays
  // `useUiEventLog`.
  const directoryQuery = useResourceList<UiEventLogDirectoryRow>(
    'ui_event_log_directory',
    undefined,
    { enabled: canRead },
  );
  const directory = useMemo(
    () => directoryQuery.data?.rows ?? [],
    [directoryQuery.data],
  );

  const directoryStats = useMemo(() => {
    let actions = 0;
    let withResolution = 0;
    let withScope = 0;
    for (const row of directory) {
      if (row.is_action) actions += 1;
      if (row.has_resolution) withResolution += 1;
      if (row.has_scope) withScope += 1;
    }
    return { total: directory.length, actions, withResolution, withScope };
  }, [directory]);

  const [range, setRange] = useState<RangeKey>(search.range ?? '24h');
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);

  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === '24h' ? undefined : next });
  };

  const columns = useMemo<Array<DataTableColumn<UiEventRow>>>(
    () => [
      {
        key: 'created_at',
        phone: 'detail',
        label: t('insightsEvents.common.columns.when'),
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'user_id',
        label: t('insightsEvents.ui.columns.user'),
        sortable: true,
        filterable: true,
        searchText: (row) => personName(row.user_id) ?? '',
        render: (raw) => (
          <div style={{ minWidth: '110px' }}>
            <CodeValue value={personName(raw) ?? raw} />
          </div>
        ),
      },
      {
        key: 'event_type',
        phone: 'name',
        label: t('insightsEvents.ui.columns.action'),
        sortable: true,
        filterable: true,
        searchText: (row) => uiEventName(row.event_type, t, locale),
        render: (raw) => (
          <NamedCode name={uiEventName(raw, t, locale)} code={String(raw ?? '')} />
        ),
      },
      {
        key: 'app',
        label: t('insightsEvents.ui.columns.app'),
        sortable: true,
        filterable: true,
        searchText: (row) => appName(row.app, t),
        render: (raw) => <CodeValue value={appName(raw, t)} />,
      },
      // W13-2: Path/Command columns resolve via canonical event_context /
      // event_name (or meta jsonb projection). Sort/filter still work because
      // DataTable falls back to the rendered string when no key value exists.
      // W17-4: column keys now point at canonical projection sources rather
      // than the dropped FE-only `path` / `command` aliases.
      {
        key: 'event_context',
        label: t('insightsEvents.ui.columns.path'),
        sortable: true,
        filterable: true,
        searchText: (row) => pathOf(row) ?? '',
        render: (_raw, row) => <CodeValue value={pathOf(row)} />,
      },
      {
        key: 'event_name',
        label: t('insightsEvents.ui.columns.command'),
        sortable: true,
        filterable: true,
        searchText: (row) => commandOf(row) ?? '',
        render: (_raw, row) => <CodeValue value={commandOf(row)} />,
      },
    ],
    [t, locale, personName],
  );

  const rows = useMemo<UiEventRow[]>(() => {
    const list = (data as UiEventRow[]) ?? [];
    return clampByRange(list, 'created_at', range);
  }, [data, range]);

  const openRow = (row: UiEventRow) => {
    drawer.open({
      title: fillNodes(t('insightsEvents.ui.drawerTitle'), {
        id: row.id ? <bdi>{row.id}</bdi> : '—',
      }),
      size: 'lg',
      body: (
        <UiEventDetails
          row={row}
          earlier={eventsJustBefore(row, (data as UiEventRow[]) ?? [])}
          person={personName(row.user_id)}
        />
      ),
    });
  };

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="uiEvents" />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={fillNodes(t('insightsEvents.ui.deniedHint'), {
            capability: <bdi>{CAP.OBSERVABILITY_READ}</bdi>,
          })}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="uiEvents"
        pills={[
          <Chip
            key="src"
            label={t('insightsEvents.ui.streamPill')}
            kind="neutral"
            size="xs"
          />,
          <Chip
            key="range"
            label={fillNodes(t('insightsEvents.common.windowChip'), {
              range: rangeLabelNode(range, t),
            })}
            kind="info"
            size="xs"
          />,
          // W30 — Directory summary pill, sourced from
          // `public.v_ui_event_log_directory`. Surfaces action / resolution /
          // scope coverage so operators can spot UI-instrumentation gaps.
          directoryStats.total > 0 ? (
            <Chip
              key="directory"
              label={
                `${tCount('insightsEvents.ui.actionsCount', directoryStats.actions)}`
                + ` · ${tCount('insightsEvents.ui.resolvedCount', directoryStats.withResolution)}`
              }
              kind="info"
              size="xs"
              data-testid="ui-events-directory-pill"
              title={fill(t('insightsEvents.ui.directoryPillTitle'), {
                actions: tCount('insightsEvents.ui.actionEventsCount', directoryStats.actions),
                resolved: fmtNumber(directoryStats.withResolution),
                scoped: fmtNumber(directoryStats.withScope),
              })}
            />
          ) : null,
        ]}
        actions={[]}
      />

      {isError ? (
        <StateView
          kind="error"
          hint={t('insightsEvents.ui.loadError')}
          onRetry={() => void refetch()}
        />
      ) : isLoading || !data ? (
        <StateView kind="loading" hint={t('insightsEvents.ui.loading')} />
      ) : (
        <>
          <div className="view-bar">
            <RangeChips
              value={range}
              onChange={onRangeChange}
              label={t('insightsEvents.common.timeRange')}
            />
            <div className="view-bar__spacer" />
          </div>
          <DataTable<UiEventRow>
            columns={columns}
            rows={rows}
            viewKey="ui_event_log"
            entityKind="ui_event"
            onRowClick={openRow}
            emptyText={t('insightsEvents.ui.emptyHint')}
          />
        </>
      )}

      {drawer.node}
    </div>
  );
}
