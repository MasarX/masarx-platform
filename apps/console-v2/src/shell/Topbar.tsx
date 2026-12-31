// Topbar.tsx — 44px dark chrome bar with brand, breadcrumbs, command trigger,
// one scope control, density/lang/theme/bell/user buttons (display settings move
// to the account drawer on phones). Pure presentation; behaviour
// is delegated through props/context (theme, i18n, identity).
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Icon } from '@/components/Icon';
import { Kbd } from '@/components/Kbd';
import { fill, useI18n } from '@/lib/i18n';
import { useTheme } from '@/lib/theme';
import { useIdentity } from '@/lib/identity';
import { useResource, useResolveSettings } from '@/lib/queries';
import { buildRouteBreadcrumbs, type RouteBreadcrumb } from '@/lib/route-meta';
import { useLocation } from '@tanstack/react-router';
import { ROLE_LOOKUP_CATEGORY, resolveUiRoleLabel } from '@masarx/ui/role-label';
import { resolveTenantBranding } from '@masarx/config/tenant-branding';
import * as api from '@/lib/api';
import { TenantPicker } from './TenantPicker';
import { useOrganizationLogoUrl } from '@/modules/platform/_organization-settings-queries';

export interface TopbarProps {
  /** Open command palette (⌘K). Provided by AppShell. */
  onOpenPalette?: () => void;
  /** Open scope palette (⌘P) — clicking the scope pill or env. */
  onOpenScopePalette?: () => void;
  /** Toggle the notifications panel. */
  onToggleNotifs?: () => void;
  /** Open the user menu drawer. */
  onOpenUserMenu?: () => void;
  /** Whether the sidenav drawer is open; the toggle shows only at phone width. */
  navOpen?: boolean;
  /** Toggle the sidenav (same state as the sidenav pin). */
  onToggleNav?: () => void;
  /** Whether the bell should show an unread dot. */
  hasUnreadNotifs?: boolean;
  /** Optional override for breadcrumb segments. Falls back to deriving from path. */
  crumbs?: string[];
}

function initialsOf(name: string): string {
  return (name || '?')
    .split(' ')
    .map((part) => part[0] ?? '')
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

export function Topbar({
  onOpenPalette,
  onOpenScopePalette,
  onToggleNotifs,
  onOpenUserMenu,
  navOpen = false,
  onToggleNav,
  hasUnreadNotifs = false,
  crumbs,
}: TopbarProps) {
  const {
    user,
    scope,
    isPlatformUser,
    isAuthenticated,
    currentTenantId,
    hasCapability,
  } = useIdentity();
  const { locale, toggleLocale, t } = useI18n();
  const { theme, density, cycleTheme, cycleDensity } = useTheme();
  const location = useLocation();
  const themeLabel = t(`app.themeCycle.${theme}`);
  const [failedLogoUrl, setFailedLogoUrl] = useState<string | null>(null);

  // These reads are keyed by the active organization. The API/RLS boundary
  // remains authoritative for which organization the session may read.
  const tenantId = scope?.tenant?.id ?? currentTenantId() ?? '';
  // Organization rows and signed logos are privileged resources. Keep users
  // without the matching capability on the local safe fallback path instead
  // of issuing requests that the server must reject.
  const canReadOrganization =
    isAuthenticated && Boolean(tenantId) && hasCapability('organizations.read');
  const canReadOrganizationLogo =
    canReadOrganization && hasCapability('organizations.write');
  const organizationQuery = useResource<Record<string, unknown>>(
    'organizations',
    canReadOrganization ? tenantId : undefined,
  );
  const organization = organizationQuery.data;
  const organizationDefaults = organization?.default_settings;
  const organizationBrandingRecord = useMemo(() => {
    const organizationBranding = organizationDefaults && typeof organizationDefaults === 'object' && !Array.isArray(organizationDefaults)
      ? (organizationDefaults as Record<string, unknown>).branding
      : undefined;
    return organizationBranding && typeof organizationBranding === 'object' && !Array.isArray(organizationBranding)
      ? (organizationBranding as Record<string, unknown>)
      : {};
  }, [organizationDefaults]);
  const logoArtifactId = typeof organizationBrandingRecord.logo_artifact_id === 'string'
    ? organizationBrandingRecord.logo_artifact_id
    : undefined;
  const logoQuery = useOrganizationLogoUrl(
    tenantId,
    canReadOrganizationLogo ? logoArtifactId : undefined,
  );
  const settingsScope = useMemo(() => (tenantId ? { organization_id: tenantId } : undefined), [tenantId]);
  const currencyQuery = useResolveSettings('tenant_currency', settingsScope, {
    enabled: isAuthenticated && Boolean(tenantId),
  });

  const branding = useMemo(() => {
    const defaults = { orgName: t('app.name'), locale };
    const currencyValue = currencyQuery.data?.value;
    const currency = currencyValue && typeof currencyValue === 'object' && !Array.isArray(currencyValue)
      ? (currencyValue as Record<string, unknown>).iso_code
      : undefined;
    return resolveTenantBranding(
      {
        organizationId: tenantId,
        orgName: organization?.name ?? scope?.tenant?.label,
        locale: organization?.locale,
        ...organizationBrandingRecord,
        logoUrl: logoQuery.data ?? organizationBrandingRecord.logo_url,
        defaultCurrency: currency,
      },
      defaults,
    );
  }, [currencyQuery.data?.value, locale, logoQuery.data, organization, organizationBrandingRecord, scope?.tenant?.label, t, tenantId]);

  const logoLoadFailed = branding.logoUrl !== null && failedLogoUrl === branding.logoUrl;

  const initials = useMemo(() => initialsOf(user?.name ?? ''), [user?.name]);
  const roleLabel = resolveUiRoleLabel(user?.role, { locale, lookupRows: api.getLookups(ROLE_LOOKUP_CATEGORY) });
  // With no tenant row the pill shows neutral catalog labels ("Active tenant", "Tenant scope"), never a seeded tenant.
  const tenantLabel = branding.orgName.trim() || t('shell.topbar.activeTenant');
  const subLabel =
    scope?.client?.label?.trim() ||
    (user?.access_scope_type === 'platform'
      ? t('shell.topbar.platformScope')
      : user?.access_scope_type === 'sender'
        ? t('shell.topbar.senderScope')
        : t('shell.topbar.tenantScope'));
  const breadcrumbs: RouteBreadcrumb[] =
    crumbs && crumbs.length > 0
      ? crumbs.map((label) => ({ label }))
      : buildRouteBreadcrumbs(location.pathname, t);
  const page = breadcrumbs[breadcrumbs.length - 1]?.label ?? '';
  useEffect(() => {
    document.title = fill(t('routes.documentTitle'), { page });
  }, [page, t]);

  const scopeText = (
    <>
      <Icon name="building" size={13} />
      <span className="scope-pill__name">{tenantLabel}</span>
      <span className="scope-sep" aria-hidden="true">·</span>
      <span className="scope-pill__sub">{subLabel}</span>
    </>
  );

  return (
    <header
      className="topbar"
      role="banner"
      style={
        {
          '--action': branding.primaryColor,
          '--action-ink': branding.primaryInk,
          '--accent': branding.accentColor,
          '--accent-ink': branding.accentInk,
        } as CSSProperties
      }
    >
      {onToggleNav ? (
        <button
          className="icon-btn topbar__nav-toggle"
          type="button"
          aria-label={t('shell.topbar.navigation')}
          aria-expanded={navOpen}
          aria-controls="primary-nav"
          onClick={onToggleNav}
        >
          <Icon name="list" size={16} />
        </button>
      ) : null}
      <div className="topbar__brand" aria-label={branding.orgName || t('shell.topbar.brandLabel')}>
        <span className="brand-mark" aria-hidden={branding.logoUrl && !logoLoadFailed ? undefined : true}>
          {branding.logoUrl && !logoLoadFailed ? (
            <img
              src={branding.logoUrl}
              alt=""
              width={24}
              height={24}
              onError={() => setFailedLogoUrl(branding.logoUrl)}
            />
          ) : (
            <svg viewBox="0 0 20 20" width={24} height={24}>
              {/* The M is a route between two stops. */}
              <rect x="0" y="0" width="20" height="20" rx="5.5" fill="rgb(var(--ui-action))" />
              <path
                d="M5 14.5 L5 6.5 L10 11.5 L15 6.5 L15 14.5"
                stroke="rgb(var(--ui-action-ink))"
                strokeWidth="2.3"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="15" cy="14.5" r="2.3" fill="rgb(var(--ui-action))" stroke="rgb(var(--ui-action-ink))" strokeWidth="1.5" />
            </svg>
          )}
        </span>
        <span className="brand-name">{t('app.name')}</span>
        <span className="brand-sep">/</span>
        <span className="brand-app">{t('shell.topbar.console')}</span>
        <span className="brand-sep">·</span>
        <span className="brand-role">{roleLabel}</span>
      </div>

      <nav className="topbar__crumbs" aria-label={t('shell.topbar.breadcrumb')}>
        {breadcrumbs.map((part, i) => (
          <span key={`${part.label}-${i}`} className="crumb-wrap">
            {i > 0 ? <span className="crumb-sep">›</span> : null}
            {part.to ? (
              <a
                className="crumb crumb--link"
                href={part.to}
              >
                {part.label}
              </a>
            ) : (
              <span className="crumb" aria-current={i === breadcrumbs.length - 1 ? 'page' : undefined}>
                {part.label}
              </span>
            )}
          </span>
        ))}
      </nav>

      <div className="topbar__spacer" />

      <button
        id="cmd-trigger"
        data-testid="cmd-trigger"
        className="cmd-trigger"
        type="button"
        // WCAG 2.5.3: the name holds all visible text (placeholder and ⌘K), then the action.
        aria-label={`${t('app.search')} ⌘K, ${t('app.openPalette')}`}
        title={t('shell.topbar.openPalette')}
        aria-haspopup="dialog"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={onOpenPalette}
      >
        <span className="cmd-trigger__icon" aria-hidden="true">
          <Icon name="search" size={12} />
        </span>
        <span className="cmd-trigger__placeholder">{t('app.search')}</span>
        <Kbd>⌘K</Kbd>
      </button>

      {/* One scope control: platform users switch organization here, everyone else sees where they work. */}
      {isPlatformUser() ? (
        <TenantPicker subLabel={subLabel} />
      ) : onOpenScopePalette ? (
        <button
          className="topbar__scope"
          type="button"
          // WCAG 2.5.3: the name comes from the visible scope; the hint is a description.
          aria-haspopup="dialog"
          title={t('app.switchScope')}
          onClick={onOpenScopePalette}
        >
          {scopeText}
        </button>
      ) : (
        <div className="topbar__scope topbar__scope--static">{scopeText}</div>
      )}

      <div className="topbar__actions">
        <button
          className="icon-btn topbar__display"
          type="button"
          aria-label={t('shell.topbar.cycleDensity')}
          title={fill(t('shell.topbar.densityTitle'), { density: t(`shell.density.${density}`, density) })}
          onClick={cycleDensity}
        >
          <Icon name="density" size={14} />
        </button>
        <button
          className="icon-btn topbar__display"
          type="button"
          // WCAG 2.5.3: the name starts with the visible AR/EN label.
          aria-label={t('app.switchLanguage')}
          onClick={toggleLocale}
        >
          <span lang={locale === 'en' ? 'ar' : 'en'}>{t('shell.topbar.otherLocale')}</span>
        </button>
        <button
          className="icon-btn topbar__display"
          type="button"
          aria-label={themeLabel}
          title={themeLabel}
          onClick={cycleTheme}
        >
          <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
          </svg>
        </button>
        <button
          id="notifs-trigger"
          className="icon-btn"
          type="button"
          aria-label={t('shell.notifications')}
          onClick={onToggleNotifs}
        >
          <Icon name="bell" size={14} />
          {hasUnreadNotifs ? <span className="bell-dot" aria-hidden="true" /> : null}
        </button>
        {/* WCAG 2.5.3: the name starts with the visible initials. */}
        <button className="user-btn" type="button" aria-label={`${initials || 'U'}, ${t('app.userMenu')}`} onClick={onOpenUserMenu}>
          <span className="avatar" aria-hidden="true">{initials || 'U'}</span>
          <span className="caret" aria-hidden="true">▾</span>
        </button>
      </div>
    </header>
  );
}
