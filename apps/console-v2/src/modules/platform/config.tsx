// config.tsx — every platform setting: its value in plain rows, which level decides it,
// the levels compared, and the change request. Backed by api.getSettingsCategories() + useResolveSettings() +
// useProposeSettingsChange(). Compare-scopes renders only the category's allowed scopes.
// Request-change shows impact and diff preview, then persists justification.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { ScopePill } from '@/components/ScopePill';
import { LadderViz } from '@/components/LadderViz';
import { StateView } from '@/components/StateView';
import type {
  SettingsChangePreviewResult,
  SettingsScopeTypeRegistryRow as ScopeTypeRegistryRow,
} from '@/components/SettingsChangeForm';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { useResolveSettings, useProposeSettingsChange, useApplySettingsValue, useResourceList } from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { readConsoleScopeOverride, scopeContextFromOverride } from '@/lib/scope-url';
import type { ScopeType, SettingsResolution } from '@/types/domain';
import { fill, useI18n } from '@/lib/i18n';
import { settingDomain, settingLevel, settingName } from './setting-labels';
import { SettingValue } from './setting-value';
import { SettingChangeForm, requestableLevels } from './setting-change-form';

interface SettingsCategory {
  category: string;
  domain: string;
  scopes: ScopeType[];
  approval_required?: boolean;
  schema_id: string;
}

function normalizeSettingsCategory(row: Partial<SettingsCategory> & Record<string, unknown>): SettingsCategory {
  const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
    ? (row.metadata as Record<string, unknown>)
    : {};
  const scopes = Array.isArray(row.scopes)
    ? row.scopes
    : Array.isArray(row.allowed_scopes)
      ? row.allowed_scopes
      : Array.isArray(metadata.scopes)
        ? metadata.scopes
        : [];
  const category = String(row.category ?? row.key ?? '');
  return {
    category,
    domain: String(row.domain ?? metadata.domain ?? 'General'),
    scopes: scopes.map((scope) => String(scope) as ScopeType),
    approval_required: Boolean(
      row.approval_required ??
      row.requires_approval ??
      row.side_effecting ??
      metadata.approval_required ??
      false,
    ),
    schema_id: String(row.schema_id ?? row.schema_category ?? metadata.schema_id ?? `${category}.v1`),
  };
}

/** One setting resolved at every level it allows, side by side; levels stack on a phone. */
function CompareLevelsBody({
  allowed,
  results,
}: {
  allowed: ScopeType[];
  results: Array<SettingsResolution | null>;
}) {
  const { t } = useI18n();
  return (
    <div data-testid="compare-scopes">
      <p className="state__hint">{t('platformConfig.compareScopesBody.resolvesTheSameSetting')}</p>
      <div
        style={{
          display: 'grid',
          gap: '12px',
          padding: '12px 0',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
        }}
      >
        {allowed.map((level, index) => {
          const resolution = results[index] ?? null;
          const inherited = resolution?.resolved_from && resolution.resolved_from !== level;
          return (
            <section key={level} className="card" style={{ padding: '10px' }}>
              <h3 style={{ display: 'flex', alignItems: 'center', gap: '6px', margin: '0 0 8px', fontSize: '13px' }}>
                {settingLevel(level, t)}
                {inherited ? <Chip label={t('platformConfig.scopeBox.inherit')} size="xs" /> : null}
              </h3>
              {resolution ? (
                <>
                  {resolution.value_redacted ? (
                    <p className="state__hint">{t('platformConfig.configModule.valueHidden')}</p>
                  ) : (
                    <SettingValue value={resolution.value} />
                  )}
                  <div style={{ fontSize: '11px', color: 'var(--ink-3)', marginTop: '6px' }}>
                    {fill(t('platformConfig.scopeBox.resolvedFrom'), {
                      resolved_from: settingLevel(String(resolution.resolved_from), t),
                    })}
                  </div>
                </>
              ) : (
                <p className="state__hint">{t('platformSettings.notSet')}</p>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function ConfigModule() {
  const { t, fmtList } = useI18n();
  const [search, setSearch] = useState('');
  // On a phone the setting opens under the list, so take the reader to it.
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const showDetail = () => {
    const detail = detailRef.current;
    if (!detail || !listRef.current || detail.offsetTop <= listRef.current.offsetTop) return;
    detail.focus({ preventScroll: true });
    detail.scrollIntoView({ block: 'start' });
  };
  const canRead = useCapability(CAP.SETTINGS_READ);
  const { scope, user } = useIdentity();
  const drawer = useDrawer();
  const modal = useModal();
  const propose = useProposeSettingsChange();
  const applySettings = useApplySettingsValue();
  const requestedScope = useMemo(() => readConsoleScopeOverride(), []);
  const requestedCategory = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('category') ?? '';
  }, []);

  // CLAIM-OBJECTIVES-LADDER (Phase G3) — `scope_type_registry` is the SSOT
  // for override-ladder rank + scope catalog (Global 0 < Tenant 10 < Client
  // 20 < Sender 30 < Source/Resource 40). Modal bodies + form components
  // each subscribe to the registry independently via `useResourceList` so
  // they stay reactive when the registry resolves after their JSX is
  // captured (modal.open() snapshots the body at click time).
  // W34c — module-level scope catalog used by openCompareScopes() so the
  // fallback when `selected.scopes` is null/empty is derived from the
  // canonical registry (sorted ascending by ladder_rank), not an inline
  // ['global','tenant','client','sender'] literal.
  const moduleScopeRegistryQuery = useResourceList<ScopeTypeRegistryRow>('scope_type_registry');
  const canonicalScopeOrder = useMemo<string[]>(() => {
    const rows = moduleScopeRegistryQuery.data?.rows ?? [];
    return rows.slice().sort((a, b) => a.ladder_rank - b.ladder_rank).map((r) => r.scope_type);
  }, [moduleScopeRegistryQuery.data]);

  const categoriesQuery = useResourceList<Record<string, unknown>>('settings_category_registry', {
    page_size: 500,
    sort: { key: 'category', dir: 'asc' },
  });
  const cats = useMemo<SettingsCategory[]>(() => {
    const liveRows = categoriesQuery.data?.rows ?? [];
    const rows = liveRows.length > 0
      ? liveRows
      : ((api.getSettingsCategories() as Array<Record<string, unknown>>) || []);
    return rows.map((row) => normalizeSettingsCategory(row)).filter((row) => row.category);
  }, [categoriesQuery.data]);

  const grouped = useMemo<Record<string, SettingsCategory[]>>(() => {
    const query = search.trim().toLowerCase();
    // A person may know the setting by its plain name or by its code.
    const shown = query
      ? cats.filter((c) => c.category.toLowerCase().includes(query) || settingName(c.category, t).toLowerCase().includes(query))
      : cats;
    return shown.reduce<Record<string, SettingsCategory[]>>((acc, c) => {
      (acc[c.domain] = acc[c.domain] || []).push(c);
      return acc;
    }, {});
  }, [cats, search, t]);

  const initial = useMemo(
    () =>
      cats.find((c) => c.category === requestedCategory) ??
      cats.find((c) => c.category === 'pod.required_evidence') ??
      cats[0] ??
      null,
    [cats, requestedCategory]
  );
  const [selected, setSelected] = useState<SettingsCategory | null>(initial);

  useEffect(() => {
    const requested = requestedCategory
      ? cats.find((c) => c.category === requestedCategory)
      : null;
    if (requested && selected?.category !== requested.category) {
      setSelected(requested);
      return;
    }
    if (!selected && initial) setSelected(initial);
  }, [cats, selected, initial, requestedCategory]);

  const activeScopeContext = useMemo(
    () =>
      scopeContextFromOverride(requestedScope) ??
      (scope.tenant?.id
        ? { tenant: { id: scope.tenant.id }, organization_id: scope.tenant.id }
        : undefined),
    [requestedScope, scope.tenant?.id],
  );

  const {
    data: resolution,
    isError: resolutionError,
    refetch: refetchResolution,
  } = useResolveSettings(selected?.category ?? '', activeScopeContext);

  const scopeIdForType = (scopeType: ScopeType): string => {
    if (requestedScope?.scopeType === scopeType && requestedScope.scopeId) return requestedScope.scopeId;
    switch (scopeType) {
      case 'global':
        return 'global';
      case 'tenant':
        return scope.tenant?.id ?? '';
      case 'client':
        return scope.client?.id ?? '';
      case 'sender':
        return scope.sender?.id ?? '';
      case 'source':
        return scope.source?.id ?? '';
      case 'resource':
        return scope.resource?.id ?? '';
      default:
        return '';
    }
  };

  const openCompareScopes = () => {
    if (!selected) return;
    // W34c — fallback derives from canonical `scope_type_registry`. When the
    // category does not declare an explicit scopes whitelist AND the registry
    // hasn't resolved yet, the comparator renders no rows rather than a
    // synthesized literal ladder.
    const allowed = selected.scopes ?? canonicalScopeOrder;
    // Compare-scopes samples derive from the active identity scope chain
    // (seed mode populates from seed.current_scope; live mode from real
    // session). No hardcoded client/sender/source/resource placeholders —
    // empty ids signal "scope not present in current identity" and the
    // CompareLevelsBody renders that scope as unresolved (W50 closure
    // mirrors the W22b pattern for tenant/client/sender ids).
    const samples: Record<string, Record<string, { id: string }>> = {
      global: { global: { id: scopeIdForType('global') } },
      tenant: { tenant: { id: scopeIdForType('tenant') } },
      client: { client: { id: scopeIdForType('client') } },
      sender: { sender: { id: scopeIdForType('sender') } },
      source: { source: { id: scopeIdForType('source') } },
      resource: { resource: { id: scopeIdForType('resource') } },
    };
    Promise.all(allowed.map((s) => api.resolveSettings(selected.category, samples[s] ?? samples.global)))
      .then((results) => {
        modal.open({
          title: fill(t('platformConfig.configModule.compareScopes'), { category: settingName(selected.category, t) }),
          body: (
            <CompareLevelsBody
              allowed={allowed}
              results={results as Array<SettingsResolution | null>}
            />
          ),
          footer: <Button label={t('platformConfig.configModule.close')} kind="ghost" onClick={() => modal.close()} />,
        });
      })
      .catch(() => pushToast(t('platformConfig.configModule.compareScopesFailed'), 'danger'));
  };

  const openChangeRequest = () => {
    if (!selected) return;
    modal.open({
      title: t('platformConfig.configModule.requestSettingsChange'),
      body: (
        <SettingChangeForm
          category={selected.category}
          // W54-D — fallback derives from canonical `scope_type_registry`
          // (already resolved into `canonicalScopeOrder` above, sorted by
          // ladder_rank). Replaces the inline literal
          // `['global', 'tenant', 'client', 'sender']`. AGENTS.md §2 (ZERO
          // HARDCODING) + §4 (SSOT).
          levels={requestableLevels(
            selected.scopes ?? canonicalScopeOrder,
            scopeIdForType,
            user.access_scope_type === 'platform',
          )}
          defaultLevel={requestedScope?.scopeType as ScopeType | undefined}
          initialValue={resolution?.value_redacted ? undefined : resolution?.value}
          canAutoApply={!selected.approval_required}
          onClose={() => modal.close()}
          onSubmit={async ({ scopeType, value, justification, dryRun }) => {
            try {
              const parsed = JSON.parse(value);
              const scopeId = scopeIdForType(scopeType);
              const res = (await propose.mutateAsync({
                category: selected.category,
                scope: { [scopeType]: { id: scopeId } },
                value: parsed,
                dryRun,
                justification,
              })) as SettingsChangePreviewResult;
              pushToast(dryRun ? t('platformConfig.configModule.changePreviewReady') : t('platformConfig.configModule.changeRequestSubmitted'), 'good');
              if (!dryRun) modal.close();
              return res;
            } catch (err) {
              pushToast(
                t('platformConfig.configModule.changePreviewCouldNot'),
                'danger'
              );
              return undefined;
            }
          }}
          onApply={async ({ scopeType, value, justification }) => {
            try {
              const parsed = JSON.parse(value);
              const scopeId = scopeIdForType(scopeType);
              const res = await applySettings.mutateAsync({
                category: selected.category,
                scope: { [scopeType]: { id: scopeId } },
                value: parsed,
                justification,
              });
              pushToast(
                t('platformConfig.configModule.settingApplied'),
                'good'
              );
              modal.close();
              return res;
            } catch (err) {
              pushToast(
                t('platformConfig.configModule.settingCouldNotBe'),
                'danger'
              );
              return undefined;
            }
          }}
        />
      ),
    });
  };

  const tenantId = requestedScope?.scopeType === 'tenant' ? requestedScope.scopeId : scope.tenant?.id;

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="config"
          eyebrow={t('platformConfig.configModule.platform')}
          titleAccent={t('platformConfig.configModule.titleAccent')}
          titlePlain=""
          pills={[
            tenantId ? <ScopePill scopeType="tenant" scopeId={tenantId} /> : null,
          ].filter(Boolean) as React.ReactNode[]}
        />
        <StateView
          kind="denied"
          capability={CAP.SETTINGS_READ}
          hint={t('platformConfig.configModule.youDoNotHave')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="config"
        eyebrow={t('platformConfig.configModule.platform')}
        titleAccent={t('platformConfig.configModule.titleAccent')}
        titlePlain=""
        pills={[
          tenantId ? <ScopePill scopeType="tenant" scopeId={tenantId} /> : null,
        ].filter(Boolean) as React.ReactNode[]}
        actions={[
          <Button label={t('platformConfig.configModule.compareScopes2')} iconName="git" kind="ghost" onClick={openCompareScopes} />,
          selected ? (
            <a
              className="btn btn--ghost"
              href={`/insights/resolutions?category=${encodeURIComponent(selected.category)}`}
              data-testid="config-resolution-log-link"
            >
              <Icon name="history" size={12} />
              <span>{t('platformConfig.configModule.openPolicyHistory')}</span>
            </a>
          ) : null,
          <Button
            label={t('platformConfig.configModule.requestChange')}
            iconName="edit"
            kind="primary"
            anyCapabilities={[CAP.SETTINGS_WRITE, CAP.SYSTEM_WRITE]}
            onClick={openChangeRequest}
          />,
        ]}
      />

      {/* The two panes sit side by side when there is room and stack on a phone. */}
      <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', minHeight: 0, overflow: 'auto' }}>
        <nav
          ref={listRef}
          aria-label={t('platformConfig.configModule.settingsList')}
          style={{ flex: '1 1 260px', maxWidth: '100%', borderInlineEnd: '1px solid var(--line)', paddingBottom: '12px' }}
        >
          <div className="search-input" style={{ margin: '12px 12px 0' }}>
            <Icon name="search" size={12} />
            <input
              type="search"
              value={search}
              aria-label={t('platformConfig.configModule.searchSettings')}
              placeholder={t('platformConfig.configModule.searchSettings')}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {Object.entries(grouped).map(([domain, list]) => (
            <div key={domain}>
              <div className="section-eyebrow"><bdi>{settingDomain(domain, t)}</bdi></div>
              {list.map((c) => {
                const isActive = selected?.category === c.category;
                return (
                  <button
                    key={c.category}
                    type="button"
                    className="nav-item"
                    aria-current={isActive ? 'true' : undefined}
                    style={{
                      width: 'calc(100% - 16px)',
                      margin: '0 8px',
                      textAlign: 'start',
                      background: isActive ? 'var(--accent-soft)' : 'transparent',
                      color: isActive ? 'var(--accent-ink)' : 'var(--ink-2)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                    onClick={() => {
                      setSelected(c);
                      showDetail();
                    }}
                    data-testid={`config-cat-${c.category}`}
                  >
                    <bdi>{settingName(c.category, t)}</bdi>
                  </button>
                );
              })}
            </div>
          ))}
          {cats.length > 0 && Object.keys(grouped).length === 0 ? (
            <p className="state__hint" style={{ padding: '12px' }}>{t('platformConfig.configModule.noSettingsMatch')}</p>
          ) : null}
        </nav>

        <div
          ref={detailRef}
          tabIndex={-1}
          style={{
            outline: 'none',
            flex: '999 1 min(100%, 440px)',
            minWidth: 0,
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
          }}
        >
          {!selected ? (
            <StateView kind="empty" hint={t('platformConfig.configModule.noSettingsCategoriesRegistered')} />
          ) : resolutionError ? (
            <StateView
              kind="error"
              hint={t('platformConfig.configModule.settingCouldNotLoad')}
              onRetry={() => void refetchResolution()}
            />
          ) : !resolution ? (
            <StateView kind="loading" />
          ) : (
            <>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h2 style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: '18px', margin: 0 }}>
                    <bdi>{settingName(selected.category, t)}</bdi>
                  </h2>
                  <Chip
                    label={t(
                      selected.approval_required
                        ? 'platformConfig.configModule.approvalRequired'
                        : 'platformConfig.configModule.autoApply',
                    )}
                    kind={selected.approval_required ? 'info' : 'neutral'}
                    size="xs"
                  />
                </div>
                <div style={{ fontSize: '11px', color: 'var(--ink-3)', marginTop: '4px', overflowWrap: 'anywhere' }}>
                  <bdi className="mono">{selected.category}</bdi>
                  {' · '}
                  <bdi className="mono" title={t('platformConfig.configModule.schemaIdServerSide')}>{selected.schema_id}</bdi>
                </div>
              </div>

              <section className="card">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                  <h3 className="eyebrow" style={{ margin: 0 }}>
                    {t('platformConfig.configModule.resolvedValue')}
                  </h3>
                  <span style={{ flex: 1 }} />
                  {/* The level that won, from the ladder entry that matches `resolved_from`.
                      A missing entry is an error to show, not a gap to hide. */}
                  {(() => {
                    const winning = resolution.ladder_path.find((p) => p.scope_type === resolution.resolved_from);
                    if (!winning || (winning.scope_id == null && winning.scope_type !== 'global')) return null;
                    return <ScopePill scopeType={resolution.resolved_from} scopeId={winning.scope_id ?? undefined} />;
                  })()}
                </div>
                {!resolution.ladder_path.some(
                  (p) => p.scope_type === resolution.resolved_from && (p.scope_id != null || p.scope_type === 'global'),
                ) ? (
                  <StateView kind="error" hint={t('platformConfig.configModule.theSavedPolicySource')} />
                ) : null}
                {resolution.override_of ? (
                  <Chip
                    kind="warn"
                    size="xs"
                    label={fill(t('platformConfig.configModule.overrideReplaces'), {
                      resolved_from: settingLevel(String(resolution.resolved_from), t),
                      override_of: settingLevel(String(resolution.override_of), t),
                    })}
                  />
                ) : null}
                {resolution.value_redacted ? (
                  <p className="state__hint">{t('platformConfig.configModule.valueHidden')}</p>
                ) : (
                  <SettingValue value={resolution.value} />
                )}
              </section>

              <section>
                <h3 className="eyebrow">{t('platformConfig.configModule.scopeLadder')}</h3>
                <LadderViz resolution={resolution} />
                <p className="state__hint">
                  {fill(t('platformConfig.configModule.scopes'), {
                    value: fmtList((selected.scopes ?? []).map((level) => settingLevel(level, t))),
                  })}
                </p>
              </section>
            </>
          )}
        </div>
      </div>

      {drawer.node}
      {modal.node}
    </div>
  );
}
