// resolutions.tsx - Insights policy decision log.
//
// Backed by useResolutionLog() (TanStack Query). Each row, when clicked, opens
// a Drawer rendering the override-ladder traversal via <LadderViz>.
//
// J pass additions:
//   • Scope chip rail filters by `winning_scope_type` against the canonical
//     scope ladder (Global/Tenant/Client/Sender/Source/Resource — registry-
//     derived per AGENTS.md "override ladder"). URL reflects state.
//   • Range chip rail clamps `resolved_at` client-side. URL reflects.
//   • Drawer keeps operator-facing activity details out of terminal/debug flows.
//
// SCHEMA-DRIFT NOTE (W14-6 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §8):
// The FE row interface is now flat-aligned with `public.settings_resolution_log`
// (`supabase/migrations/202511021310_settings_resolution_log.sql:12-26`).
// Fields previously nested under `winning` are now top-level columns
// (`winning_scope_type`, `winning_scope_id`, `winning_settings_id`,
// `winning_settings_version_id`, `winning_version`). The FE-only `ladder_path`
// alias has been retired in favour of canonical `scope_path` (JSONB). The
// LadderViz component accepts `ResolutionLogRow` directly — no adapter.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { LadderViz } from '@/components/LadderViz';
import { StateView } from '@/components/StateView';
import { useResolutionLog, useResourceList } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { fill, fillNodes, resolveIntlLocale, useI18n } from '@/lib/i18n';
import { decisionScopeName } from '@/lib/decision-labels';
import { CAP } from '@/lib/capabilities';
import { useDrawer } from '@/hooks/useOverlay';
import type { ResolutionLogRow } from '@/types/domain';
import {
  clampByRange,
  type RangeKey,
  type ScopeKey,
} from './_shared';
import { RangeChips, ScopeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { CodeValue, NamedCode, ScopeName } from './_cells';
import { settingName } from './_names';
import { useResolvedSettings, useSettingValueText, type ResolvedSetting } from './_setting-value';

// W30 — `SettingsResolutionDirectoryRow` mirrors the SQL view
// `public.v_settings_resolution_directory`
// (supabase/migrations/202604302820_v_settings_resolution_directory.sql).
// Read-only projection over settings_resolution_log. Consumed additively
// as a header summary chip + per-row "ladder levels visited" / "overrides"
// columns; the canonical SSOT seam stays `useResolutionLog`.
//
// W-Cycle-E (P2 #8) — winner aggregation reads the canonical
// `winning_scope_type` column directly. The prior `is_global_winner` /
// `is_tenant_winner` / `is_client_winner` / `is_sender_winner` boolean
// explosion was a documented FE-only projection that silently dropped
// `source`/`resource` winners (they collapsed into `is_sender_winner`).
// The interface now exposes only the canonical column; aggregations build
// a tier→count map generically so any new ladder tier added to
// `scope_type_registry` lights up automatically without code changes.
interface SettingsResolutionDirectoryRow extends Record<string, unknown> {
  id: string;
  ladder_levels_visited: number;
  override_count: number;
  age_seconds: number | null;
  winning_scope_type: string | null;
}

// The log row plus what the table shows: the winning value in words, the level it
// replaced, and the directory's counters.
type ResolutionTableRow = ResolutionLogRow & {
  value_text: string | null;
  replaced_scope: string | null;
  ladder_levels_visited?: number;
  override_count?: number;
};

const DETAIL_STYLE = { display: 'grid', gap: '6px', fontSize: '12px' } as const;

function ResolutionDetails({
  row,
  resolved,
}: {
  row: ResolutionTableRow;
  resolved: ResolvedSetting;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const line = (key: string, value: ReactNode) => (
    <div>{fillNodes(t(`insightsResolutions.drawer.${key}`), { value })}</div>
  );
  return (
    <div data-testid="resolutions-drawer-body">
      <div style={DETAIL_STYLE}>
        {line('value', <bdi>{row.value_text ?? t('common.notAvailable')}</bdi>)}
        {line('cameFrom', <ScopeName value={row.winning_scope_type} />)}
        {line('replaced', <ScopeName value={row.replaced_scope} />)}
        {row.winning_version != null
          ? line('version', <bdi>{fmtNumber(row.winning_version)}</bdi>)
          : null}
        {line('decidedAt', <bdi>{fmtDateTime(row.resolved_at)}</bdi>)}
        {row.ladder_levels_visited != null ? (
          <div>
            {fill(t('insightsResolutions.drawer.levels'), {
              levels: fmtNumber(row.ladder_levels_visited),
              overrides: fmtNumber(row.override_count ?? 0),
            })}
          </div>
        ) : null}
      </div>
      <h3 className="eyebrow" style={{ marginTop: '12px' }}>
        {t('insightsResolutions.drawer.levelsHeading')}
      </h3>
      {resolved.ladder ? (
        <>
          <p className="state__hint">{t('insightsResolutions.drawer.hint')}</p>
          <LadderViz resolution={resolved.ladder} />
        </>
      ) : (
        <p className="state__hint">{t('insightsResolutions.drawer.noLevels')}</p>
      )}
    </div>
  );
}

export function ResolutionsModule() {
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed gate.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { locale, t, fmtNumber, fmtList } = useI18n();
  const navigate = useNavigate();
  const drawer = useDrawer();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();
  const [scope, setScope] = useState<ScopeKey>(search.scope ?? 'all');
  const [range, setRange] = useState<RangeKey>(search.range ?? 'all');

  useEffect(() => {
    if (search.scope) setScope(search.scope);
  }, [search.scope]);
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);

  // `/platform/config` links here with `?category=`, so the log opens on that setting.
  const category = search.category;
  const { data, isLoading, isError, refetch } = useResolutionLog(category ? { category } : undefined);
  const resolveSetting = useResolvedSettings(canRead);
  const settingValueText = useSettingValueText();

  // W30 — paired projection view `public.v_settings_resolution_directory`
  // (supabase/migrations/202604302820_v_settings_resolution_directory.sql)
  // surfaces per-row ladder_levels_visited / override_count / age_seconds /
  // winner-bucket booleans. Consumed additively as decoration columns —
  // the canonical SSOT seam stays `useResolutionLog`.
  const directoryQuery = useResourceList<SettingsResolutionDirectoryRow>(
    'settings_resolution_directory',
    undefined,
    { enabled: canRead },
  );
  const directory = useMemo(
    () => directoryQuery.data?.rows ?? [],
    [directoryQuery.data],
  );
  const directoryById = useMemo(() => {
    const m = new Map<string, SettingsResolutionDirectoryRow>();
    for (const r of directory) m.set(r.id, r);
    return m;
  }, [directory]);

  // W-Cycle-E (P2 #8) — winner aggregation derives generically from the
  // canonical `winning_scope_type` column instead of a per-tier boolean
  // explosion. Any tier added to `scope_type_registry` lights up here
  // without code changes (no silent drop of source/resource winners).
  const directoryStats = useMemo(() => {
    let totalOverrides = 0;
    const winnersByType: Record<string, number> = {};
    for (const row of directory) {
      totalOverrides += row.override_count;
      const t = row.winning_scope_type ?? 'unknown';
      winnersByType[t] = (winnersByType[t] ?? 0) + 1;
    }
    return {
      total: directory.length,
      totalOverrides,
      winnersByType,
    };
  }, [directory]);

  const rows = useMemo<ResolutionLogRow[]>(() => {
    const list = (data as ResolutionLogRow[]) ?? [];
    let out = clampByRange(list, 'resolved_at', range);
    if (scope !== 'all') {
      out = out.filter((r) => (r.winning_scope_type ?? '') === scope);
    }
    return out;
  }, [data, range, scope]);

  // The directory view adds the level counters; the settings versions add the value.
  const decoratedRows = useMemo<ResolutionTableRow[]>(() => {
    return rows.map((r) => {
      const d = directoryById.get(String(r.id));
      const { value, replaced } = resolveSetting(r);
      return {
        ...r,
        value_text:
          settingValueText(value) ??
          (r.winning_version == null
            ? null
            : fill(t('insightsResolutions.value.versionOnly'), {
                version: fmtNumber(r.winning_version),
              })),
        replaced_scope: replaced,
        ladder_levels_visited: d?.ladder_levels_visited,
        override_count: d?.override_count,
      };
    });
  }, [rows, directoryById, resolveSetting, settingValueText, t, fmtNumber]);

  const onScopeChange = (next: ScopeKey) => {
    setScope(next);
    updateSearch({ scope: next === 'all' ? undefined : next });
  };
  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === 'all' ? undefined : next });
  };

  const columns = useMemo<Array<DataTableColumn<ResolutionTableRow>>>(
    () => [
      { key: 'resolved_at', phone: 'detail', label: t('insightsResolutions.columns.when'), format: 'datetime', sortable: true },
      {
        key: 'category',
        phone: 'name',
        label: t('insightsResolutions.columns.category'),
        sortable: true,
        filterable: true,
        searchText: (row) => settingName(row.category, t, locale),
        render: (raw) => (
          <NamedCode name={settingName(raw, t, locale)} code={String(raw ?? '')} />
        ),
      },
      {
        key: 'value_text',
        label: t('insightsResolutions.columns.value'),
        sortable: true,
        // On a phone the table scrolls sideways; without this the value breaks into one word a line.
        render: (raw) => (
          <div style={{ minWidth: '180px' }}>
            <CodeValue value={raw} />
          </div>
        ),
      },
      // The level chips above the table filter this column.
      {
        key: 'winning_scope_type',
        label: t('insightsResolutions.columns.winner'),
        sortable: true,
        render: (raw) => <Chip label={<ScopeName value={raw} />} kind="info" size="xs" />,
      },
      {
        key: 'replaced_scope',
        label: t('insightsResolutions.columns.replaced'),
        sortable: true,
        render: (raw) => <ScopeName value={raw} />,
      },
      // Counters, off by default: the value and its level answer the question first.
      // W30 — directory-projected counters from v_settings_resolution_directory
      // (jsonb_array_length(scope_path) + COUNT(scope_path elements WHERE
      // has_value=true AND scope_type<>global)).
      {
        key: 'ladder_levels_visited',
        label: t('insightsResolutions.columns.levels'),
        mono: true,
        align: 'right',
        sortable: true,
        type: 'number',
        hidden: true,
      },
      {
        key: 'override_count',
        label: t('insightsResolutions.columns.overrides'),
        mono: true,
        align: 'right',
        sortable: true,
        type: 'number',
        hidden: true,
      },
      {
        key: 'id',
        label: t('insightsResolutions.columns.resolution'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
    ],
    [t, locale],
  );

  const openSetting = (row: ResolutionTableRow) =>
    void navigate({ to: '/platform/config', search: { category: row.category } as never });
  const rowActions: Array<DataTableAction<ResolutionTableRow>> = [
    {
      label: t('insightsResolutions.actions.openSetting'),
      icon: 'layers',
      capability: CAP.SETTINGS_READ,
      onClick: openSetting,
    },
  ];

  const openLadder = (row: ResolutionTableRow) => {
    drawer.open({
      title: (
        <>
          <bdi>{settingName(row.category, t, locale)}</bdi>
          {' · '}
          <bdi>{row.id}</bdi>
        </>
      ),
      size: 'lg',
      body: <ResolutionDetails row={row} resolved={resolveSetting(row)} />,
    });
  };

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="resolutionLog" />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={fillNodes(t('insightsResolutions.states.deniedHint'), {
            capability: <bdi>{CAP.OBSERVABILITY_READ}</bdi>,
          })}
        />
      </div>
    );
  }

  const scopePillValue: ReactNode =
    scope === 'all' ? t('insightsResolutions.pills.scopeAll') : <ScopeName value={scope} />;
  const winnerBreakdown = fmtList(
    Object.entries(directoryStats.winnersByType).map(
      ([scopeType, count]) => `${decisionScopeName(scopeType, t) ?? scopeType} ${fmtNumber(count)}`,
    ),
  );
  const overridesPlural = new Intl.PluralRules(resolveIntlLocale(locale)).select(
    directoryStats.totalOverrides,
  );
  const directorySummaryTemplate = t(
    `insightsResolutions.pills.directorySummary.${overridesPlural}`,
    t('insightsResolutions.pills.directorySummary.other'),
  );

  return (
    <div className="page">
      <PageHeader
        moduleKey="resolutionLog"
        pills={[
          <Chip
            key="src"
            label={t('insightsResolutions.pills.source')}
            kind="neutral"
            size="xs"
          />,
          <Chip
            key="scope"
            label={fillNodes(t('insightsResolutions.pills.scope'), { scope: scopePillValue })}
            kind="info"
            size="xs"
          />,
          // W30 — Directory summary pill, sourced from
          // `public.v_settings_resolution_directory`. Surfaces winner-scope
          // distribution generically (one segment per ladder tier present in
          // the canonical scope_type lookup) so operators can spot
          // ladder-tilt at a glance, and `source`/`resource` winners are no
          // longer silently collapsed into `sender`. (P2 #8.)
          directoryStats.total > 0 ? (
            <Chip
              key="directory"
              label={fillNodes(directorySummaryTemplate, {
                count: fmtNumber(directoryStats.totalOverrides),
                breakdown: winnerBreakdown,
              })}
              kind="info"
              size="xs"
              data-testid="resolutions-directory-pill"
              title={t('insightsResolutions.pills.directorySummaryTitle')}
            />
          ) : null,
        ]}
        actions={[]}
      />

      {isError ? (
        <StateView
          kind="error"
          hint={t('insightsResolutions.states.errorHint')}
          onRetry={() => void refetch()}
        />
      ) : isLoading || !data ? (
        <StateView kind="loading" hint={t('insightsResolutions.states.loadingHint')} />
      ) : (
        <>
          <div className="view-bar">
            <RangeChips
              value={range}
              onChange={onRangeChange}
              label={t('insightsResolutions.filters.timeRange')}
            />
            <ScopeChips
              value={scope}
              onChange={onScopeChange}
              label={t('insightsResolutions.filters.scope')}
            />
            <div className="view-bar__spacer" />
            {category ? (
              <div className="view-bar__group">
                <Chip
                  label={fillNodes(t('insightsResolutions.categoryFilter.label'), {
                    name: <bdi>{settingName(category, t, locale)}</bdi>,
                  })}
                  kind="info"
                  size="xs"
                />
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={() => updateSearch({ category: undefined })}
                >
                  {t('insightsResolutions.categoryFilter.clear')}
                </button>
              </div>
            ) : null}
          </div>
          <DataTable<ResolutionTableRow>
            columns={columns}
            rows={decoratedRows}
            viewKey="resolution_log"
            entityKind="settings_resolution"
            onRowClick={openLadder}
            rowActions={rowActions}
            emptyText={t('insightsResolutions.states.emptyHint')}
          />
        </>
      )}

      {drawer.node}
    </div>
  );
}
