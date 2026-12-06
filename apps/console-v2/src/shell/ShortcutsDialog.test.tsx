// Shortcut help opens from the keyboard and the status bar in English and Arabic (#1734).
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    Outlet: () => <div data-testid="shell-outlet" />,
    useLocation: () => ({ pathname: '/', search: '' }),
    useRouter: () => ({ navigate: vi.fn() }),
  };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
import en from '@/lib/seed-raw/i18n/areas/en/shell';
import ar from '@/lib/seed-raw/i18n/areas/ar/shell';
import { AppShell } from './AppShell';

const IDENTITY: IdentityProviderMockValue = {
  capabilities: ['all'],
  user: { access_scope_type: 'tenant', access_scope_id: null, organization_id: 'org_test' },
  scope: { tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 } },
};

describe.each([
  ['en', en.shell, '?'],
  ['ar', ar.shell, '؟'],
] as const)('shortcut help in %s', (locale, copy, layoutKey) => {
  beforeEach(() => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const dialog = () => screen.queryByRole('dialog', { name: copy.userMenu.shortcuts });

  it('opens from Shift+? outside a text field and closes on Escape', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AppShell />, { locale, identity: IDENTITY });

    await user.keyboard('{Shift>}?{/Shift}');
    expect(dialog()).toBeInTheDocument();
    expect(dialog()).toHaveTextContent(copy.shortcuts.help);
    expect(dialog()).toHaveTextContent(copy.topbar.openPalette);
    expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');

    await user.keyboard('{Escape}');
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());

    // Each layout's question mark: the Arabic layout types ؟ on the same key.
    await user.keyboard(`{Shift>}${layoutKey}{/Shift}`);
    expect(dialog()).toBeInTheDocument();
  });

  it('ignores ? typed in a text field', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <AppShell />
        <input aria-label="field" />
      </>,
      { locale, identity: IDENTITY },
    );

    await user.click(screen.getByRole('textbox', { name: 'field' }));
    await user.keyboard('{Shift>}?{/Shift}');
    expect(dialog()).not.toBeInTheDocument();
  });

  it('opens from the status bar help button and returns focus to it', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AppShell />, { locale, identity: IDENTITY });

    const help = screen.getByTitle(copy.status.shortcutsTitle);
    await user.click(help);
    expect(dialog()).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    await waitFor(() => expect(help).toHaveFocus());
  });
});
