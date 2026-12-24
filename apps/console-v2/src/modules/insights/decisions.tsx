// decisions.tsx — Insights · Decision log (decision_log SSOT viewer).
//
// Backed by useDecisionLog() (TanStack Query) — no direct api.* calls in the
// body. Row-click + the explicit "Open trail" row action open a Drawer rendering
// decision_inputs and the linkage block (settings_resolution_id, resolved_from).
//
// J pass additions:
//   • Deep-linkable URL params (category / range / scope) via useScopedSearch
//     and useUpdateSearch. Pasting `?category=route_assignment&scope=client`
//     restores the same view.
//   • Time-window chip rail (5m / 1h / 24h / 7d / all) clamps `occurred_at`
//     client-side using the typed `clampByRange` helper.
//   • Scope chip rail (global/tenant/client/sender/source/resource) over
//     `resolved_from` — the canonical override-ladder enum (AGENTS.md
//     "override ladder").
//   • Live-tail toggle subscribes to `api.streamEvidence(cb)` (the canonical
//     evidence stream the data-source already exposes for this very table).
//     Incoming rows are prepended; a "live · n new" pill ticks up.
//   • "View trace" row action passes the row's `correlation_id` via search
//     params so the traces page can preload it via its own `?cor=` reader.
//   • Drawer footer adds "Copy as curl" derived from the row's id (REST GET
//     against decision_log via env placeholders).
//
// ============================================================================
// LIVE-TAIL ENV CONTRACT (W33 closure — mirrors api-gateway Phase F)
// ============================================================================
// The live-tail behaviour is environment-conditional and zero-hardcoded:
//
//   • DEMO mode (default): when `VITE_REALTIME_ENABLED` is unset/`false` OR
//     `getSupabaseClient()` returns null, the surface uses
//     `api.streamEvidence(cb)` (the canonical synthetic evidence stream the
//     data-source exposes for `decision_log`). The "PREVIEW · synthetic
//     stream" pill stays surfaced.
//
//   • LIVE mode: when `VITE_REALTIME_ENABLED=true` AND a Supabase client is
//     available, the surface subscribes to `postgres_changes` on
//     `public.decision_log` via `client.channel('decision_log')`. INSERT
//     payloads are shaped through `shapeDecisionRealtimePayload` and prepended
//     onto the live buffer (capped at 50 rows). The synthetic stream is
//     bypassed.
//
// Both modes obey the same 50-row buffer cap and the same column rendering.
// The cutover is a pure environment change — no source edits required. See
// `apps/console-v2/.env.example` for the env contract and
// `apps/console-v2/src/lib/supabase.ts` for the factory. This is the
// W33 closure of the deferred INSIGHTS P1 (decisions Realtime channel)
// per `__audit__/REAUDIT2/INSIGHTS.md §3` and mirrors the api-gateway
// Phase F2 channel pattern (1:1).
// ============================================================================

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn, type DataTableAction } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { LadderViz } from '@/components/LadderViz';
import { useDecisionLog, useResolutionLog, useResolveSettings, useResourceList } from '@/lib/queries';
import * as api from '@/lib/api';
import { useDrawer } from '@/hooks/useOverlay';
import { useCapability } from '@/lib/identity';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { CAP } from '@/lib/capabilities';
import { getSupabaseClient } from '@/lib/supabase';
import type { DecisionLogEntry, ResolutionLogRow } from '@/types/domain';
import { decisionCategoryLabel } from '@/lib/decision-labels';
import { redactJsonForOperator } from '@/lib/operator-redaction';
import {
  clampByRange,
  clampByScope,
  isDecisionsRealtimeEnabled,
  shapeDecisionRealtimePayload,
  type RangeKey,
  type ScopeKey,
} from './_shared';
import { RangeChips, ScopeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { CodeValue, NamedCode, ScopeName } from './_cells';
import { actionName, fieldName, resourceName } from './_names';
import { useResolvedSettings, useSettingValueText } from './_setting-value';

// W30 — `DecisionLogDirectoryRow` mirrors the SQL view
// `public.v_decision_log_directory`
// (supabase/migrations/202604302810_v_decision_log_directory.sql). Read-only
// projection over decision_log + settings_resolution_log. Consumed
// additively as a header summary chip + drawer linkage cross-reference;
// the canonical SSOT seam for the table list stays
// `useDecisionLog({category})` (api.listDecisionLog).
interface DecisionLogDirectoryRow extends Record<string, unknown> {
  id: string;
  resolved_from: string | null;
  scope_path: unknown;
  scope_category: string | null;
  winning_settings_id: string | null;
  winning_version: number | null;
  age_seconds: number | null;
  has_correlation: boolean;
  has_resolution: boolean;
}

// SCHEMA-DRIFT NOTE (Wave 11 / W11-5 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §6):
// `DecisionLogEntry` (in `types/domain.ts`) now exposes only canonical
// `decision_log` columns:
//   • id, timestamp, decision_category, settings_resolution_id, resource_type,
//     resource_id (all native columns of public.decision_log).
//
// `resolved_from` is NOT a direct column on `public.decision_log`; it is
// projected from a JOIN with `settings_resolution_log.winning_scope_type` and
// is exposed here as an extended row field. The synthetic seed simulates this
// projection so the FE seam stays stable; live mode performs the actual JOIN.
//
// All other fields below are canonical: decision_inputs, correlation_id.
interface DecisionRow extends DecisionLogEntry {
  decision_inputs?: Record<string, unknown>;   // SSOT: decision_log.decision_inputs
  correlation_id?: string;                     // SSOT: decision_log.correlation_id
  resolved_from?: string;                      // PROJECTED: settings_resolution_log.winning_scope_type
}

/** The category in the active language, or the stored lookup label. */
function categoryName(value: unknown, t: Translate): string {
  const row = api.lookupRow('decision_category', String(value ?? ''));
  return decisionCategoryLabel(value, t) ?? row?.label ?? String(value ?? '');
}

function buildCategoryOptions(t: Translate): Array<{ value: string; label: string }> {
  try {
    const list = (api.getLookups('decision_category') || []) as Array<{
      value: string;
      label?: string;
    }>;
    return list.map((c) => ({ value: c.value, label: categoryName(c.value, t) }));
  } catch {
    return [];
  }
}

const DETAIL_STYLE = { display: 'grid', gap: '6px', fontSize: '12px' } as const;

// Why the system chose this: the outcome, the settings behind it, and what it looked
// at. The levels are read only when a decision is open.
function DecisionDetails({
  row: d,
  directoryRow,
}: {
  row: DecisionRow;
  directoryRow: DecisionLogDirectoryRow | undefined;
}) {
  const { t, locale, fmtNumber, fmtRelative } = useI18n();
  const settingValueText = useSettingValueText();
  const resolveSetting = useResolvedSettings(true);
  const resolutions = useResolutionLog();
  const resolution = d.settings_resolution_id
    ? (resolutions.data as ResolutionLogRow[] | undefined)?.find(
        (row) => row.id === d.settings_resolution_id,
      )
    : undefined;
  const ladder = resolution ? resolveSetting(resolution).ladder : null;
  const inputs = Object.entries(
    redactJsonForOperator(d.decision_inputs ?? {}) as Record<string, unknown>,
  );
  const ageSeconds = directoryRow?.age_seconds ?? null;
  const notAvailable = t('common.notAvailable');
  const line = (key: string, value: unknown) => (
    <div>
      {fillNodes(t(`insightsDecisions.drawer.${key}`), {
        value: value == null || value === '' ? notAvailable : <bdi>{String(value)}</bdi>,
      })}
    </div>
  );

  return (
    <div data-testid="decisions-drawer-body">
      <h3 className="eyebrow">{t('insightsDecisions.drawer.decisionSummary')}</h3>
      <div style={DETAIL_STYLE}>
        {line('decision', d.decision_point ?? categoryName(d.decision_category, t))}
        {line('outcome', d.decision_outcome)}
        {line('reason', d.decision_reason)}
        <div>
          {fillNodes(t('insightsDecisions.drawer.resolvedFrom'), {
            value: <ScopeName value={directoryRow?.resolved_from ?? d.resolved_from} />,
          })}
        </div>
      </div>
      {ladder ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {t('insightsDecisions.drawer.levelsHeading')}
          </h3>
          <LadderViz resolution={ladder} />
        </>
      ) : null}
      {inputs.length > 0 ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {t('insightsDecisions.drawer.dataHeading')}
          </h3>
          <div style={DETAIL_STYLE}>
            {inputs.map(([key, value]) => (
              <div key={key}>
                <bdi>{fieldName(key, t, locale)}</bdi>: <bdi>{settingValueText(value)}</bdi>
              </div>
            ))}
          </div>
        </>
      ) : null}
      <h3 className="eyebrow" style={{ marginTop: '12px' }}>
        {t('insightsDecisions.drawer.relatedActivity')}
      </h3>
      <div style={DETAIL_STYLE}>
        {line('policyDecision', d.settings_resolution_id)}
        {line('activityReference', d.correlation_id)}
        {directoryRow ? (
          <>
            {line('scopeCategory', directoryRow.scope_category)}
            {line('policySource', directoryRow.winning_settings_id)}
            {line(
              'policyVersion',
              directoryRow.winning_version == null ? null : fmtNumber(directoryRow.winning_version),
            )}
            <div>
              {fill(t('insightsDecisions.drawer.age'), {
                value: ageSeconds == null ? '—' : fmtRelative(Date.now() - ageSeconds * 1000),
              })}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function DecisionsModule() {
  const navigate = useNavigate();
  const { t, locale, fmtNumber, tCount } = useI18n();
  const drawer = useDrawer();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed
  // gate. Mirrors the existing pattern in `insights/api-gateway.tsx`
  // and `insights/reporting.tsx`. The decision_log read surface follows
  // the observability.read gate used by Insights navigation and registry rows.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const canOpenSettings = useCapability(CAP.SETTINGS_READ);

  // Local state mirrors URL — modules read URL on mount, write URL on change.
  const [category, setCategory] = useState<string>(search.category ?? '');
  const [range, setRange] = useState<RangeKey>(search.range ?? 'all');
  const [scope, setScope] = useState<ScopeKey>(search.scope ?? 'all');
  const [liveOn, setLiveOn] = useState(false);
  const [liveCount, setLiveCount] = useState(0);
  const [liveRows, setLiveRows] = useState<DecisionRow[]>([]);
  // W-Cycle-E2 (P2 #9) — `live_tail_policy.decisions_buffer_size` resolves
  // through the canonical settings ladder. Strict no-fallback: when the
  // policy is missing the live tail retains only the latest single row so the
  // gap is observable but the buffer does not silently exhaust memory.
  const liveTailPolicyResolution = useResolveSettings('live_tail_policy', undefined, { enabled: canRead });
  const liveTailBufferSize = (liveTailPolicyResolution.data?.value as
    | { decisions_buffer_size?: number }
    | undefined)?.decisions_buffer_size;

  // Sync external URL changes (back/forward, paste) into local state.
  useEffect(() => {
    if (search.category !== undefined) {
      setCategory(search.category);
    }
  }, [search.category]);
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);
  useEffect(() => {
    if (search.scope) setScope(search.scope);
  }, [search.scope]);

  const filters = useMemo(() => (category ? { category } : undefined), [category]);
  const { data, isLoading, isError, refetch } = useDecisionLog(filters, { enabled: canRead });

  // W30 — paired projection view `public.v_decision_log_directory`
  // (supabase/migrations/202604302810_v_decision_log_directory.sql) projects
  // resolved_from / has_correlation / has_resolution / age_seconds /
  // scope_category / winning_settings_id / winning_version per decision row.
  // Consumed additively as a header summary chip source — the canonical
  // SSOT seam stays `useDecisionLog`.
  const directoryQuery = useResourceList<DecisionLogDirectoryRow>(
    'decision_log_directory',
    undefined,
    { enabled: canRead },
  );
  const directory = useMemo(
    () => directoryQuery.data?.rows ?? [],
    [directoryQuery.data],
  );
  const directoryById = useMemo(() => {
    const m = new Map<string, DecisionLogDirectoryRow>();
    for (const r of directory) m.set(r.id, r);
    return m;
  }, [directory]);

  const directoryStats = useMemo(() => {
    let withCorrelation = 0;
    let withResolution = 0;
    for (const row of directory) {
      if (row.has_correlation) withCorrelation += 1;
      if (row.has_resolution) withResolution += 1;
    }
    return { total: directory.length, withCorrelation, withResolution };
  }, [directory]);

  const categoryOptions = useMemo(() => buildCategoryOptions(t), [t]);

  // Live tail — subscribe only when toggled ON. Maintains a small buffer of
  // new rows that get prepended into the rendered set; the pill counts them.
  //
  // W33: live-tail is environment-conditional and zero-hardcoded. See the
  // LIVE-TAIL ENV CONTRACT block at the top of this file. The mode is
  // selected once per liveOn-toggle (not per render) by reading
  // `getSupabaseClient()` + `import.meta.env.VITE_REALTIME_ENABLED` so the
  // wiring stays zero-hardcoded and mirrors the api-gateway Phase F2
  // pattern 1:1.
  useEffect(() => {
    if (!canRead || !liveOn) return undefined;

    // W-Cycle-E2 (P2 #9) — buffer cap resolves through canonical
    // `live_tail_policy.decisions_buffer_size`. When missing, the buffer
    // retains only the latest single row (strict no-fallback).
    const cap = liveTailBufferSize ?? 1;
    const client = getSupabaseClient();
    if (isDecisionsRealtimeEnabled(client) && client) {
      // LIVE mode — subscribe to decision_log inserts via Supabase Realtime.
      const channel = client
        .channel('decision_log')
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'decision_log' },
          (payload: { new?: Record<string, unknown> | null }) => {
            const shaped = shapeDecisionRealtimePayload(payload?.new ?? null);
            if (!shaped) return;
            setLiveRows((prev) => [shaped as DecisionRow, ...prev].slice(0, cap));
            setLiveCount((c) => c + 1);
          },
        )
        .subscribe();
      return () => {
        // Detach in both shapes (newer realtime APIs return a Promise from
        // removeChannel; older ones expose .unsubscribe directly).
        try {
          if (typeof (channel as { unsubscribe?: () => unknown }).unsubscribe === 'function') {
            (channel as { unsubscribe: () => unknown }).unsubscribe();
          }
          const remove = (client as { removeChannel?: (c: unknown) => unknown }).removeChannel;
          if (typeof remove === 'function') remove.call(client, channel);
        } catch {
          // intentional: tear-down is best-effort.
        }
      };
    }

    // DEMO mode — synthetic evidence stream fallback (preview/no-env path).
    const unsubscribe = api.streamEvidence((entry) => {
      setLiveRows((prev) => [entry as DecisionRow, ...prev].slice(0, cap));
      setLiveCount((c) => c + 1);
    });
    return () => {
      try {
        unsubscribe?.();
      } catch {
        /* swallow — subscriber teardown should never throw */
      }
    };
  }, [canRead, liveOn, liveTailBufferSize]);

  // Reset the live counter when the live toggle changes.
  const liveStartedRef = useRef(false);
  useEffect(() => {
    if (liveOn && !liveStartedRef.current) {
      liveStartedRef.current = true;
      setLiveCount(0);
    } else if (!liveOn) {
      liveStartedRef.current = false;
    }
  }, [liveOn]);

  const baseRows = useMemo<DecisionRow[]>(() => {
    const list = (data as DecisionRow[]) ?? [];
    // The deciding level can live only in the directory view, so fill it in before
    // the level filter reads it.
    return [...liveRows, ...list].map((row) =>
      row.resolved_from
        ? row
        : { ...row, resolved_from: directoryById.get(String(row.id))?.resolved_from ?? undefined },
    );
  }, [data, liveRows, directoryById]);

  const filteredRows = useMemo<DecisionRow[]>(() => {
    let out = baseRows;
    // `timestamp` is the canonical `decision_log.timestamp` column (renamed
    // from FE-side `occurred_at` per W11-5 schema-drift closure).
    out = clampByRange(out, 'timestamp', range);
    // `resolved_from` is a JOIN-projected field; see DecisionRow note above.
    out = clampByScope(out, 'resolved_from', scope);
    return out;
  }, [baseRows, range, scope]);

  const openSetting = useCallback(
    (d: DecisionRow) => {
      const setting = directoryById.get(String(d.id))?.scope_category;
      void navigate({
        to: '/platform/config',
        search: (setting ? { category: setting } : undefined) as never,
      });
    },
    [directoryById, navigate],
  );
  const openActivityHistory = useCallback(
    (d: DecisionRow) => {
      const cor = d.correlation_id;
      void navigate({ to: '/insights/traces', search: cor ? { cor } : undefined });
    },
    [navigate],
  );

  const openDrawer = useCallback(
    (d: DecisionRow) => {
      drawer.open({
        title: fillNodes(t('insightsDecisions.drawer.title'), { id: <bdi>{d.id}</bdi> }),
        size: 'lg',
        body: <DecisionDetails row={d} directoryRow={directoryById.get(String(d.id))} />,
        footer: (
          <>
            {canOpenSettings ? (
              <button type="button" className="btn btn--sm" onClick={() => openSetting(d)}>
                {t('insightsDecisions.actions.openScopeLadder')}
              </button>
            ) : null}
            {d.correlation_id ? (
              <button type="button" className="btn btn--sm" onClick={() => openActivityHistory(d)}>
                {t('insightsDecisions.actions.openActivityHistory')}
              </button>
            ) : null}
          </>
        ),
      });
    },
    [drawer, directoryById, canOpenSettings, openSetting, openActivityHistory, t],
  );

  const onCategoryChange = (next: string) => {
    setCategory(next);
    updateSearch({ category: next || undefined });
  };
  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === 'all' ? undefined : next });
  };
  const onScopeChange = (next: ScopeKey) => {
    setScope(next);
    updateSearch({ scope: next === 'all' ? undefined : next });
  };

  // Not every read returns what was chosen; the column appears when one does.
  const hasOutcomes = filteredRows.some((row) => Boolean(row.decision_outcome));

  const columns = useMemo<Array<DataTableColumn<DecisionRow>>>(
    () => [
      // canonical column on public.decision_log
      { key: 'timestamp', label: t('insightsDecisions.columns.when'), format: 'datetime', sortable: true },
      // The category list above the table filters this column.
      {
        key: 'decision_category',
        label: t('insightsDecisions.columns.category'),
        lookup: 'decision_category',
        sortable: true,
        searchText: (row) => categoryName(row.decision_category, t),
        render: (raw) => <span>{categoryName(raw, t)}</span>,
      },
      {
        key: 'resource_type',
        label: t('insightsDecisions.columns.resource'),
        sortable: true,
        filterable: true,
        searchText: (row) => resourceName(row.resource_type, t, locale),
        render: (raw) => (raw ? resourceName(raw, t, locale) : '—'),
      },
      {
        key: 'resource_id',
        label: t('insightsDecisions.columns.id'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
      ...(hasOutcomes
        ? [
            {
              key: 'decision_outcome',
              label: t('insightsDecisions.columns.outcome'),
              sortable: true,
              filterable: true,
              render: (raw: unknown) =>
                raw ? <NamedCode name={actionName(raw, t, locale)} code={String(raw)} /> : '—',
            },
          ]
        : []),
      // projected from settings_resolution_log.winning_scope_type (see DecisionRow note)
      {
        key: 'resolved_from',
        label: t('insightsDecisions.columns.scope'),
        sortable: true,
        render: (raw) => <ScopeName value={raw} />,
      },
      {
        key: 'settings_resolution_id',
        label: t('insightsDecisions.columns.resolution'),
        mono: true,
        render: (raw) => <CodeValue value={raw} />,
      },
    ],
    [t, locale, hasOutcomes],
  );

  const rowActions = useMemo<Array<DataTableAction<DecisionRow>>>(
    () => [
      { label: t('insightsDecisions.actions.openTrail'), icon: 'eye', onClick: openDrawer },
      {
        label: t('insightsDecisions.actions.openActivityHistory'),
        icon: 'trace_tree',
        onClick: openActivityHistory,
      },
      {
        label: t('insightsDecisions.actions.openScopeLadder'),
        icon: 'layers',
        onClick: openSetting,
      },
    ],
    [openActivityHistory, openDrawer, openSetting, t],
  );

  // W33 — stream-mode reflection for the page-header pill (re-read on every
  // render so it stays in sync with env changes during HMR; the underlying
  // client is memoized inside the factory). Mirrors the api-gateway Phase F2
  // pill so operators see PREVIEW vs LIVE on the decisions surface too.
  const realtimeMode = isDecisionsRealtimeEnabled(getSupabaseClient());

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="decisionLog" />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={fillNodes(t('insightsDecisions.states.deniedHint'), {
            capability: <bdi>{CAP.OBSERVABILITY_READ}</bdi>,
          })}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="decisionLog"
        pills={[
          <Chip
            key="src"
            label={t('insightsDecisions.pills.source')}
            kind="neutral"
            size="xs"
            className="mono"
          />,
          // W30 — Directory summary pill, sourced from
          // `public.v_decision_log_directory` (joined decision_log +
          // settings_resolution_log). Surfaces correlation/resolution
          // coverage so operators can spot trace-coverage gaps.
          directoryStats.total > 0 ? (
            <Chip
              key="directory"
              label={fill(t('insightsDecisions.pills.directorySummary'), {
                linked: fmtNumber(directoryStats.withCorrelation),
                total: fmtNumber(directoryStats.total),
                resolved: fmtNumber(directoryStats.withResolution),
              })}
              kind="info"
              size="xs"
              className="mono"
              data-testid="decision-directory-pill"
              title={t('insightsDecisions.pills.directorySummaryTitle')}
            />
          ) : null,
          // W33 — stream-mode pill (PREVIEW vs LIVE) so operators can tell at
          // a glance whether the live-tail is reading the synthetic seed
          // generator or a real Supabase Realtime channel on
          // `public.decision_log`. Mirrors the api-gateway Phase F2 contract.
          realtimeMode ? (
            <Chip
              key="stream-mode"
              label={t('insightsDecisions.pills.liveStream')}
              kind="good"
              size="xs"
              className="mono"
              title={t('insightsDecisions.pills.liveStreamTitle')}
              data-testid="decisions-stream-mode"
            />
          ) : (
            <Chip
              key="stream-mode"
              label={t('insightsDecisions.pills.previewStream')}
              kind="info"
              size="xs"
              className="mono"
              title={t('insightsDecisions.pills.previewStreamTitle')}
              data-testid="decisions-stream-mode"
            />
          ),
          liveOn ? (
            <Chip
              key="live"
              label={tCount('insightsDecisions.pills.liveNew', liveCount)}
              kind="good"
              size="xs"
              className="mono"
            />
          ) : (
            <Chip
              key="live"
              label={t('insightsDecisions.pills.liveOff')}
              kind="neutral"
              size="xs"
              className="mono"
            />
          ),
        ]}
        actions={[]}
      />

      <div className="view-bar">
        <div className="view-bar__group">
          <label className="eyebrow" htmlFor="decisions-category">
            {t('insightsDecisions.filters.category')}
          </label>
          <select
            id="decisions-category"
            value={category}
            onChange={(e) => onCategoryChange(e.target.value)}
          >
            <option value="">{t('insightsDecisions.filters.allCategories')}</option>
            {categoryOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <RangeChips
          value={range}
          onChange={onRangeChange}
          label={t('insightsDecisions.filters.timeRange')}
        />
        <ScopeChips
          value={scope}
          onChange={onScopeChange}
          label={t('insightsDecisions.filters.scope')}
        />
        <div className="view-bar__spacer" />
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          aria-pressed={liveOn}
          onClick={() => setLiveOn((v) => !v)}
          title={t('insightsDecisions.liveToggle.title')}
          data-testid="decisions-live-toggle"
        >
          {liveOn ? t('insightsDecisions.liveToggle.pause') : t('insightsDecisions.liveToggle.start')}
        </button>
      </div>

      {isError ? (
        <StateView
          kind="error"
          hint={t('insightsDecisions.states.errorHint')}
          onRetry={() => void refetch()}
        />
      ) : isLoading || !data ? (
        <StateView kind="loading" hint={t('insightsDecisions.states.loadingHint')} />
      ) : (
        <DataTable<DecisionRow>
          columns={columns}
          rows={filteredRows}
          viewKey="decision_log"
          entityKind="decision"
          onRowClick={openDrawer}
          rowActions={rowActions}
          emptyText={t('insightsDecisions.states.emptyHint')}
        />
      )}

      {drawer.node}
    </div>
  );
}
