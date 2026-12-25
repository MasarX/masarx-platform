// UserMenuDrawer.tsx — right slide-out drawer mounted by AppShell when the
// Topbar user-menu button is pressed. Surfaces:
//   1. Profile summary  — name, email, role, scope tier label.
//   2. Quick links      — Settings, Sessions, Keyboard shortcuts. Each link
//                         only renders when a sensible target exists; the
//                         shortcuts entry is wired through the AppShell-owned
//                         shortcuts modal opener so we stay row-driven and do
//                         not hardcode keymaps in this surface.
//   3. Sign-out         — invokes the Console auth seam so Supabase refresh
//                         tokens, local query cache, and redirect state are
//                         cleared together. When the client is null, we clear local
//                         identity state through `useIdentity().setRole('guest')`
//                         which falls back gracefully (the data-source treats
//                         unknown roles as a wildcard reset; we add a guard so
//                         we never throw if the in-memory `setRole` rejects).
//
// The drawer is intentionally a *controlled* surface (open + onClose) so the
// AppShell owns the open/close ladder identically to how it owns notifs-panel.
// We use the underlying `<Drawer>` component (Radix Dialog) directly rather
// than the imperative `useDrawer` hook because the body is statically known
// and we want declarative wiring from AppShell — same pattern decisionTrail's
// `DecisionTrailDrawer` follows.
import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Drawer } from '@/components/Drawer';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { SessionsList } from '@/components/SessionsList';
import { UserDevicesList } from '@/components/UserDevicesList';
import { useIdentity } from '@/lib/identity';
import { useRouter } from '@tanstack/react-router';
import { getSupabaseClient } from '@/lib/supabase';
import { CONSOLE_LOGIN_PATH, signOutConsole } from '@/lib/auth';
import { pushToast } from '@/components/toastStore';
import { fill, useI18n } from '@/lib/i18n';
import { useTheme } from '@/lib/theme';
import { ROLE_LOOKUP_CATEGORY, resolveUiRoleLabel } from '@masarx/ui/role-label';
import * as api from '@/lib/api';

// Quick-link target spec. Each entry resolves to a route path or to a callback
// (e.g. open the keyboard-shortcuts modal). We declare them in one place so
// adding a new link is one row, not a code-shape change.
interface QuickLink {
  key: string;
  label: string;
  hint?: string;
  // Either a route path…
  routePath?: string;
  // …or an explicit handler (used for shortcuts modal).
  onPick?: () => void;
}

function buildQuickLinks(opts: {
  onOpenShortcuts?: () => void;
  t: (path: string) => string;
}): QuickLink[] {
  const { t } = opts;
  // Only surface quick links whose target actually exists today. The
  // /platform/* routes below are real (see src/routes/platform/*.tsx) so the
  // links never 404.
  const links: QuickLink[] = [
    {
      key: 'settings',
      label: t('shell.userMenu.settings'),
      hint: t('shell.userMenu.settingsHint'),
      routePath: '/platform/organization-settings',
    },
    // English catalog copy for this link: label: 'Access control', hint: 'Scope policy and roles'.
    {
      key: 'access',
      label: t('shell.userMenu.access'),
      hint: t('shell.userMenu.accessHint'),
      routePath: '/platform/access',
    },
  ];
  if (opts.onOpenShortcuts) {
    links.push({
      key: 'shortcuts',
      label: t('shell.userMenu.shortcuts'),
      hint: t('shell.userMenu.shortcutsHint'),
      onPick: opts.onOpenShortcuts,
    });
  }
  return links;
}

function initialsOf(name: string, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim().slice(0, 2).toUpperCase();
  return (name || '?')
    .split(' ')
    .map((part) => part[0] ?? '')
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function scopeLabel(args: {
  scopeType: string;
  tenantLabel?: string;
  clientLabel?: string;
  senderLabel?: string;
  t: (path: string) => string;
}): string {
  const { t } = args;
  // Plain-language summary of the user's effective scope tier. Mirrors the
  // backend SSOT order (platform → tenant → client → sender).
  if (args.scopeType === 'platform') return t('shell.userMenu.scopePlatform');
  if (args.scopeType === 'tenant') return fill(t('shell.userMenu.scopeTenant'), { name: args.tenantLabel ?? '—' });
  if (args.scopeType === 'client') return fill(t('shell.userMenu.scopeClient'), { name: args.clientLabel ?? '—' });
  if (args.scopeType === 'sender') return fill(t('shell.userMenu.scopeSender'), { name: args.senderLabel ?? '—' });
  return args.scopeType;
}

export interface UserMenuDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Optional shortcut-modal opener forwarded from AppShell. */
  onOpenShortcuts?: () => void;
}

export function UserMenuDrawer({ open, onClose, onOpenShortcuts }: UserMenuDrawerProps) {
  const identity = useIdentity();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { locale, toggleLocale, t } = useI18n();
  const { theme, density, cycleTheme, cycleDensity } = useTheme();
  const { user, scope } = identity;

  const tenantLabel = scope?.tenant?.label;
  const clientLabel = scope?.client?.label;
  const senderLabel = scope?.sender?.label;

  const initials = initialsOf(user?.name ?? '', user?.initials);
  const roleLabel = resolveUiRoleLabel(user?.role, { locale, lookupRows: api.getLookups(ROLE_LOOKUP_CATEGORY) });
  const scopeText = scopeLabel({
    scopeType: identity.currentScopeType(),
    tenantLabel,
    clientLabel,
    senderLabel,
    t,
  });

  const quickLinks = buildQuickLinks({ onOpenShortcuts, t });

  // The top bar hides these three on phones, so the drawer is where they live there.
  const displayRows = [
    { key: 'theme', label: t('shell.userMenu.theme'), value: t(`shell.userMenu.themeValue.${theme}`), onPick: cycleTheme },
    { key: 'density', label: t('shell.userMenu.density'), value: t(`shell.density.${density}`, density), onPick: cycleDensity },
    { key: 'language', label: t('shell.userMenu.language'), value: t('shell.userMenu.languageValue'), onPick: toggleLocale },
  ];

  const [endingOthers, setEndingOthers] = useState(false);
  const handleSignOutOthers = async () => {
    const sb = getSupabaseClient();
    if (!sb) return;
    setEndingOthers(true);
    try {
      const { error } = await sb.auth.signOut({ scope: 'others' });
      if (error) throw error;
      pushToast(t('shell.userMenu.signedOutOthers'), 'good');
      await queryClient.invalidateQueries({ queryKey: ['user_sessions'] });
    } catch {
      pushToast(t('shell.userMenu.signOutOthersFailed'), 'danger');
    } finally {
      setEndingOthers(false);
    }
  };

  const handleSignOut = useCallback(async () => {
    // Live mode: route through Supabase auth so refresh tokens get revoked
    // and the persisted session in localStorage is cleared. We deliberately
    // do not eat unknown errors — push a toast so the user sees the failure.
    const sb = getSupabaseClient();
    if (sb) {
      try {
        await signOutConsole();
        pushToast(t('shell.userMenu.signedOut'), 'good');
      } catch (e) {
        pushToast(fill(t('shell.userMenu.signOutFailed'), { reason: (e as Error).message ?? t('shell.unknown') }), 'danger');
        return;
      }
      onClose();
      queryClient.clear();
      if (typeof window !== 'undefined') {
        window.location.assign(CONSOLE_LOGIN_PATH);
      }
      return;
    }

    // In-memory mode: there is no live session to revoke. Roll the active
    // role back to a benign tier so the AppGuard repaints to a denied state
    // and the operator chrome unmounts. We swallow `setRole` failures (e.g.
    // unknown role id) so the button never throws.
    try {
      identity.setRole('guest');
    } catch {
      /* in-memory setRole is permissive; if a future build rejects unknown
         ids we still want the drawer to close cleanly. */
    }
    pushToast(t('shell.userMenu.signedOut'), 'info');
    onClose();
  }, [identity, onClose, queryClient, t]);

  return (
    <Drawer
      open={open}
      title={t('shell.userMenu.title')}
      size="sm"
      onClose={onClose}
      className="user-menu-drawer"
    >
      <div data-testid="user-menu-drawer">
        {/* Profile summary */}
        <section
          className="user-menu-drawer__profile"
          aria-label={t('shell.userMenu.profile')}
          data-testid="user-menu-profile"
          style={{
            display: 'flex',
            gap: 12,
            alignItems: 'center',
            padding: '4px 4px 16px',
          }}
        >
          <span
            className="avatar avatar--lg"
            aria-hidden="true"
            style={{
              width: 44,
              height: 44,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 999,
              background: 'var(--accent-soft)',
              color: 'var(--accent, var(--ink))',
              fontWeight: 600,
              letterSpacing: '0.04em',
            }}
          >
            {initials || '?'}
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span
              className="user-menu-drawer__name"
              data-testid="user-menu-name"
              style={{ fontWeight: 600, lineHeight: 1.2 }}
            >
              {user?.name ?? t('shell.userMenu.unknownUser')}
            </span>
            {user?.email ? (
              <span
                className="user-menu-drawer__email mono"
                data-testid="user-menu-email"
                style={{ fontSize: 12, color: 'var(--ink-2)' }}
              >
                {user.email}
              </span>
            ) : null}
            <span
              className="user-menu-drawer__role"
              data-testid="user-menu-role"
              style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 4 }}
            >
              <Chip label={roleLabel} kind="info" />
              <span style={{ marginInlineStart: 8 }} data-testid="user-menu-scope">
                {scopeText}
              </span>
            </span>
          </div>
        </section>

        {/* Quick links */}
        <div className="section-eyebrow">{t('shell.userMenu.quickLinks')}</div>
        <ul
          className="user-menu-drawer__links"
          aria-label={t('shell.userMenu.quickLinks')}
          style={{ listStyle: 'none', padding: '4px 0', margin: 0 }}
        >
          {quickLinks.map((link) => (
            <li key={link.key}>
              <button
                type="button"
                className="user-menu-drawer__link"
                data-testid={`user-menu-link-${link.key}`}
                onClick={() => {
                  if (link.onPick) {
                    link.onPick();
                    onClose();
                    return;
                  }
                  if (link.routePath) {
                    router.navigate({ to: link.routePath as never });
                    onClose();
                  }
                }}
                style={{
                  width: '100%',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '10px 12px',
                  background: 'transparent',
                  border: 0,
                  textAlign: 'inherit',
                  cursor: 'pointer',
                  color: 'inherit',
                }}
              >
                <span style={{ fontWeight: 500 }}>{link.label}</span>
                {link.hint ? (
                  <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{link.hint}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>

        {/* Display - each press moves to the next choice; the drawer stays open so the change shows. */}
        <div className="section-eyebrow">{t('shell.userMenu.display')}</div>
        <ul
          className="user-menu-drawer__links"
          aria-label={t('shell.userMenu.display')}
          style={{ listStyle: 'none', padding: '4px 0', margin: 0 }}
        >
          {displayRows.map((row) => (
            <li key={row.key}>
              <button
                type="button"
                className="user-menu-drawer__link"
                data-testid={`user-menu-display-${row.key}`}
                onClick={row.onPick}
                style={{
                  width: '100%',
                  minHeight: 44,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '10px 12px',
                  background: 'transparent',
                  border: 0,
                  textAlign: 'inherit',
                  cursor: 'pointer',
                  color: 'inherit',
                }}
              >
                <span style={{ fontWeight: 500 }}>{row.label}</span>{' '}
                <span style={{ color: 'var(--ink-2)' }}>{row.value}</span>
              </button>
            </li>
          ))}
        </ul>

        {/* Your sessions - backend-backed auth session summary scoped to the current user. */}
        {user?.id ? (
          <div style={{ padding: '4px 12px 0' }} data-testid="user-menu-sessions">
            <SessionsList userId={user.id} title={t('shell.userMenu.sessions')} />
            {getSupabaseClient() ? (
              <div style={{ padding: '8px 0' }}>
                <Button
                  label={endingOthers ? t('shell.userMenu.signingOutOthers') : t('shell.userMenu.signOutOthers')}
                  iconName="lock"
                  kind="ghost"
                  size="sm"
                  disabled={endingOthers}
                  onClick={() => void handleSignOutOthers()}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Your devices - backend-backed user_device_summary scoped to the current user. */}
        {user?.id ? (
          <div style={{ padding: '4px 12px 0' }} data-testid="user-menu-devices">
            <UserDevicesList userId={user.id} title={t('shell.userMenu.devices')} />
          </div>
        ) : null}

        {/* Sign-out — every user can sign out, no capability gate. */}
        <div className="section-eyebrow">{t('shell.userMenu.signOut')}</div>
        <div style={{ padding: '4px 12px 16px' }}>
          <Button
            label={t('shell.userMenu.signOut')}
            iconName="right"
            kind="danger"
            onClick={handleSignOut}
            ariaLabel={t('shell.userMenu.signOut')}
          />
        </div>
      </div>
    </Drawer>
  );
}
