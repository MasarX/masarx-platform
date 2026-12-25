// reporting.tsx — Insights · Reporting (KPI dashboards).
//
// Phase F1 / CLAIM-INSIGHTS-REPORTING. Every grouped card on this surface now
// resolves through the canonical KPI catalog + daily rollups projection in
// supabase/migrations/202601311830_kpi_catalog_rollups_v1.sql:
//   • public.kpi_definitions   (canonical key + name + unit + tone thresholds)
//   • public.kpi_rollups_daily (canonical value_num + numerator + denominator)
//
// W50 — The card list is row-driven from the canonical `kpi_definitions`
// resource (`useResourceList<KpiDefinitionRow>('kpi_definitions')`). Section
// eyebrows derive from the canonical `kpi_group` lookup so adding/removing a
// KPI requires only updating the canonical seed/migration — no parallel
// FE registry. The hook `useKpiRollup(definition_key, { scope })` resolves
// each card's value, tone and delta string via `compute_kpi_rollup_v1`
// (data-source adapter; the production swap-seam routes through
// `client.rpc(...)`). Tenant scope is pulled from `useIdentity()` so every
// read is isolated to the caller's organization (RLS-safe; no hardcoded
// tenant ids).
//
// The previous static/proj `source` chip is gone — all cards now render the
// `proj` (canonical projection) state because every value comes from the
// canonical projection. If a definition_key has no rollup row, the card
// renders "—" with neutral tone instead of inventing a literal number.
//
// Capability gate: surface-level `insights.read` (declared in registry.js
// capabilities array; navigation.js `insights → reporting`).

import { useMemo, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { KPICard, type KPITone } from '@/components/KPICard';
import { StateView } from '@/components/StateView';
import { useDashboardPeriodFigures, useKpiRollup, useResourceList } from '@/lib/queries';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useIdentity, useCapability } from '@/lib/identity';
import type { KpiRollupResolution } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { getLookups, lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { useFmtDate } from '../customers/customer-dates';
import { PeriodFigureCards } from '../period-figures';
import { InsightsTabs } from './_tabs';

// W30 — `KpiRollupDirectoryRow` mirrors the SQL view
// `public.v_kpi_rollup_directory` (supabase/migrations/202604302800_v_kpi_rollup_directory.sql).
// Read-only projection; consumed additively as a freshness / catalog summary
// chip source. The canonical SSOT seam for per-card resolution stays
// `useKpiRollup(definition_key, { scope })` (compute_kpi_rollup_v1 + the base
// kpi_definitions / kpi_rollups_daily tables).
interface KpiRollupDirectoryRow extends Record<string, unknown> {
  id: string;
  kpi_key: string;
  kpi_label: string | null;
  group_label: string | null;
  format: string | null;
  value_num: number | null;
  scope_label: string | null;
  is_active: boolean;
  is_fresh: boolean;
  is_stale: boolean;
  has_rollup: boolean;
  /** The day the value was worked out for. */
  day?: string | null;
  /** Recent values, oldest first, when the read has them. */
  spark?: unknown;
}

// W50 — KPI card catalog derives from canonical `kpi_definitions` resource
// (already registered in data-source.ts; mirrors public.kpi_definitions). The
// previous parallel registry of 12 hardcoded definition_key + group bindings
// is gone — every card now resolves from the canonical row's `key` and the
// `definition.group` jsonb projection. Group section labels resolve from the
// canonical `kpi_group` lookup (lookupRow('kpi_group', group)?.label).
//
// Adding or removing a card now requires only updating the canonical
// kpi_definitions seed/migration; the FE no longer has to know about the
// individual KPIs. Active-only filtering keeps deactivated rows out of the
// surface without a parallel allow-list.
interface KpiDefinitionRow extends Record<string, unknown> {
  /** SSOT: kpi_definitions.id */
  id: string;
  /** SSOT: kpi_definitions.key (matches kpi_rollups_daily.kpi_key). */
  key: string;
  /** SSOT: kpi_definitions.name */
  name?: string;
  /** SSOT: kpi_definitions.is_active */
  is_active?: boolean;
  /** SSOT: kpi_definitions.definition jsonb (carries `group` etc.). */
  definition?: Record<string, unknown>;
}

type KpiGroup = string;
interface KpiCardDef {
  definition_key: string;
  name: string;
  group: KpiGroup;
  target: KpiTarget | null;
}

/** The value a definition itself calls good, and which side of it is good. */
interface KpiTarget {
  value: number;
  direction: 'atLeast' | 'atMost';
}

function targetOfDefinition(row: KpiDefinitionRow): KpiTarget | null {
  const block = row.definition?.['tone_thresholds'] as Record<string, unknown> | undefined;
  if (typeof block?.good_at_or_above === 'number') {
    return { value: block.good_at_or_above, direction: 'atLeast' };
  }
  if (typeof block?.good_at_or_below === 'number') {
    return { value: block.good_at_or_below, direction: 'atMost' };
  }
  return null;
}

const TARGET_STATUS: Partial<Record<KPITone, 'onTarget' | 'watch' | 'offTarget'>> = {
  good: 'onTarget',
  warn: 'watch',
  danger: 'offTarget',
};

/** A trend line needs at least two values. */
function trendValues(spark: unknown): number[] | undefined {
  if (!Array.isArray(spark) || spark.length < 2) return undefined;
  return spark.every((value) => typeof value === 'number') ? (spark as number[]) : undefined;
}

function groupOfDefinition(row: KpiDefinitionRow): string {
  const g = row.definition?.['group'];
  return typeof g === 'string' && g.length > 0 ? g : '';
}

// Labels live in the catalog under dashboard.range.<id>, shared with Home.
const PERIODS = { '24h': 1_440, '7d': 10_080, '30d': 43_200 } as const;
type Period = keyof typeof PERIODS;

/** Operations counted from the records themselves over the picked period. */
function PeriodStrip({ organizationId }: { organizationId: string | null }): ReactElement | null {
  const { t } = useI18n();
  const [period, setPeriod] = useState<Period>('7d');
  const { data, isLoading, isError, refetch } = useDashboardPeriodFigures(PERIODS[period], organizationId);
  if (data && data.figures.length === 0) return null;
  return (
    <section aria-label={t('insightsReporting.periodFigures')}>
      <div className="section-eyebrow" style={SECTION_HEADER_STYLE}>
        <span>{t('insightsReporting.periodFigures')}</span>
        <select
          className="dt-inline-input"
          style={{ width: 'auto' }}
          aria-label={t('insightsCommon.timeRange')}
          value={period}
          onChange={(event) => setPeriod(event.target.value as Period)}
        >
          {(Object.keys(PERIODS) as Period[]).map((key) => (
            <option key={key} value={key}>
              {t(`dashboard.range.${key}`)}
            </option>
          ))}
        </select>
      </div>
      {isError ? (
        <StateView
          kind="error"
          hint={t('insightsReporting.states.errorHint')}
          onRetry={() => void refetch()}
        />
      ) : isLoading || !data ? (
        <StateView kind="loading" />
      ) : (
        <div className="kpi-strip" data-testid="kpi-strip-canonical">
          <PeriodFigureCards figures={data.figures} />
        </div>
      )}
    </section>
  );
}

const SECTION_HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
};

const TARGET_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '6px',
};

interface KpiRollupCardProps {
  card: KpiCardDef;
  scopeOrgId: string | null;
  trend?: number[];
  /** Set when the figure is more than a day old: the day it stands for. */
  staleDay?: string | null;
}

/**
 * Renders a single KPI card driven by `useKpiRollup`. Stays a tiny leaf
 * component so each card is its own React Query subscription — invalidating
 * one rollup (e.g. a worker job rolling forward) doesn't refetch the others.
 */
function KpiRollupCard({ card, scopeOrgId, trend, staleDay }: KpiRollupCardProps): ReactElement {
  const { t, fmtNumber } = useI18n();
  const fmtDate = useFmtDate();
  const { data, isLoading, isError } = useKpiRollup(card.definition_key, {
    scope: { organization_id: scopeOrgId },
  });
  const tone = resolveTone(data, isLoading, isError);
  const status = card.target && data?.value_num != null ? TARGET_STATUS[tone] : undefined;
  const target =
    card.target && data
      ? fillNodes(t(`insightsReporting.target.${card.target.direction}`), {
          value: <bdi>{formatKpiValue(card.target.value, data.format, fmtNumber, t)}</bdi>,
        })
      : null;
  const asOf = staleDay && data?.value_num != null ? fmtDate(staleDay) : null;
  const details: ReactNode = (
    <>
      {status || target ? (
        <span style={TARGET_ROW_STYLE}>
          {status ? (
            <Chip label={t(`insightsReporting.target.${status}`)} kind={tone} size="xs" />
          ) : null}
          {target ? <span>{target}</span> : null}
        </span>
      ) : null}
      {data?.delta ? (
        <span style={{ display: 'block' }}>
          <bdi>{data.delta}</bdi>
        </span>
      ) : null}
      {asOf ? (
        <span style={{ display: 'block' }}>
          {fillNodes(t('insightsReporting.asOf'), { date: <bdi>{asOf}</bdi> })}
        </span>
      ) : null}
    </>
  );
  return (
    <div data-testid={`kpi-card-${card.definition_key}`} style={{ display: 'contents' }}>
      <KPICard
        label={catalogLabel(t, 'insightsReporting.kpi', card.definition_key) ?? data?.label ?? card.name}
        value={renderKpiValue(data, isLoading, isError, fmtNumber, t)}
        tone={tone}
        delta={status || target || data?.delta || asOf ? details : undefined}
        spark={trend}
      />
    </div>
  );
}

// W-Cycle-E (P2 #10) — kpi format taxonomy (suffix + decimals) is row-driven
// via the canonical `kpi_format` lookup catalog (lookups.js). Replaces the
// prior inline `switch (data.format) { case 'percent': ... }` block, so
// adding a new format ("currency_sar"/"per_thousand"/...) is a lookup
// mutation rather than a code change. Missing canonical row falls through
// to numeric formatting so the operator still sees the value.
function renderKpiValue(
  data: KpiRollupResolution | undefined,
  isLoading: boolean,
  isError: boolean,
  fmtNumber: (n: number) => string,
  t: Translate,
): string {
  if (isLoading) return '…';
  if (isError || !data || data.value_num === null) return '—';
  return formatKpiValue(data.value_num, data.format, fmtNumber, t);
}

function formatKpiValue(
  value: number,
  format: string,
  fmtNumber: (n: number) => string,
  t: Translate,
): string {
  const meta = (lookupRow('kpi_format', format)?.metadata ?? null) as
    | { suffix?: string; decimals?: number | null }
    | null;
  if (!meta) {
    // Missing canonical row — numeric default with 2-decimal precision so the
    // operator still sees the underlying value while the gap surfaces
    // through the missing lookup row (catch in pgTAP/lookup-parity test).
    return fmtNumber(roundTo(value, 2));
  }
  const decimals = meta.decimals;
  const formatted =
    decimals == null
      ? fmtNumber(Math.round(value))
      : fmtNumber(roundTo(value, decimals));
  if (!meta.suffix) return formatted;
  const formatKey = `insightsReporting.format.${format}`;
  const template = t(formatKey);
  if (template !== formatKey) {
    return fill(template, { value: formatted });
  }
  return `${formatted}${meta.suffix}`;
}

function resolveTone(
  data: KpiRollupResolution | undefined,
  isLoading: boolean,
  isError: boolean,
): KPITone {
  if (isLoading) return 'neutral';
  if (isError || !data) return 'neutral';
  return (data.tone as KPITone) ?? 'neutral';
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function ReportingModule(): ReactElement {
  const { t, fmtNumber, tCount } = useI18n();
  const { user, currentTenantId } = useIdentity();
  const scopeOrgId = currentTenantId() ?? user?.organization_id ?? null;
  const canRead = useCapability(CAP.INSIGHTS_READ);

  // W30 — paired projection view `public.v_kpi_rollup_directory`
  // (supabase/migrations/202604302800_v_kpi_rollup_directory.sql) surfaces
  // per-definition derivations: kpi_label / group_label / format / scope_label
  // (resolved from definition jsonb + dimensions JSONB), plus lifecycle
  // booleans (is_active / is_fresh / is_stale / has_rollup). Consumed
  // additively as a freshness indicator chip source — the canonical
  // per-card resolution path stays `useKpiRollup(definition_key)`.
  const directoryQuery = useResourceList<KpiRollupDirectoryRow>('kpi_rollup_directory', undefined, {
    enabled: canRead,
  });
  const directory = useMemo(
    () => directoryQuery.data?.rows ?? [],
    [directoryQuery.data],
  );

  const directoryStats = useMemo(() => {
    let total = 0;
    let active = 0;
    let withRollup = 0;
    let fresh = 0;
    let stale = 0;
    for (const row of directory) {
      total += 1;
      if (row.is_active) active += 1;
      if (row.has_rollup) withRollup += 1;
      if (row.is_fresh) fresh += 1;
      if (row.is_stale) stale += 1;
    }
    return { total, active, withRollup, fresh, stale };
  }, [directory]);

  // W50 — Card catalog resolves from canonical `kpi_definitions` resource
  // (active rows only). Order is determined by canonical seed order; cards
  // populate within each group as definitions load. No parallel registry.
  const definitionsQuery = useResourceList<KpiDefinitionRow>('kpi_definitions', undefined, {
    enabled: canRead,
  });
  const definitions = useMemo<KpiDefinitionRow[]>(
    () => (definitionsQuery.data?.rows ?? []).filter((d) => d.is_active !== false),
    [definitionsQuery.data],
  );

  // Group section ordering derives from the canonical `kpi_group` lookup so
  // the section eyebrows render synchronously (independent of the async
  // kpi_definitions query). Cards within each group populate from the
  // canonical kpi_definitions rows as the query resolves.
  const groupOrder = useMemo<string[]>(() => {
    const rows = (getLookups('kpi_group') ?? []) as Array<{ value: string }>;
    return rows.map((r) => r.value);
  }, []);

  const groups = useMemo<Record<string, KpiCardDef[]>>(() => {
    const groupsOut: Record<string, KpiCardDef[]> = {};
    for (const g of groupOrder) groupsOut[g] = [];
    for (const row of definitions) {
      const group = groupOfDefinition(row);
      if (!group || !row.key) continue;
      if (!groupsOut[group]) groupsOut[group] = [];
      groupsOut[group].push({
        definition_key: row.key,
        name: row.name || humanizeToken(row.key),
        group,
        target: targetOfDefinition(row),
      });
    }
    return groupsOut;
  }, [definitions, groupOrder]);

  const trendByKey = useMemo(
    () => new Map(directory.map((row) => [row.kpi_key, trendValues(row.spark)])),
    [directory],
  );

  const staleDayByKey = useMemo(
    () => new Map(directory.map((row) => [row.kpi_key, row.is_stale ? row.day : null])),
    [directory],
  );

  // The page filter: one area at a time, or everything.
  const [area, setArea] = useState('all');
  // An organization without figures for an area does not see an empty one.
  const filledGroups = groupOrder.filter((group) => groups[group]?.length);
  const shownGroups = area === 'all' ? filledGroups : filledGroups.filter((group) => group === area);

  // W50 — Group labels resolve via canonical `kpi_group` lookup with locale
  // catalog translation. Returns the raw key (with first-letter uppercase
  // fallback) when the canonical row is missing so the operator sees the gap
  // rather than a silent neutral default.
  function groupLabel(group: string): string {
    if (!group) return '—';
    const row = lookupRow('kpi_group', group);
    const fallback = row?.label || group.charAt(0).toUpperCase() + group.slice(1);
    return t(`insightsReporting.groups.${group}`, fallback);
  }

  const freshnessLabel =
    directoryStats.stale > 0
      ? fill(t('insightsReporting.pills.freshnessWithStale'), {
          fresh: fmtNumber(directoryStats.fresh),
          total: fmtNumber(directoryStats.total),
          stale: tCount('insightsReporting.pills.staleCount', directoryStats.stale),
        })
      : fill(t('insightsReporting.pills.freshness'), {
          fresh: fmtNumber(directoryStats.fresh),
          total: fmtNumber(directoryStats.total),
        });

  const freshnessTitle = fill(t('insightsReporting.pills.freshnessTitle'), {
    fresh: fmtNumber(directoryStats.fresh),
    withRollup: fmtNumber(directoryStats.withRollup),
    active: tCount('insightsReporting.pills.activeDefinitionCount', directoryStats.active),
  });

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="reporting" />
        <StateView
          kind="denied"
          capability={CAP.INSIGHTS_READ}
          hint={t('insightsReporting.states.deniedHint')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="reporting"
        pills={[
          <Chip
            key="src"
            label={t('insightsReporting.pills.sourceLabel')}
            kind="good"
            size="xs"
            title={t('insightsReporting.pills.sourceTitle')}
          />,
          // W30 — Freshness summary pill, sourced from
          // `public.v_kpi_rollup_directory` (joined kpi_definitions +
          // most-recent kpi_rollups_daily). Surfaces fresh/total + stale
          // counts so operators can spot rollup-worker lag at a glance.
          directoryStats.total > 0 ? (
            <Chip
              key="freshness"
              label={freshnessLabel}
              kind={directoryStats.stale > 0 ? 'warn' : 'good'}
              size="xs"
              data-testid="kpi-freshness-pill"
              title={freshnessTitle}
            />
          ) : null,
        ]}
        actions={[]}
      />

      {definitionsQuery.isError ? (
        <StateView
          kind="error"
          hint={t('insightsReporting.states.errorHint')}
          onRetry={() => void definitionsQuery.refetch()}
        />
      ) : definitionsQuery.isLoading ? (
        <StateView kind="loading" hint={t('insightsReporting.states.loadingHint')} />
      ) : (
        <InsightsTabs
          label={t('insightsReporting.areaFilter')}
          value={area}
          onChange={setArea}
          tabs={[
            { key: 'all', label: t('common.all'), count: definitions.length },
            ...filledGroups.map((group) => ({
              key: group,
              label: groupLabel(group),
              count: groups[group]?.length ?? 0,
            })),
          ]}
        >
          {area === 'all' ? <PeriodStrip organizationId={scopeOrgId} /> : null}

          <div data-testid="kpi-rollup-groups">
            {shownGroups.map((groupKey) => {
              const cards = groups[groupKey] ?? [];
              return (
                <section key={groupKey} aria-label={groupLabel(groupKey)}>
                  <div
                    style={SECTION_HEADER_STYLE}
                    className="section-eyebrow"
                    data-testid={`kpi-group-${groupKey}`}
                  >
                    <span>{groupLabel(groupKey)}</span>
                    <Chip
                      label={t('insightsReporting.pills.sourceLabel')}
                      kind="good"
                      size="xs"
                      title={t('insightsReporting.pills.groupSourceTitle')}
                    />
                  </div>
                  <div className="kpi-strip" style={{ borderTop: '1px solid var(--line)' }}>
                    {cards.map((c) => (
                      <KpiRollupCard
                        key={c.definition_key}
                        card={c}
                        staleDay={staleDayByKey.get(c.definition_key)}
                        trend={trendByKey.get(c.definition_key)}
                        scopeOrgId={scopeOrgId}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </InsightsTabs>
      )}
    </div>
  );
}
