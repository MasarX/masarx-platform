// TenantPicker.tsx — platform-only tenant switcher.
//
// VISIBILITY: only platform users (`useIdentity().isPlatformUser()`) see the
// picker. The 4-tier access scope contract means a tenant-bound user
// (`access_scope_type === 'tenant'`) cannot leave their org via the UI; their
// `current_user_org_id()` is RLS-enforced server-side. Portal users
// (client/sender) never reach the shell at all (see `AppGuard`).
//
// DATA: tenants come from the platform tenant directory RPC. Search and
// continuation cursors stay server-side so this control never downloads an
// unbounded organization list.
//
// SELECTION: writes the chosen tenant into the legacy UI `Scope` ladder via
// `switchScope({ tenant })`. The user's own `access_scope_type` stays
// `platform` — only the *active* lens changes. This mirrors how a real
// platform admin browsing one tenant's data still has cross-tenant RLS reach.
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useIdentity } from '@/lib/identity';
import { usePlatformTenantPages } from '@/lib/tenant-queries';
import type { TenantRow } from '@/lib/data-source/tenants';
import { Icon } from '@/components/Icon';
import { fill, useT } from '@/lib/i18n';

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
  const [search, setSearch] = useState('');
  const orgsQuery = usePlatformTenantPages(search, platform && open);

  const handlePick = useCallback(
    (org: Pick<TenantRow, 'id' | 'name'>) => {
      // Mirror the existing scope ladder shape (rank 2 = tenant in the
      // existing demo Scope; the access_scope_type tier on the user is
      // independent and stays 'platform' for cross-tenant reach).
      switchScope({ tenant: { id: org.id, label: org.name, rank: 2 } });
      setOpen(false);
      btnRef.current?.focus();
    },
    [switchScope],
  );

  const activeId = scope?.tenant?.id ?? null;
  const activeLabel = scope?.tenant?.label ?? '—';
  const reach = subLabel ?? t('shell.tenantPicker.platform');
  const orgs = useMemo(
    () => (orgsQuery.data?.pages.flatMap((page) => page.tenants) ?? []) as TenantRow[],
    [orgsQuery.data?.pages],
  );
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
            {orgsQuery.isLoading ? (
              <li className="tenant-picker__empty">{t('shell.tenantPicker.loading')}</li>
            ) : orgs.length === 0 ? (
              <li className="tenant-picker__empty">
                {search.trim() ? t('shell.tenantPicker.noMatch') : t('shell.tenantPicker.none')}
              </li>
            ) : (
              orgs.map((org) => {
                const isActive = org.id === activeId;
                return (
                  <li key={org.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={
                        isActive
                          ? 'tenant-picker__item tenant-picker__item--active'
                          : 'tenant-picker__item'
                      }
                      onClick={() => handlePick(org)}
                    >
                      <span className="tenant-picker__item-name">{org.name}</span>
                      <span className="tenant-picker__item-id mono" dir="ltr">{org.id}</span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
          {orgsQuery.hasNextPage ? (
            <button
              type="button"
              className="tenant-picker__load-more"
              onClick={() => void orgsQuery.fetchNextPage()}
              disabled={orgsQuery.isFetchingNextPage}
            >
              {orgsQuery.isFetchingNextPage ? t('shell.tenantPicker.loading') : t('shell.tenantPicker.loadMore')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
