// platform/feature-flags.tsx — CLAIM-PLATFORM-FLAGS (Wave 3, Phase C).
//
// Operator feature-flag management surface — LaunchDarkly / Unleash /
// GrowthBook parity. DataTable + Editor drawer with `<LadderViz>` so the
// per-scope override path (Global → Tenant → Client → Sender) renders from the
// canonical `targeting.scopes` payload without fabricating ladder data at
// render time.
//
// Backend invariants honored:
//   - Reads via `useResourceList<FeatureFlag>('feature_flag_summary')` — the
//     paired projection view `public.v_feature_flag_summary` (W6-6 / W11-3).
//     RLS gated by `feature_flags.read`. SSOT remains `public.feature_flags`.
//   - All write actions (`New flag`, `Bulk toggle`, drawer mutations,
//     `Engage/Release kill switch`) are gated by `feature_flags.write` via the
//     shared `<Button capability={CAP.FEATURE_FLAGS_WRITE}>`. Buttons disabled +
//     CapabilityLock chip surfaces when the role lacks the capability — no
//     inline gate code in this module.
//   - Who gets a flag is decided by public.feature_flag_matches_v1: off means
//     off for everyone, then the closest chosen group in `targeting.scopes`
//     wins, then `rollout_percentage` picks whole organizations.
//
// Operator UX:
//   - KPI strip and matching tabs: all / rolling out / on / off / stopped.
//   - Page-header actions: "New flag" + "Bulk toggle" (both capability-gated).
//   - DataTable columns: plain name with the key under it, who it is on for,
//     state, owners, last change. "Stopped" always wins over the stored status.
//   - Editor drawer (5 tabs): Rollout (on or off, share of organizations) ·
//     Who gets it (LadderViz + chosen groups + pages) · History · Emergency stop · Details.

import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { Dot } from '@/components/Dot';
import { Icon } from '@/components/Icon';
import { KPICard } from '@/components/KPICard';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { LadderViz } from '@/components/LadderViz';
import { ReferencePicker } from '@/components/ReferencePicker';
import { PageHeader } from '@/components/PageHeader';
import { ScopePill } from '@/components/ScopePill';
import { StateView } from '@/components/StateView';
import {
  DataTable,
  type DataTableColumn,
  type DataTableAction,
  type DataTableBulkAction,
} from '@/components/DataTable';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import {
  useResourceList,
  useCreateFeatureFlag,
  useUpdateFeatureFlag,
  useSetFeatureFlagOverride,
  useEngageKillSwitch,
  useReleaseKillSwitch,
  useToggleFeatureFlag,
  useSetRollout,
  useBulkToggleFeatureFlags,
  useResolveSettings,
} from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { ROUTE_TITLES } from '@/lib/route-meta';
import { CAP } from '@/lib/capabilities';
import { lookupRow } from '@/lib/api';
import type { ScopeType, SettingsResolution } from '@/types/domain';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import { ToolTabPanel, ToolTabs } from './tool-tabs';

type SettingsResolutionStep = SettingsResolution['ladder_path'][number];

/** The list each kind of group is picked from. A kind without a list here cannot be chosen by name. */
const GROUP_RESOURCES: Record<string, string> = { tenant: 'organizations', client: 'clients', sender: 'senders', user: 'users' };

/** Pages a flag can keep off. The dashboard and the releases page are always there. */
const FLAG_SCREENS = Object.keys(ROUTE_TITLES).filter((path) => path !== '/' && path !== '/platform/releases');

// ---------- Domain types (UI-shaped) ----------
//
// W10-5 schema-drift remediation (PLATFORM §4) — Wave 6 / W6-6 closed the
// FeatureFlag drift via a backend projection rather than an FE rename. The
// canonical SSOT is the additive read-only view
// `public.v_feature_flag_summary` (migration 202604300100), which projects
// `public.feature_flags` (`name/enabled/rollout_percentage/conditions/...`)
// onto this exact FE-friendly shape:
//   • feature_flags.name                         → key
//   • initcap(replace(name, '_', ' '))           → label (humanized)
//   • CASE on (enabled, rollout_percentage)      → status ('on'/'off'/'percentage')
//   • jsonb_build_object('summary','scopes')     → targeting
//   • NOT enabled AND stopped_at is set          → kill_switch
//   • COALESCE(conditions->'owners', '[]')       → owners
//   • updated_at                                 → last_updated_at
//   • conditions->>'last_updated_by_user_id'     → last_updated_by_user_id
// All previously REMOVE/RENAME-flagged FE fields (label/kill_switch/owners/
// last_updated_at/last_updated_by_user_id) are now backed by this view, and
// `key` aliases the canonical `name` column. Mutations stay on the canonical
// `create_feature_flag_v1`, `update_feature_flag_v1`,
// `toggle_feature_flag_v1`, and `bulk_toggle_feature_flags_v1` RPCs.
// See __audit__/SCHEMA-DRIFT/PLATFORM.md §4 and the view migration for the
// authoritative projection contract.
// W-Cycle-E2 (P1 #3) — `scope_type` is now sourced as a wider `string` so the
// row interface can absorb any ladder tier registered in
// `scope_type_registry` (currently global/tenant/client/sender, but extensible
// to source/resource/...). The previous literal union was flagged as active
// "deferred coupling" — closed by widening here. Consumers that need to
// re-narrow MUST use canonical resolvers (e.g. `useResourceList<ScopeTypeRegistryRow>('scope_type_registry')`)
// instead of literal-type narrowing. AGENTS.md §2 (ZERO HARDCODING) +
// §4 (SSOT).
interface FeatureFlagScopeOverride {
  scope_type: string;
  scope_id: string;
  enabled: boolean;
  rollout_pct: number;
  expires_at?: string | null;
  reason?: string;
}

interface FeatureFlagTargeting {
  summary: string;
  scopes: FeatureFlagScopeOverride[];
  overrides?: FeatureFlagScopeOverride[];
  /** Console pages that show only where the flag is on. */
  screens?: string[];
}

interface FeatureFlag extends Record<string, unknown> {
  id: string;
  key: string;                         // SSOT: v_feature_flag_summary.key (= feature_flags.name)
  label: string;                       // SSOT: v_feature_flag_summary.label (humanized name)
  description?: string;                // SSOT: feature_flags.description
  status: 'on' | 'off' | 'percentage'; // SSOT: v_feature_flag_summary.status (CASE)
  rollout_percentage: number;          // SSOT: feature_flags.rollout_percentage
  targeting: FeatureFlagTargeting;     // SSOT: v_feature_flag_summary.targeting (jsonb_build_object)
  scope_type: string;                  // SSOT: feature_flags.scope_type (any registered ladder tier; widened from literal union — P1 #3)
  scope_id: string;                    // SSOT: feature_flags.scope_id
  kill_switch: boolean;                // SSOT: v_feature_flag_summary.kill_switch (stopped, not just off)
  owners?: string[];                   // SSOT: v_feature_flag_summary.owners (conditions->'owners')
  last_updated_at?: string;            // SSOT: v_feature_flag_summary.last_updated_at (= updated_at)
  last_updated_by_user_id?: string;    // SSOT: v_feature_flag_summary.last_updated_by_user_id
}

// ---------- Helpers ----------

// W54-D — status pill tone + label resolve through canonical
// `feature_flag_status` lookup rows (seeded by platform-flags.js Object.assign
// extension). Kill-switch always overrides to `danger` per the platform
// invariant. Missing canonical row falls through to `danger` so the
// gap is visible to operators rather than silently masked. AGENTS.md §2 (ZERO
// HARDCODING) + §4 (SSOT).
function statusKind(status: FeatureFlag['status'], killSwitch: boolean): ChipKind {
  if (killSwitch) return 'danger';
  const row = lookupRow('feature_flag_status', status);
  return ((row?.tone as ChipKind | undefined) ?? 'danger');
}

function statusLabel(status: FeatureFlag['status'], t: Translate): string {
  return (
    catalogLabel(t, 'platformFeatureFlags.statuses', status) ??
    lookupRow('feature_flag_status', status)?.label ??
    humanizeToken(status, '—')
  );
}

function scopeName(scopeType: string, t: Translate): string {
  return catalogLabel(t, 'platformFeatureFlags.scopes', scopeType) ?? humanizeToken(scopeType, '—');
}

type FlagView = 'on' | 'off' | 'rollout' | 'stopped';

/** The one tab a flag belongs to. An emergency stop wins over the stored status. */
function flagView(flag: FeatureFlag): FlagView | null {
  if (flag.kill_switch) return 'stopped';
  const metadata = lookupRow('feature_flag_status', flag.status ?? '')?.metadata;
  if (metadata?.is_rollout === true) return 'rollout';
  if (metadata?.is_enabled === true) return 'on';
  if (metadata?.is_disabled === true) return 'off';
  return null;
}

/** Who the flag is on for, from its status and its chosen groups. */
function reachText(flag: FeatureFlag, t: Translate, fmtNumber: (n: number, opts?: Intl.NumberFormatOptions) => string): string {
  const view = flagView(flag);
  if (view === 'stopped') return t('platformFeatureFlags.reach.nobody');
  if (view === 'off') return t('platformFeatureFlags.reach.nobody');
  const chosen = new Map<string, FeatureFlagScopeOverride[]>();
  for (const scope of [...(flag.targeting?.scopes ?? []), ...(flag.targeting?.overrides ?? [])]) {
    if (!scope.enabled || scope.rollout_pct <= 0 || scope.scope_type === 'global') continue;
    chosen.set(scope.scope_type, [...(chosen.get(scope.scope_type) ?? []), scope]);
  }
  const named = [...chosen]
    .map(([type, rows]) =>
      rows.length > 1
        ? fill(t('platformFeatureFlags.reach.groups'), { group: scopeName(type, t), count: fmtNumber(rows.length) })
        : fill(t('platformFeatureFlags.reach.group'), {
            group: scopeName(type, t),
            percent: fmtNumber((rows[0]?.rollout_pct ?? 0) / 100, { style: 'percent' }),
          }),
    )
    .join(' · ');
  // A flag that belongs to one tenant, client or sender never reaches everyone.
  if (flag.scope_type !== 'global') {
    return (
      named ||
      fill(t('platformFeatureFlags.reach.group'), {
        group: scopeName(flag.scope_type, t),
        percent: fmtNumber(flag.rollout_percentage / 100, { style: 'percent' }),
      })
    );
  }
  if (flag.rollout_percentage <= 0) return named || t('platformFeatureFlags.reach.nobody');
  const base =
    view === 'rollout'
      ? fill(t('platformFeatureFlags.reach.percent'), {
          percent: fmtNumber(flag.rollout_percentage / 100, { style: 'percent' }),
        })
      : t('platformFeatureFlags.reach.everyone');
  return named ? `${base} · ${named}` : base;
}

// CLAIM-OBJECTIVES-LADDER (Phase G3) — `scope_type_registry` is the SSOT for
// override-ladder ordering (Global 0 < Tenant 10 < Client 20 < Sender 30 <
// Source/Resource 40 in the canonical seed at
// supabase/migrations/202601301100_scope_registry_ssot.sql:267-298). FE
// surfaces resolve scope rank through `useResourceList('scope_type_registry')`
// rather than embedding inline `SCOPE_RANK` literals so the production swap is
// a single getSupabaseClient() branch flip — no module-side change required.
interface ScopeTypeRegistryRow {
  id: string;
  scope_type: string;
  description?: string;
  ladder_rank: number;
  is_enabled?: boolean;
}

// Synthesizes a `SettingsResolution` from a flag's `targeting.scopes` array so
// the shared `<LadderViz>` primitive renders the resolved Global → Tenant →
// Client → Sender path without bespoke per-flag visualization. Mirrors how
// `resolveSettings` in `data-source.ts` shapes its ladder_path. Receives the
// canonical ladder rank map (sourced from `scope_type_registry.ladder_rank`)
// so override-precedence ordering is row-driven, not literal-driven.
function buildLadderResolution(
  flag: FeatureFlag,
  scopeRankByType: Record<string, number>,
  completePct: number,
  t: Translate,
): SettingsResolution {
  // Everyone's step is the rollout share, and only while the flag is on.
  const isOn = flagView(flag) === 'on' || flagView(flag) === 'rollout';
  const scopes: FeatureFlagScopeOverride[] = [
    { scope_type: 'global', scope_id: 'global', enabled: isOn && flag.rollout_percentage > 0, rollout_pct: flag.rollout_percentage },
    ...[
      ...(flag.targeting?.scopes ?? []),
      ...(flag.targeting?.overrides ?? []),
    ].filter((scope) => scope.scope_type !== 'global'),
  ];
  // W34c — order derives from canonical `scope_type_registry.ladder_rank`
  // (passed in via `scopeRankByType`). No inline `['global','tenant',...]`
  // literal; if the registry is empty we render an empty ladder rather than
  // synthesizing one. Sorted ascending so the rendered ladder reads
  // top-to-bottom in scope-rank order (Global → Tenant → Client → Sender).
  const order = (Object.keys(scopeRankByType) as Array<FeatureFlagScopeOverride['scope_type']>)
    .slice()
    .sort((a, b) => (scopeRankByType[a] ?? 0) - (scopeRankByType[b] ?? 0));

  // LadderViz reads `step.rank` to render the override-ladder row in
  // resolved-from order (highest specificity first). The canonical seed uses
  // step=10 increments (Global 0 < Tenant 10 < Client 20 < Sender 30), so we
  // surface that directly — no synthetic rank inversion.
  const ladder_path: SettingsResolutionStep[] = order.map((scopeType) => {
    const rows = scopes.filter((s) => s.scope_type === scopeType);
    const row = rows[0];
    return {
      rank: scopeRankByType[scopeType] ?? 0,
      scope_type: scopeType as ScopeType,
      scope_id: row?.scope_id ?? null,
      has_value: !!row,
      value: rows.length > 1
        ? fill(t('platformFeatureFlags.reach.groups'), { group: scopeName(scopeType, t), count: String(rows.length) })
        : row
        ? row.enabled
          ? row.rollout_pct >= completePct
            ? t('platformFeatureFlags.statuses.on')
            : row.rollout_pct > 0
              ? `${row.rollout_pct}%`
              : t('platformFeatureFlags.statuses.off')
          : t('platformFeatureFlags.statuses.off')
        : undefined,
    };
  });

  // Winning scope = the most-specific (highest ladder_rank) scope that has an
  // entry in `targeting.scopes`. Sort descending by canonical ladder_rank.
  const winning = [...scopes].sort(
    (a, b) => (scopeRankByType[b.scope_type] ?? 0) - (scopeRankByType[a.scope_type] ?? 0),
  )[0];

  return {
    category: `feature_flags.${flag.key}`,
    value: flag.status,
    resolved_from: (winning?.scope_type ?? 'global') as ScopeType,
    ladder_path,
    settings_resolution_id: `srlv_ff_${flag.id}`,
    override_of: null,
  };
}

// ---------- Status pill with mini rollout bar ----------

function StatusPill({ flag }: { flag: FeatureFlag }) {
  const { t } = useI18n();
  if (flag.kill_switch) {
    return (
      <span
        className="chip chip--danger chip--xs"
        data-testid={`ff-status-pill-${flag.id}`}
        title={t('platformFeatureFlags.statusPill.killSwitchEngagedFlag')}
      >
        <span data-testid="ff-kill-icon" style={{ display: 'inline-flex' }}>
          <Icon name="warn" size={10} />
        </span>
        <span style={{ marginInlineStart: 4 }}>{t('platformFeatureFlags.statusPill.killed')}</span>
      </span>
    );
  }
  // W71-Platform (Cycle F-R-11) closure — rollout-mode gate resolves
  // through canonical `feature_flag_status.metadata.is_rollout` instead
  // of an inline `'percentage'` literal compare. AGENTS.md §2 (ZERO
  // HARDCODING) + §6 (row-driven by configuration).
  if (lookupRow('feature_flag_status', flag.status ?? '')?.metadata?.is_rollout === true) {
    const pct = Math.max(0, Math.min(100, flag.rollout_percentage));
    return (
      <span
        className="chip chip--info chip--xs"
        data-testid={`ff-status-pill-${flag.id}`}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
      >
        <span>{statusLabel(flag.status, t)}</span>
        <bdi>{`${pct}%`}</bdi>
        <span
          aria-hidden="true"
          style={{
            display: 'inline-block',
            width: 32,
            height: 4,
            borderRadius: 2,
            background: 'var(--paper-3)',
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          <span
            style={{
              display: 'block',
              width: `${pct}%`,
              height: '100%',
              background: 'currentColor',
            }}
          />
        </span>
      </span>
    );
  }
  return (
    <span
      className={`chip chip--${statusKind(flag.status, flag.kill_switch)} chip--xs`}
      data-testid={`ff-status-pill-${flag.id}`}
    >
      {statusLabel(flag.status, t)}
    </span>
  );
}

// ---------- Editor drawer body ----------

function editorTabs(t: Translate) {
  return [
    { id: 'rollout' as const, label: t('platformFeatureFlags.editorDrawerBody.tabRollout') },
    { id: 'targeting' as const, label: t('platformFeatureFlags.editorDrawerBody.tabTargeting') },
    { id: 'history' as const, label: t('platformFeatureFlags.editorDrawerBody.tabHistory') },
    { id: 'kill_switch' as const, label: t('platformFeatureFlags.editorDrawerBody.tabKillSwitch') },
    { id: 'profile' as const, label: t('platformFeatureFlags.editorDrawerBody.tabProfile') },
  ];
}

type TabKey = ReturnType<typeof editorTabs>[number]['id'];

interface GroupRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
}

/** The tenants, clients or senders that get their own setting, picked by name. */
function ChosenGroups({
  scopeType,
  scopes,
  canWrite,
  onChange,
}: {
  scopeType: string;
  scopes: FeatureFlagScopeOverride[];
  canWrite: boolean;
  onChange: (next: FeatureFlagScopeOverride[]) => void;
}) {
  const { t, fmtNumber } = useI18n();
  const [picking, setPicking] = useState(false);
  const groupsQuery = useResourceList<GroupRow>(GROUP_RESOURCES[scopeType] ?? '', {
    page_size: 1000,
    sort: { key: 'name', dir: 'asc' },
  });
  const rows = groupsQuery.data?.rows ?? [];
  const chosen = scopes.filter((scope) => scope.scope_type === scopeType);
  const nameOf = (id: string) => rows.find((row) => row.id === id)?.name || id;
  const patch = (id: string, change: Partial<FeatureFlagScopeOverride>) =>
    onChange(scopes.map((scope) => (scope.scope_type === scopeType && scope.scope_id === id ? { ...scope, ...change } : scope)));
  const group = scopeName(scopeType, t);

  return (
    <div className="card" style={{ padding: 10, display: 'grid', gap: 8 }} data-testid={`ff-targeting-scope-${scopeType}`}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <strong style={{ flex: 1 }}>{group}</strong>
        <Button
          label={fill(t('platformFeatureFlags.targets.add'), { group })}
          iconName="plus"
          kind="ghost"
          size="sm"
          disabled={!canWrite || groupsQuery.isLoading || groupsQuery.isError}
          testId={`ff-targeting-add-${scopeType}`}
          onClick={() => setPicking(true)}
        />
      </div>
      {groupsQuery.isError ? (
        <p className="state__hint" role="alert" style={{ margin: 0 }}>
          {t('platformFeatureFlags.targets.failed')}{' '}
          <Button label={t('common.retry')} kind="ghost" size="sm" onClick={() => void groupsQuery.refetch()} />
        </p>
      ) : null}
      {chosen.map((scope) => {
        const name = nameOf(scope.scope_id);
        const isUser = scopeType === 'user';
        return (
          <div key={scope.scope_id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            <bdi style={{ flex: '1 1 140px', minWidth: 0, overflowWrap: 'anywhere' }}>{name}</bdi>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={scope.enabled}
                disabled={!canWrite}
                aria-label={fill(t('platformFeatureFlags.targets.onFor'), { name })}
                data-testid={`ff-targeting-toggle-${scope.scope_id}`}
                // Switching on with no share would reach nobody, so it starts at everyone in the group.
                onChange={(e) => patch(scope.scope_id, { enabled: e.target.checked, rollout_pct: e.target.checked ? scope.rollout_pct || 100 : 0 })}
              />
              {t('platformFeatureFlags.editorDrawerBody.enabled')}
            </label>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={scope.rollout_pct}
              disabled={!canWrite || !scope.enabled}
              aria-label={fill(t('platformFeatureFlags.editorDrawerBody.rolloutPercentage'), { value: name })}
              data-testid={`ff-targeting-slider-${scope.scope_id}`}
              onChange={(e) => patch(scope.scope_id, { rollout_pct: Number(e.target.value) })}
              style={{ width: 120 }}
            />
            <bdi className="mono" style={{ fontSize: 11, minWidth: 36, textAlign: 'end' }}>
              {fmtNumber(scope.rollout_pct / 100, { style: 'percent' })}
            </bdi>
            {isUser ? (
              <>
                <label className="field" style={{ margin: 0, minWidth: 150 }}>
                  <span className="sr-only">{t('platformFeatureFlags.targets.reason')}</span>
                  <input
                    type="text"
                    required
                    value={scope.reason ?? ''}
                    disabled={!canWrite}
                    aria-label={t('platformFeatureFlags.targets.reason')}
                    placeholder={t('platformFeatureFlags.targets.reason')}
                    onChange={(e) => patch(scope.scope_id, { reason: e.target.value })}
                  />
                </label>
                <label className="field" style={{ margin: 0 }}>
                  <span className="sr-only">{t('platformFeatureFlags.targets.expiresAt')}</span>
                  <input
                    type="datetime-local"
                    value={scope.expires_at ? scope.expires_at.slice(0, 16) : ''}
                    disabled={!canWrite}
                    aria-label={t('platformFeatureFlags.targets.expiresAt')}
                    onChange={(e) => patch(scope.scope_id, { expires_at: e.target.value || null })}
                  />
                </label>
              </>
            ) : null}
            <Button
              iconName="x"
              kind="ghost"
              size="sm"
              ariaLabel={fill(t('platformFeatureFlags.targets.remove'), { name })}
              disabled={!canWrite}
              onClick={() => onChange(scopes.filter((other) => other !== scope))}
            />
          </div>
        );
      })}
      {picking ? (
        <ReferencePicker
          open
          title={fill(t('platformFeatureFlags.targets.add'), { group })}
          source={{
            kind: 'reference',
            items: rows.filter((row) => !chosen.some((scope) => scope.scope_id === row.id)),
            display: (row) => String(row.name || row.id),
            value: (row) => row.id,
            section: group,
          }}
          onClose={() => setPicking(false)}
          onPick={(id) => {
            setPicking(false);
            if (typeof id === 'string') onChange([...scopes, { scope_type: scopeType, scope_id: id, enabled: true, rollout_pct: 100, ...(scopeType === 'user' ? { reason: '' } : {}) }]);
          }}
        />
      ) : null}
    </div>
  );
}

/** The console pages that show only where the flag is on. */
function ChosenScreens({ screens, canWrite, onChange }: { screens: string[]; canWrite: boolean; onChange: (next: string[]) => void }) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const titleOf = (path: string) => t(`routes.titles.${path}`, path);
  return (
    <div className="card" style={{ padding: 10, display: 'grid', gap: 8, marginTop: 14 }} data-testid="ff-screens">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <strong style={{ flex: 1 }}>{t('platformFeatureFlags.screens.title')}</strong>
        <Button
          label={t('platformFeatureFlags.screens.add')}
          iconName="plus"
          kind="ghost"
          size="sm"
          disabled={!canWrite}
          testId="ff-screens-add"
          onClick={() => setPicking(true)}
        />
      </div>
      <p className="state__hint" style={{ margin: 0 }}>{t('platformFeatureFlags.screens.hint')}</p>
      {screens.map((path) => (
        <div key={path} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ flex: 1 }}>{titleOf(path)}</span>
          <Button
            iconName="x"
            kind="ghost"
            size="sm"
            ariaLabel={fill(t('platformFeatureFlags.targets.remove'), { name: titleOf(path) })}
            disabled={!canWrite}
            onClick={() => onChange(screens.filter((other) => other !== path))}
          />
        </div>
      ))}
      {picking ? (
        <ReferencePicker
          open
          title={t('platformFeatureFlags.screens.add')}
          source={{
            kind: 'reference',
            items: FLAG_SCREENS.filter((path) => !screens.includes(path)).map((path) => ({ path })),
            display: (row) => titleOf(String(row.path)),
            value: (row) => row.path,
            sub: (row) => String(row.path),
            section: t('platformFeatureFlags.screens.title'),
          }}
          onClose={() => setPicking(false)}
          onPick={(path) => {
            setPicking(false);
            if (typeof path === 'string') onChange([...screens, path]);
          }}
        />
      ) : null}
    </div>
  );
}

interface EditorDrawerProps {
  flag: FeatureFlag;
  onClose: () => void;
  completePct: number;
}

function EditorDrawerBody({ flag: openedFlag, onClose, completePct }: EditorDrawerProps) {
  const fieldId = useId();
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const canWrite = useCapability(CAP.FEATURE_FLAGS_WRITE);
  const [tab, setTab] = useState<TabKey>('rollout');
  const [stopReason, setStopReason] = useState('');
  const [killEngaged, setKillEngaged] = useState<boolean>(openedFlag.kill_switch);
  const [status, setStatus] = useState(openedFlag.status);
  const [savedRollout, setSavedRollout] = useState(openedFlag.rollout_percentage ?? 0);
  // The panel holds the row it was opened with, so its state follows the last saved answer.
  const flag = useMemo<FeatureFlag>(
    () => ({ ...openedFlag, kill_switch: killEngaged, status, rollout_percentage: savedRollout }),
    [openedFlag, killEngaged, status, savedRollout],
  );
  const isOff = status === 'off';
  // CLAIM-PLATFORM-FF / Phase C6 — canonical write hooks. Each persist
  // routes the appropriate mutation through the swap-seam.
  const updateMutation = useUpdateFeatureFlag();
  const setRolloutMutation = useSetRollout();
  const engageKillMutation = useEngageKillSwitch();
  const releaseKillMutation = useReleaseKillSwitch();
  const toggleMutation = useToggleFeatureFlag();

  // CLAIM-OBJECTIVES-LADDER (Phase G3) — `scope_type_registry.ladder_rank` is
  // the SSOT for override-precedence ordering (Global < Tenant < Client <
  // Sender). Reads via the canonical seam so the production swap is a single
  // getSupabaseClient() flip.
  const scopeRegistryQuery = useResourceList<ScopeTypeRegistryRow>('scope_type_registry');
  const scopeRankByType = useMemo<Record<string, number>>(() => {
    const rows = scopeRegistryQuery.data?.rows ?? [];
    return rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.scope_type] = row.ladder_rank;
      return acc;
    }, {});
  }, [scopeRegistryQuery.data]);
  // Chosen groups. Everyone else follows the rollout share.
  const initialScopes: FeatureFlagScopeOverride[] = useMemo(
    () => [
      ...(flag.targeting?.scopes ?? []),
      ...(flag.targeting?.overrides ?? []),
    ].filter((scope) => scope.scope_type !== 'global'),
    [flag.targeting?.scopes, flag.targeting?.overrides],
  );
  const [scopes, setScopes] = useState<FeatureFlagScopeOverride[]>(initialScopes);
  const [screens, setScreens] = useState<string[]>(flag.targeting?.screens ?? []);
  const [rollout, setRollout] = useState<number>(flag.rollout_percentage ?? 0);
  const setOverrideMutation = useSetFeatureFlagOverride();

  // The server answers with the state it saved: switching on brings back the share from before a stop.
  const applySaved = (result: Record<string, unknown> | undefined, enabled: boolean) => {
    const share = typeof result?.rollout_percentage === 'number' ? result.rollout_percentage : savedRollout;
    setSavedRollout(share);
    setRollout(share);
    setStatus(!enabled ? 'off' : share >= completePct ? 'on' : 'percentage');
  };
  const toggle = () =>
    toggleMutation.mutate(
      { feature_flag_id: flag.id, enabled: isOff },
      {
        onSuccess: (result) => {
          applySaved(result, isOff);
          pushToast(fill(t(`platformFeatureFlags.done.${isOff ? 'turnedOn' : 'turnedOff'}`), { name: flag.label }), 'good');
        },
        onError: (err: Error) => pushToast(err.message, 'danger'),
      },
    );

  // Synthesize the ladder for the LadderViz from the LIVE editor state, not
  // the stale seed — that way operator edits flow into the visual immediately.
  const ladderResolution = useMemo(
    () => buildLadderResolution(
      { ...flag, targeting: { ...flag.targeting, scopes } },
      scopeRankByType,
      completePct,
      t,
    ),
    [flag, scopes, scopeRankByType, completePct, t],
  );

  const reach = useMemo(
    () => reachText({ ...flag, rollout_percentage: rollout, targeting: { ...flag.targeting, scopes } }, t, fmtNumber),
    [flag, rollout, scopes, t, fmtNumber],
  );

  const profileRows: KvRow[] = useMemo(
    () => [
      { key: 'key', label: t('platformFeatureFlags.editorDrawerBody.key'), value: <bdi className="mono">{flag.key}</bdi> },
      { key: 'label', label: t('platformFeatureFlags.editorDrawerBody.label'), value: flag.label },
      { key: 'description', label: t('platformFeatureFlags.editorDrawerBody.description'), value: flag.description ?? '' },
      {
        key: 'status',
        label: t('platformFeatureFlags.editorDrawerBody.status'),
        value: statusLabel(flag.status, t),
      },
      {
        key: 'scope_type',
        label: t('platformFeatureFlags.editorDrawerBody.scope'),
        value: scopeName(flag.scope_type, t),
      },
      { key: 'scope_id', label: t('platformFeatureFlags.editorDrawerBody.scopeId'), value: <bdi className="mono">{flag.scope_id}</bdi> },
      {
        key: 'kill_switch',
        label: t('platformFeatureFlags.editorDrawerBody.killSwitch'),
        value: flag.kill_switch
          ? t('platformFeatureFlags.editorDrawerBody.killSwitchEngaged')
          : t('platformFeatureFlags.editorDrawerBody.killSwitchOff'),
      },
      {
        key: 'last_updated_at',
        label: t('platformFeatureFlags.editorDrawerBody.updated'),
        value: flag.last_updated_at ? fmtDateTime(flag.last_updated_at) : '—',
      },
      {
        key: 'owners',
        label: t('platformFeatureFlags.featureFlagsModule.owners'),
        value: <bdi>{(flag.owners ?? []).join(', ') || '—'}</bdi>,
      },
      { key: 'id', label: t('platformFeatureFlags.editorDrawerBody.reference'), value: <bdi className="mono">{flag.id}</bdi> },
    ],
    [flag, t, fmtDateTime],
  );

  // Persist routes to the canonical RPC for each editor action.
  const persist = (label: 'update_targeting' | 'set_rollout') => {
    const onSuccess = () => {
      const saved = label === 'update_targeting' ? 'targetingSaved' : 'rolloutSaved';
      pushToast(fill(t(`platformFeatureFlags.done.${saved}`), { name: flag.label }), 'good');
      onClose();
    };
    const onError = (err: Error) => pushToast(err.message, 'danger');
    if (label === 'update_targeting') {
      const userOverrides = scopes.filter((scope) => scope.scope_type === 'user');
      const removedUserOverrides = initialScopes
        .filter((scope) => scope.scope_type === 'user' && !userOverrides.some((next) => next.scope_id === scope.scope_id))
        .map((scope) => ({ ...scope, remove: true, reason: scope.reason?.trim() || 'Removed in Console' }));
      if (userOverrides.some((scope) => !scope.reason?.trim())) {
        pushToast(t('platformFeatureFlags.targets.reasonRequired'), 'warn');
        return;
      }
      updateMutation.mutate(
        { feature_flag_id: flag.id, targeting: { scopes: scopes.filter((scope) => scope.scope_type !== 'user'), screens } },
        {
          onSuccess: (result) => {
            if (userOverrides.length === 0 && removedUserOverrides.length === 0) {
              onSuccess(result);
              return;
            }
            setOverrideMutation.mutate(
              { feature_flag_id: flag.id, overrides: [...userOverrides, ...removedUserOverrides] },
              { onSuccess, onError },
            );
          },
          onError,
        },
      );
    } else {
      setRolloutMutation.mutate(
        { feature_flag_id: flag.id, rollout_percentage: rollout },
        { onSuccess, onError },
      );
    }
  };

  return (
    <div data-testid={`ff-editor-${flag.id}`}>
      {/* Header card */}
      <div className="card" style={{ padding: 12, marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <bdi className="mono" style={{ overflowWrap: 'anywhere' }}>
            {flag.key}
          </bdi>
          <StatusPill flag={flag} />
          <ScopePill scopeType={flag.scope_type} scopeId={flag.scope_id} />
          <span>{reachText(flag, t, fmtNumber)}</span>
          <span style={{ flex: 1 }} />
          {killEngaged ? null : (
            <Button
              label={t(isOff ? 'platformFeatureFlags.editorDrawerBody.turnOn' : 'platformFeatureFlags.editorDrawerBody.turnOff')}
              kind="ghost"
              capability={CAP.FEATURE_FLAGS_WRITE}
              disabled={toggleMutation.isPending}
              testId="ff-toggle"
              onClick={toggle}
            />
          )}
        </div>
        {isOff && !killEngaged ? (
          <p className="state__hint" style={{ marginTop: 6 }}>{t('platformFeatureFlags.editorDrawerBody.offNote')}</p>
        ) : null}
        {flag.description ? (
          <p className="state__hint" style={{ marginTop: 6 }}>
            <bdi>{flag.description}</bdi>
          </p>
        ) : null}
      </div>

      {/* Tab strip */}
      <div data-testid="ff-editor-tabs" style={{ marginBottom: 12 }}>
        <ToolTabs
          name="ff"
          ariaLabel={t('platformFeatureFlags.editorDrawerBody.tabsLabel')}
          tabs={editorTabs(t)}
          active={tab}
          onChange={setTab}
        />
      </div>

      <ToolTabPanel name="ff" active={tab}>
      {tab === 'profile' ? (
        <div data-testid="ff-tab-profile-pane">
          <KvGrid rows={profileRows} />
        </div>
      ) : null}

      {tab === 'targeting' ? (
        <div data-testid="ff-tab-targeting-pane">
          <p className="state__hint" style={{ marginTop: 0 }}>
            {t('platformFeatureFlags.editorDrawerBody.perScopeOverridesLaunchdarkly')}
          </p>
          <LadderViz resolution={ladderResolution} />

          <div className="section-eyebrow" style={{ marginTop: 14 }}>
            {t('platformFeatureFlags.editorDrawerBody.perScopeToggles')}
          </div>
          <div style={{ display: 'grid', gap: 8 }} data-testid="ff-targeting-scopes">
            {/* W34c: order derives from canonical `scope_type_registry.ladder_rank`. */}
            {Object.keys(scopeRankByType)
              .filter((scopeType) => scopeType in GROUP_RESOURCES)
              .sort((a, b) => (scopeRankByType[a] ?? 0) - (scopeRankByType[b] ?? 0))
              .map((scopeType) => (
                <ChosenGroups
                  key={scopeType}
                  scopeType={scopeType}
                  scopes={scopes}
                  canWrite={canWrite}
                  onChange={setScopes}
                />
              ))}
          </div>

          <ChosenScreens screens={screens} canWrite={canWrite} onChange={setScreens} />

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <Button label={t('platformFeatureFlags.editorDrawerBody.cancel')} kind="ghost" onClick={onClose} />
            <Button
              label={t('platformFeatureFlags.editorDrawerBody.saveTargeting')}
              iconName="check"
              kind="primary"
              capability={CAP.FEATURE_FLAGS_WRITE}
              onClick={() => persist('update_targeting')}
            />
          </div>
        </div>
      ) : null}

      {tab === 'rollout' ? (
        <div data-testid="ff-tab-rollout-pane">
          <p className="state__hint" style={{ marginTop: 0 }}>
            {t('platformFeatureFlags.editorDrawerBody.globalRolloutPercentageApplied')}
          </p>
          <div
            className="card"
            style={{
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                className="mono"
                style={{
                  fontFamily: 'var(--font-display)',
                  fontSize: 28,
                  fontWeight: 600,
                  letterSpacing: '-0.02em',
                }}
                data-testid="ff-rollout-value"
              >
                {`${rollout}%`}
              </span>
              <Chip label={reach} kind={killEngaged ? 'danger' : 'neutral'} size="xs" />
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={rollout}
              disabled={!canWrite || killEngaged}
              aria-label={t('platformFeatureFlags.editorDrawerBody.globalRolloutPercentage')}
              data-testid="ff-rollout-slider"
              onChange={(e) => setRollout(Number(e.target.value))}
              style={{ width: '100%' }}
            />
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 10,
                color: 'var(--ink-3)',
              }}
              className="mono"
            >
              <span>0%</span>
              <span>25%</span>
              <span>50%</span>
              <span>75%</span>
              <span>100%</span>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <Button label={t('platformFeatureFlags.editorDrawerBody.cancel')} kind="ghost" onClick={onClose} />
            <Button
              label={t('platformFeatureFlags.editorDrawerBody.applyRollout')}
              iconName="check"
              kind="primary"
              capability={CAP.FEATURE_FLAGS_WRITE}
              onClick={() => persist('set_rollout')}
            />
          </div>
        </div>
      ) : null}

      {tab === 'history' ? (
        <div data-testid="ff-tab-history-pane">
          <p className="state__hint" style={{ marginTop: 0 }}>
            {t('platformFeatureFlags.editorDrawerBody.flagMutationHistory')}
          </p>
          <div className="card" style={{ padding: 0 }}>
            <div
              className="dt-toolbar"
              style={{ borderBottom: '1px solid var(--line)', padding: '8px 10px' }}
            >
              <span className="eyebrow">{t('platformFeatureFlags.editorDrawerBody.recentActivity')}</span>
              <span className="dt-tb-spacer" />
              <a
                href={`/insights/decisions?resource_id=${encodeURIComponent(flag.id)}`}
                className="chip chip--xs"
                style={{ textDecoration: 'none' }}
                data-testid="ff-history-decisions-link"
              >
                {t('platformFeatureFlags.editorDrawerBody.openInDecisionLog')}
              </a>
            </div>
            <div style={{ padding: 10, display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'baseline', fontSize: 12 }}>
                <bdi>{flag.last_updated_at ? fmtDateTime(flag.last_updated_at) : '—'}</bdi>
                <span>
                  {t('platformFeatureFlags.editorDrawerBody.statusChanged')}{' '}
                  <strong>
                    {flag.kill_switch ? t('platformFeatureFlags.statusPill.killed') : statusLabel(flag.status, t)}
                  </strong>
                </span>
                {flag.last_updated_by_user_id ? <bdi className="mono">{flag.last_updated_by_user_id}</bdi> : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'kill_switch' ? (
        <div data-testid="ff-tab-kill_switch-pane">
          <p className="state__hint" style={{ marginTop: 0 }}>
            {t('platformFeatureFlags.editorDrawerBody.engagingTheKillSwitch')}
          </p>
          <div
            className="card"
            style={{
              padding: 16,
              borderColor: killEngaged ? 'var(--accent-soft)' : 'var(--line)',
              background: killEngaged ? 'var(--accent-soft)' : 'var(--paper-2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Dot kind={killEngaged ? 'danger' : 'good'} />
              <span style={{ fontSize: 14, fontWeight: 600 }}>
                {killEngaged ? t('platformFeatureFlags.editorDrawerBody.killSwitchEngaged') : t('platformFeatureFlags.editorDrawerBody.killSwitchOff')}
              </span>
            </div>
            <p className="state__hint" style={{ margin: 0 }}>
              {killEngaged
                ? t('platformFeatureFlags.editorDrawerBody.thisFlagIsCurrently')
                : t('platformFeatureFlags.editorDrawerBody.engageTheKillSwitch')}
            </p>
            {killEngaged ? null : (
              <div className="field" style={{ margin: 0 }}>
                <label htmlFor={`${fieldId}-stop-reason`} className="field__label">
                  {t('platformFeatureFlags.stop.reason')}
                </label>
                <input
                  id={`${fieldId}-stop-reason`}
                  type="text"
                  required
                  value={stopReason}
                  disabled={!canWrite || engageKillMutation.isPending}
                  data-testid="ff-stop-reason"
                  onChange={(e) => setStopReason(e.target.value)}
                />
              </div>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              {killEngaged ? (
                <Button
                  label={t('platformFeatureFlags.editorDrawerBody.releaseKillSwitch')}
                  iconName="refresh"
                  kind="primary"
                  capability={CAP.FEATURE_FLAGS_WRITE}
                  disabled={releaseKillMutation.isPending}
                  onClick={() => {
                    releaseKillMutation.mutate(
                      { feature_flag_id: flag.id },
                      {
                        onSuccess: (result) => {
                          // Ending the stop brings back the state before it, which can be off.
                          const stillOff = result?.enabled === false;
                          setKillEngaged(false);
                          applySaved(result, !stillOff);
                          pushToast(
                            fill(t(stillOff ? 'platformFeatureFlags.stop.stillOff' : 'platformFeatureFlags.done.released'), { name: flag.label }),
                            stillOff ? 'warn' : 'good',
                          );
                        },
                        onError: (err: Error) => pushToast(err.message, 'danger'),
                      },
                    );
                  }}
                />
              ) : (
                <Button
                  label={t('platformFeatureFlags.editorDrawerBody.engageKillSwitch')}
                  iconName="warn"
                  kind="danger"
                  capability={CAP.FEATURE_FLAGS_WRITE}
                  disabled={!stopReason.trim() || engageKillMutation.isPending}
                  title={stopReason.trim() ? undefined : t('platformFeatureFlags.stop.reasonFirst')}
                  onClick={() => {
                    engageKillMutation.mutate(
                      { feature_flag_id: flag.id, reason: stopReason.trim() },
                      {
                        onSuccess: () => {
                          setKillEngaged(true);
                          setStatus('off');
                          setSavedRollout(0);
                          setRollout(0);
                          setStopReason('');
                          pushToast(fill(t('platformFeatureFlags.done.stopped'), { name: flag.label }), 'warn');
                        },
                        onError: (err: Error) => pushToast(err.message, 'danger'),
                      },
                    );
                  }}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}
      </ToolTabPanel>
    </div>
  );
}

// ---------- New flag form ----------

function NewFlagForm({ onClose }: { onClose: () => void }) {
  const fieldId = useId();
  const { t } = useI18n();
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<FeatureFlag['status']>('off');
  // CLAIM-PLATFORM-FF / Phase C6 — canonical create RPC.
  const createMutation = useCreateFeatureFlag();
  const submit = () => {
    createMutation.mutate(
      {
        flag_key: key || 'new_flag',
        flag_label: label,
        description,
        initial_status: status,
        scope_type: 'global',
      },
      {
        onSuccess: () => {
          pushToast(fill(t('platformFeatureFlags.done.created'), { name: label || key || 'new_flag' }), 'good');
          onClose();
        },
        onError: (err: Error) => pushToast(err.message, 'danger'),
      },
    );
  };
  return (
    <div data-testid="ff-new-form">
      <p className="state__hint" style={{ marginTop: 0 }}>
        {t('platformFeatureFlags.newFlagForm.createsANewFlag')}
      </p>
      <div className="field">
        <label htmlFor={`${fieldId}-flag-key`} className="field__label">{t('platformFeatureFlags.newFlagForm.flagKey')}</label>
        <input
          id={`${fieldId}-flag-key`}
          type="text"
          placeholder={t('platformFeatureFlags.newFlagForm.checkoutSkipSignature')}
          value={key}
          data-testid="ff-new-key"
          onChange={(e) => setKey(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`${fieldId}-label`} className="field__label">{t('platformFeatureFlags.newFlagForm.label')}</label>
        <input
          id={`${fieldId}-label`}
          type="text"
          placeholder={t('platformFeatureFlags.newFlagForm.checkoutSkipSignature2')}
          value={label}
          data-testid="ff-new-label"
          onChange={(e) => setLabel(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`${fieldId}-description`} className="field__label">{t('platformFeatureFlags.newFlagForm.description')}</label>
        <textarea
          id={`${fieldId}-description`}
          rows={3}
          placeholder={t('platformFeatureFlags.newFlagForm.whatDoesThisFlag')}
          value={description}
          data-testid="ff-new-description"
          onChange={(e) => setDescription(e.target.value)}
          style={{ width: '100%' }}
        />
      </div>
      <div className="field">
        <label htmlFor={`${fieldId}-initial-status`} className="field__label">{t('platformFeatureFlags.newFlagForm.initialStatus')}</label>
        <select
          id={`${fieldId}-initial-status`}
          className="field"
          value={status}
          data-testid="ff-new-status"
          onChange={(e) => setStatus(e.target.value as FeatureFlag['status'])}
        >
          <option value="off">{t('platformFeatureFlags.newFlagForm.off')}</option>
          <option value="on">{t('platformFeatureFlags.newFlagForm.on')}</option>
          <option value="percentage">{t('platformFeatureFlags.newFlagForm.percentageRollout')}</option>
        </select>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <Button label={t('platformFeatureFlags.newFlagForm.cancel')} kind="ghost" onClick={onClose} />
        <Button
          label={t('platformFeatureFlags.newFlagForm.createFlag')}
          iconName="plus"
          kind="primary"
          capability={CAP.FEATURE_FLAGS_WRITE}
          onClick={submit}
        />
      </div>
    </div>
  );
}

// ---------- Bulk toggle confirm ----------

function BulkToggleConfirm({
  flags,
  onClose,
}: {
  flags: FeatureFlag[];
  onClose: () => void;
}) {
  const fieldId = useId();
  const { t, tCount } = useI18n();
  const [target, setTarget] = useState<'on' | 'off'>('off');
  // CLAIM-PLATFORM-FF / Phase C6 — canonical bulk-toggle RPC. The B1 RPC
  // accepts an array of flag ids + target enabled state and returns a
  // per-flag result envelope (so partial failures surface to the operator).
  const bulkMutation = useBulkToggleFeatureFlags();
  const submit = () => {
    bulkMutation.mutate(
      {
        flags: flags.map((f) => ({ feature_flag_id: f.id })),
        enabled: target === 'on',
      },
      {
        onSuccess: () => {
          pushToast(fill(t('platformFeatureFlags.done.bulk'), { state: statusLabel(target, t) }), 'good');
          onClose();
        },
        onError: (err: Error) => pushToast(err.message, 'danger'),
      },
    );
  };
  return (
    <div data-testid="ff-bulk-form">
      <p className="state__hint" style={{ marginTop: 0 }}>
        {t('platformFeatureFlags.bulkToggleConfirm.bulkTogglesTheSelected')}
      </p>
      <div className="field">
        <label htmlFor={`${fieldId}-target-status`} className="field__label">{t('platformFeatureFlags.bulkToggleConfirm.targetStatus')}</label>
        <select
          id={`${fieldId}-target-status`}
          className="field"
          value={target}
          data-testid="ff-bulk-target"
          onChange={(e) => setTarget(e.target.value as 'on' | 'off')}
        >
          <option value="off">{t('platformFeatureFlags.bulkToggleConfirm.off')}</option>
          <option value="on">{t('platformFeatureFlags.bulkToggleConfirm.on')}</option>
        </select>
      </div>
      <div style={{ marginTop: 8 }}>
        <div className="eyebrow" style={{ fontSize: 10.5 }}>{fill(t('platformFeatureFlags.bulkToggleConfirm.targets'), { length: String(flags.length) })}</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
          {flags.slice(0, 24).map((f) => (
            <Chip key={f.id} label={<bdi>{f.label}</bdi>} title={f.key} kind={f.kill_switch ? 'danger' : undefined} size="xs" />
          ))}
          {flags.length > 24 ? <Chip label={fill(t('platformFeatureFlags.bulkToggleConfirm.more'), { value: String(flags.length - 24) })} size="xs" /> : null}
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <Button label={t('platformFeatureFlags.bulkToggleConfirm.cancel')} kind="ghost" onClick={onClose} />
        <Button
          label={tCount('platformFeatureFlags.bulkToggleConfirm.toggleFlags', flags.length)}
          iconName="check"
          kind="primary"
          capability={CAP.FEATURE_FLAGS_WRITE}
          disabled={bulkMutation.isPending}
          onClick={submit}
        />
      </div>
    </div>
  );
}

// ---------- Page module ----------

export function FeatureFlagsModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const [view, setView] = useState<'all' | FlagView>('all');
  const canRead = useCapability(CAP.FEATURE_FLAGS_READ);
  // W11-3 — read seam pinned to `feature_flag_summary`, the paired projection
  // view (public.v_feature_flag_summary, supabase/migrations/202604300100).
  // The view projects feature_flags.name → key, derived (enabled,
  // rollout_percentage) → status ∈ {on, off, percentage}, and exposes
  // FE-shaped fields (label/targeting/kill_switch/owners/last_updated_at)
  // server-side so this module never reads non-canonical columns from the
  // SSOT `feature_flags` table directly. Mutations route through dedicated
  // create/update/toggle/bulk RPCs (see queries.ts).
  const flagsQuery = useResourceList<FeatureFlag>('feature_flag_summary');
  const drawer = useDrawer();
  const modal = useModal();

  // AGENTS.md §2/§3: Rollout completion percentage threshold resolves
  // strictly from canonical `feature_flags_thresholds` (W48 policy seed).
  // No inline magic numbers in the LadderViz status derivation.
  const featureFlagsPolicy = useResolveSettings('feature_flags_thresholds', undefined);
  const featureFlagsThresholds = featureFlagsPolicy.data?.value as
    | { complete_pct?: number }
    | undefined;
  const completePct = featureFlagsThresholds?.complete_pct;

  const flags = useMemo(() => flagsQuery.data?.rows ?? [], [flagsQuery.data]);

  const byView = useMemo(() => {
    const groups: Record<'all' | FlagView, FeatureFlag[]> = { all: flags, rollout: [], on: [], off: [], stopped: [] };
    for (const flag of flags) {
      const group = flagView(flag);
      if (group) groups[group].push(flag);
    }
    return groups;
  }, [flags]);

  const openEditor = (flag: FeatureFlag) => {
    drawer.open({
      title: flag.label,
      size: 'lg',
      // Page-level guard above ensures completePct is non-null at render time.
      body: (
        <EditorDrawerBody
          flag={flag}
          onClose={() => drawer.close()}
          completePct={completePct as number}
        />
      ),
    });
  };

  const openNewFlag = () => {
    modal.open({
      title: t('platformFeatureFlags.featureFlagsModule.newFeatureFlag'),
      body: <NewFlagForm onClose={() => modal.close()} />,
    });
  };

  const openBulkToggle = (rows: FeatureFlag[]) => {
    if (rows.length === 0) {
      pushToast(t('platformFeatureFlags.featureFlagsModule.selectAtLeastOne'), 'warn');
      return;
    }
    modal.open({
      title: tCount('platformFeatureFlags.featureFlagsModule.bulkToggleFlag', rows.length),
      body: <BulkToggleConfirm flags={rows} onClose={() => modal.close()} />,
    });
  };

  const COLUMNS: DataTableColumn<FeatureFlag>[] = [
    {
      key: 'label',
      label: t('platformFeatureFlags.featureFlagsModule.label'),
      sortable: true,
      filterable: true,
      render: (raw, row) => (
        <span style={{ display: 'flex', flexDirection: 'column' }}>
          <bdi style={{ fontWeight: 500 }}>{String(raw ?? row.key)}</bdi>
          <bdi className="mono" style={{ fontSize: 10.5, color: 'var(--ink-3)' }}>
            {row.key}
          </bdi>
        </span>
      ),
    },
    {
      key: 'status',
      label: t('platformFeatureFlags.featureFlagsModule.status'),
      sortable: true,
      filterable: true,
      lookup: 'feature_flag_status',
      render: (_raw, row) => <StatusPill flag={row} />,
    },
    {
      key: 'targeting',
      label: t('platformFeatureFlags.featureFlagsModule.targeting'),
      filterable: false,
      render: (_raw, row) => (
        <span title={row.targeting?.summary || undefined}>{reachText(row, t, fmtNumber)}</span>
      ),
    },
    {
      key: 'key',
      label: t('platformFeatureFlags.featureFlagsModule.flagKey'),
      mono: true,
      sortable: true,
      filterable: true,
      hidden: true,
    },
    {
      key: 'owners',
      label: t('platformFeatureFlags.featureFlagsModule.owners'),
      render: (_raw, row) => {
        const owners = row.owners ?? [];
        if (owners.length === 0)
          return (
            <span className="mono" style={{ color: 'var(--ink-3)', fontSize: 11 }}>
              —
            </span>
          );
        return (
          <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
            {owners.slice(0, 2).map((o) => (
              <Chip key={o} label={o.split('@')[0] ?? o} size="xs" />
            ))}
            {owners.length > 2 ? <Chip label={`+${owners.length - 2}`} size="xs" /> : null}
          </span>
        );
      },
    },
    { key: 'last_updated_at', label: t('platformFeatureFlags.featureFlagsModule.updated'), format: 'datetime', sortable: true },
  ];

  const ROW_ACTIONS: DataTableAction<FeatureFlag>[] = [
    {
      label: t('platformFeatureFlags.featureFlagsModule.edit'),
      icon: 'edit',
      kind: 'primary',
      capability: CAP.FEATURE_FLAGS_WRITE,
      onClick: openEditor,
    },
  ];

  const BULK_ACTIONS: DataTableBulkAction<FeatureFlag>[] = [
    {
      label: t('platformFeatureFlags.featureFlagsModule.bulkToggle'),
      icon: 'refresh',
      kind: 'primary',
      capability: CAP.FEATURE_FLAGS_WRITE,
      onClick: openBulkToggle,
    },
  ];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="feature-flags"
          eyebrow={t('platformFeatureFlags.featureFlagsModule.platform')}
          titleAccent={t('platformFeatureFlags.featureFlagsModule.titleAccent')}
          titlePlain={t('platformFeatureFlags.featureFlagsModule.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.FEATURE_FLAGS_READ}
          hint={t('platformFeatureFlags.featureFlagsModule.youDoNotHave')}
        />
      </div>
    );
  }

  if (featureFlagsPolicy.isLoading) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="feature-flags"
          eyebrow={t('platformFeatureFlags.featureFlagsModule.platform')}
          titleAccent={t('platformFeatureFlags.featureFlagsModule.titleAccent')}
          titlePlain={t('platformFeatureFlags.featureFlagsModule.titlePlain')}
        />
        <StateView kind="loading" />
      </div>
    );
  }

  if (completePct == null) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="feature-flags"
          eyebrow={t('platformFeatureFlags.featureFlagsModule.platform')}
          titleAccent={t('platformFeatureFlags.featureFlagsModule.titleAccent')}
          titlePlain={t('platformFeatureFlags.featureFlagsModule.titlePlain')}
        />
        <StateView
          kind="error"
          title={t('platformFeatureFlags.featureFlagsModule.canonicalFeatureFlagsThresholds')}
          hint={t('platformFeatureFlags.featureFlagsModule.theFeatureFlagsThresholds')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="feature-flags"
        eyebrow={t('platformFeatureFlags.featureFlagsModule.platform')}
        titleAccent={t('platformFeatureFlags.featureFlagsModule.titleAccent')}
        titlePlain={t('platformFeatureFlags.featureFlagsModule.titlePlain')}
        actions={[
          <Button
            key="bulk"
            label={t('platformFeatureFlags.featureFlagsModule.bulkToggle')}
            iconName="refresh"
            kind="ghost"
            capability={CAP.FEATURE_FLAGS_WRITE}
            onClick={() => openBulkToggle(byView[view])}
          />,
          <Button
            key="new"
            label={t('platformFeatureFlags.featureFlagsModule.newFlag')}
            iconName="plus"
            kind="primary"
            capability={CAP.FEATURE_FLAGS_WRITE}
            onClick={openNewFlag}
          />,
        ]}
      />

      <div className="kpi-strip" data-testid="ff-kpi-strip">
        <KPICard label={t('platformFeatureFlags.featureFlagsModule.totalFlags')} value={fmtNumber(flags.length)} />
        <KPICard label={t('platformFeatureFlags.featureFlagsModule.on')} value={fmtNumber(byView.on.length)} tone="good" />
        <KPICard
          label={t('platformFeatureFlags.featureFlagsModule.rollout')}
          value={fmtNumber(byView.rollout.length)}
          tone="info"
        />
        <KPICard label={t('platformFeatureFlags.featureFlagsModule.off')} value={fmtNumber(byView.off.length)} />
        <KPICard
          label={t('platformFeatureFlags.featureFlagsModule.killSwitched')}
          value={fmtNumber(byView.stopped.length)}
          tone={byView.stopped.length ? 'danger' : 'neutral'}
        />
      </div>

      {flagsQuery.isLoading ? (
        <StateView kind="loading" />
      ) : flagsQuery.isError ? (
        <StateView kind="error" onRetry={() => void flagsQuery.refetch()} />
      ) : (
        <>
          <ToolTabs
            name="flags"
            ariaLabel={t('platformFeatureFlags.featureFlagsModule.titleAccent')}
            active={view}
            onChange={setView}
            tabs={[
              { id: 'all', label: t('common.all'), count: flags.length },
              { id: 'rollout', label: t('platformFeatureFlags.featureFlagsModule.rollout'), count: byView.rollout.length },
              { id: 'on', label: t('platformFeatureFlags.featureFlagsModule.on'), count: byView.on.length },
              { id: 'off', label: t('platformFeatureFlags.featureFlagsModule.off'), count: byView.off.length },
              { id: 'stopped', label: t('platformFeatureFlags.featureFlagsModule.killSwitched'), count: byView.stopped.length },
            ]}
          />
          <ToolTabPanel name="flags" active={view}>
            <DataTable<FeatureFlag>
              columns={COLUMNS}
              rows={byView[view]}
              viewKey="feature_flags"
              entityKind="feature_flags"
              searchKeys={['label', 'key', 'description']}
              emptyText={flags.length > 0 ? t('platformFeatureFlags.featureFlagsModule.noneInView') : undefined}
              onRowClick={openEditor}
              rowActions={ROW_ACTIONS}
              bulkActions={BULK_ACTIONS}
            />
          </ToolTabPanel>
        </>
      )}

      {drawer.node}
      {modal.node}
    </div>
  );
}
