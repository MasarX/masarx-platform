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
import { lazy, Suspense, useState } from 'react';
import { DeferredView } from '@/components/DeferredView';
import { Drawer } from '@/components/Drawer';
import { useI18n } from '@/lib/i18n';

const MyAccountDrawer = lazy(() => import('./MyAccountDrawer').then((module) => ({ default: module.MyAccountDrawer })));

export const preloadUserMenu = () => import('./UserMenuContent');

export interface UserMenuDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Optional shortcut-modal opener forwarded from AppShell. */
  onOpenShortcuts?: () => void;
}

export function UserMenuDrawer({ open, onClose, onOpenShortcuts }: UserMenuDrawerProps) {
  const { t } = useI18n();
  const [accountOpen, setAccountOpen] = useState(false);
  return (
    <>
    <Drawer
      open={open}
      title={t('shell.userMenu.title')}
      size="sm"
      onClose={onClose}
      className="user-menu-drawer"
    >
      <DeferredView load={preloadUserMenu}>
        {({ UserMenuContent }) => (
            <UserMenuContent
              onClose={onClose}
              onOpenShortcuts={onOpenShortcuts}
              onOpenAccount={() => setAccountOpen(true)}
            />
          )}
      </DeferredView>
    </Drawer>
    {accountOpen ? (
      <Suspense fallback={null}>
        <MyAccountDrawer open onClose={() => setAccountOpen(false)} />
      </Suspense>
    ) : null}
    </>
  );
}
