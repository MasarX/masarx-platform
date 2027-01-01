// TenantPicker.tsx — platform-only tenant switcher.
//
// VISIBILITY: only platform users (`useIdentity().isPlatformUser()`) see the
// picker. The 4-tier access scope contract means a tenant-bound user
// (`access_scope_type === 'tenant'`) cannot leave their org via the UI; their
// `current_user_org_id()` is RLS-enforced server-side. Portal users
// (client/sender) never reach the shell at all (see `AppGuard`).
//
// DATA: hierarchy nodes come from the canonical reads contract via
// `useCompleteResourceList<HierarchyNodeRow>('hierarchy_nodes')`. The live
// registry entry checks each node against the caller’s scope and keeps the picker from silently falling
// back to organization rows when hierarchy data is unavailable.
//
// SELECTION: writes the chosen tenant and deterministic hierarchy cache key
// into the legacy UI `Scope` ladder via `switchScope({ tenant })`. The user's own `access_scope_type` stays
// `platform` — only the *active* lens changes. This mirrors how a real
// platform admin browsing one tenant's data still has cross-tenant RLS reach.
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useIdentity } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';
import { Icon } from '@/components/Icon';
import { fill, useOptionalI18n, useT } from '@/lib/i18n';

export interface HierarchyNodeRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  node_type: string;
  node_key: string;
  label_en: string;
  label_ar: string;
  depth?: number;
  is_active: boolean;
}

export interface TenantPickerProps {
  /** Optional className to compose with parent topbar layout. */
  className?: string;
  /** The client, or the access level when no client is chosen, shown after the organization. */
  subLabel?: string;
}

/**
 * Platform-only tenant switcher. Returns `null` for non-platform users so the
 * topbar layout is unaffected for tenant/portal sessions.
 */
export function TenantPicker({ className, subLabel }: TenantPickerProps) {
  const { isPlatformUser, scope, switchScope } = useIdentity();
  const [open, setOpen] = useState(false);
  const t = useT();
  const locale = useOptionalI18n()?.locale ?? 'en';
  const popRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        popRef.current?.contains(t) ||
        btnRef.current?.contains(t)
      )
        return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Always call hooks unconditionally to satisfy rules-of-hooks; bail-out
  // happens AFTER the hooks are wired so React never sees a hook order swap.
  const platform = isPlatformUser();
  const hierarchyQuery = useCompleteResourceList<HierarchyNodeRow>(
    'hierarchy_nodes',
    { sort: { key: 'label_en', dir: 'asc' } },
    { enabled: platform },
  );
  const [search, setSearch] = useState('');

  const entries = useMemo(() => (hierarchyQuery.data?.rows ?? []).flatMap((node) => {
    const id = node.organization_id;
    if (!id || !node.is_active) return [];
    const label = locale === 'ar' ? node.label_ar : node.label_en;
    const scopeKey = node.node_type === 'org' ? `organization:${id}` : `hierarchy:${node.id}`;
    return [{ node, tenant: { id, label, rank: 2 as const, scopeKey, nodeId: node.id } }];
  }), [hierarchyQuery.data?.rows, locale]);
  const handlePick = useCallback(
    (tenant: (typeof entries)[number]['tenant']) => {
      switchScope({ tenant });
      setOpen(false);
      btnRef.current?.focus();
    },
    [switchScope],
  );

  const activeScopeKey = scope?.tenant?.scopeKey ?? `organization:${scope?.tenant?.id}`;
  const activeLabel = scope?.tenant?.label ?? '—';
  const reach = subLabel ?? t('shell.tenantPicker.platform');
  const filteredOrgs = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(({ node, tenant }) =>
      `${tenant.label} ${tenant.id} ${node.id} ${node.node_type}`.toLowerCase().includes(needle),
    );
  }, [entries, search]);
  const wrapperClass = ['tenant-picker', className].filter(Boolean).join(' ');

  if (!platform) return null;

  return (
    <div className={wrapperClass} data-testid="tenant-picker">
      <button
        ref={btnRef}
        type="button"
        className="tenant-picker__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={fill(t('shell.tenantPicker.triggerLabel'), { name: `${activeLabel} · ${reach}` })}
        title={t('shell.tenantPicker.platformTitle')}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="building" size={12} />
        <span className="tenant-picker__name">{activeLabel}</span>
        <span className="scope-sep" aria-hidden="true">·</span>
        <span className="scope-pill__sub">{reach}</span>
        <span className="tenant-picker__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? (
        <div
          ref={popRef}
          className="tenant-picker__pop"
          role="listbox"
          aria-label={t('shell.tenantPicker.switch')}
        >
          <div className="tenant-picker__head">
            <span className="tenant-picker__heading">{t('shell.tenantPicker.switch')}</span>
            <span className="tenant-picker__hint">
              {t('shell.tenantPicker.hint')}
            </span>
          </div>
          <label className="tenant-picker__search-label" htmlFor="tenant-picker-search">
            {t('shell.tenantPicker.search')}
          </label>
          <input
            id="tenant-picker-search"
            className="tenant-picker__search"
            type="search"
            value={search}
            placeholder={t('shell.tenantPicker.searchPlaceholder')}
            onChange={(event) => setSearch(event.target.value)}
          />
          <ul className="tenant-picker__list">
            {hierarchyQuery.isLoading ? (
              <li className="tenant-picker__empty">{t('shell.tenantPicker.loading')}</li>
            ) : hierarchyQuery.isError ? (
              <li className="tenant-picker__empty">{t('shell.tenantPicker.hierarchyError')}</li>
            ) : entries.length === 0 ? (
              <li className="tenant-picker__empty">{t('shell.tenantPicker.none')}</li>
            ) : filteredOrgs.length === 0 ? (
              <li className="tenant-picker__empty">{t('shell.tenantPicker.noMatch')}</li>
            ) : (
              filteredOrgs.map(({ node, tenant }) => {
                const isActive = tenant.scopeKey === activeScopeKey;
                const depth = node.depth ?? 0;
                return (
                  <li key={node.id} role="presentation">
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={
                        isActive
                          ? 'tenant-picker__item tenant-picker__item--active'
                          : 'tenant-picker__item'
                      }
                      style={{ paddingInlineStart: `${0.75 + depth * 0.9}rem` }}
                      onClick={() => handlePick(tenant)}
                    >
                      <span className="tenant-picker__item-name">{tenant.label}</span>
                      <span className="tenant-picker__item-id mono" dir="ltr">{node.node_type}</span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
