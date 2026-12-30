import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/',
  search: '',
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>(
    '@tanstack/react-router',
  );
  return {
    ...actual,
    Outlet: () => <div data-testid="shell-outlet" />,
    useLocation: () => ({
      pathname: routerMocks.pathname,
      search: routerMocks.search,
    }),
    useRouter: () => ({ navigate: routerMocks.navigate }),
  };
});

import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import { ar as arBase } from '@/lib/seed-raw/i18n/ar';
import { en as enBase } from '@/lib/seed-raw/i18n/en';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import enShell from '@/lib/seed-raw/i18n/areas/en/shell';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
import { AppShell } from './AppShell';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function renderShell(locale: 'en' | 'ar' = 'en') {
  return renderWithProviders(<AppShell />, {
    locale,
    capabilities: ['shipments.read'],
    identity: {
      capabilities: ['shipments.read'],
      user: {
        access_scope_type: 'tenant',
        access_scope_id: null,
        organization_id: 'org_test',
      },
      scope: {
        tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 },
      },
    },
  });
}

const media = vi.hoisted(() => ({ phone: true }));

function shell(): HTMLElement {
  return document.querySelector('.app-shell') as HTMLElement;
}

describe('AppShell at phone width', () => {
  beforeEach(() => {
    routerMocks.pathname = '/';
    routerMocks.search = '';
    media.phone = true;
    // A pinned rail from a desktop session must not open over the page on a phone.
    window.localStorage.setItem('console-v2.nav-pinned', '1');
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: media.phone && query === '(max-width: 720px)',
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('starts closed, opens the drawer from the navigation control and closes it on navigation', async () => {
    const user = userEvent.setup();
    const view = renderShell();

    const toggle = screen.getByRole('button', { name: 'Navigation' });
    expect(toggle).toHaveAttribute('aria-controls', 'primary-nav');
    expect(document.getElementById('primary-nav')).toHaveAttribute('role', 'navigation');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(shell()).toHaveAttribute('data-nav-pinned', 'false');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(shell()).toHaveAttribute('data-nav-pinned', 'true');

    routerMocks.pathname = '/operate/shipments';
    view.rerender(<AppShell />);
    expect(shell()).toHaveAttribute('data-nav-pinned', 'false');
  });

  it('keeps the desktop pin preference after a phone-width visit', async () => {
    const user = userEvent.setup();
    const phoneView = renderShell();
    await user.click(screen.getByRole('button', { name: 'Navigation' }));
    await user.click(screen.getByRole('button', { name: 'Navigation' }));
    phoneView.unmount();
    expect(window.localStorage.getItem('console-v2.nav-pinned')).toBe('1');

    media.phone = false;
    renderShell();
    expect(shell()).toHaveAttribute('data-nav-pinned', 'true');
    expect(window.localStorage.getItem('console-v2.nav-pinned')).toBe('1');
  });

  it('collapses the shell to one column and shows the sidenav only as a drawer', () => {
    const css = readFileSync(resolve(TEST_DIR, '../styles/shell.css'), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 720px)'));
    expect(phone).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    expect(phone).toMatch(/\.app-shell \.sidenav \{ display: none; \}/);
    expect(phone).toMatch(/\.app-shell\[data-nav-pinned="true"\] \.sidenav \{[^}]*position: fixed;[^}]*inset-inline-start: 0;/);
    expect(phone).toMatch(/\.topbar \.topbar__nav-toggle \{ display: inline-flex; \}/);
  });

  it('syncs --topbar-h to the wrapped phone topbar height and resets on desktop and unmount', () => {
    let topbarHeight = 88;
    const callbacks: Array<() => void> = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect = disconnect;
      },
    );
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = this.classList.contains('topbar') ? topbarHeight : 0;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 320,
        bottom: height,
        width: 320,
        height,
        toJSON: () => ({}),
      } as DOMRect;
    });

    const phoneView = renderShell();
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe('88px');

    topbarHeight = 112;
    callbacks.forEach((cb) => cb());
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe('112px');

    phoneView.unmount();
    expect(disconnect).toHaveBeenCalled();
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe('');

    media.phone = false;
    const desktopView = renderShell();
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe('');
    desktopView.unmount();
    rectSpy.mockRestore();
  });

  it.each([
    ['en', enBase.app, enShell.shell],
    ['ar', arBase.app, arShell.shell],
  ] as const)(
    'keeps topbar command-palette trigger accessible and opens Palette in %s (#2068)',
    async (locale, appCopy, shellCopy) => {
      const user = userEvent.setup();
      renderShell(locale);

      const trigger = screen.getByTestId('cmd-trigger');
      const expectedName = `${appCopy.search} ⌘K, ${appCopy.openPalette}`;
      expect(trigger).toHaveAttribute('id', 'cmd-trigger');
      expect(trigger).toHaveAttribute('aria-label', expectedName);
      expect(trigger).toHaveAttribute('title', shellCopy.topbar.openPalette);
      expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
      expect(screen.getByRole('button', { name: expectedName })).toBe(trigger);
      expect(trigger.querySelector('.cmd-trigger__icon')).not.toBeNull();
      expect(trigger.querySelector('.cmd-trigger__placeholder')).not.toBeNull();
      expect(trigger.querySelector('.kbd')).not.toBeNull();
      if (locale === 'ar') {
        expect(findUntranslated(trigger)).toEqual([]);
      }

      await user.click(trigger);
      const dialog = await screen.findByRole('dialog', { name: shellCopy.palette.label });
      expect(dialog).toBeInTheDocument();
    },
  );

  it.each([
    ['en', enShell.shell.status],
    ['ar', arShell.shell.status],
  ] as const)(
    'collapses statusbar into a summary strip with an accessible expand/collapse toggle in %s (#2068)',
    async (locale, statusCopy) => {
      const user = userEvent.setup();
      renderShell(locale);

      const footer = document.querySelector('footer.statusbar') as HTMLElement;
      expect(footer).not.toBeNull();
      expect(footer).toHaveAttribute('data-expanded', 'false');

      const summary = screen.getByTestId('statusbar-summary');
      const details = screen.getByTestId('statusbar-details');
      const toggle = screen.getByTestId('statusbar-toggle');

      expect(details).toHaveAttribute('id', 'statusbar-details');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-controls', 'statusbar-details');
      expect(screen.getByRole('button', { name: statusCopy.showDetails })).toBe(toggle);
      expect(within(summary).getByTestId('statusbar-exceptions')).toBeInTheDocument();
      expect(within(details).getByTestId('statusbar-shortcuts')).toHaveClass('status-seg--shortcuts');
      expect(within(details).getByTitle(statusCopy.telemetryTitle)).toBeInTheDocument();
      expect(within(details).getByTitle(statusCopy.evidenceTitle)).toBeInTheDocument();

      if (locale === 'ar') {
        expect(findUntranslated(footer, ['Test Logistics', 'Test'])).toEqual([]);
      }

      await user.click(toggle);
      expect(footer).toHaveAttribute('data-expanded', 'true');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('button', { name: statusCopy.hideDetails })).toBe(toggle);
      if (locale === 'ar') {
        expect(findUntranslated(footer, ['Test Logistics', 'Test'])).toEqual([]);
      }

      toggle.focus();
      await user.keyboard('{Enter}');
      expect(footer).toHaveAttribute('data-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await user.keyboard(' ');
      expect(footer).toHaveAttribute('data-expanded', 'true');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
    },
  );

  it('defines phone chrome collapse rules and uses only defined CSS custom properties (#2068)', () => {
    const shellCss = readFileSync(resolve(TEST_DIR, '../styles/shell.css'), 'utf8');
    const tokensCss = readFileSync(resolve(TEST_DIR, '../styles/tokens.css'), 'utf8');
    const sharedTokensCss = readFileSync(resolve(TEST_DIR, '../../../../packages/ui/src/tokens.css'), 'utf8');
    const phone = shellCss.slice(shellCss.indexOf('@media (max-width: 720px)'));

    // Desktop preserves inline flex layout and hides the phone disclosure toggle.
    expect(shellCss).toMatch(
      /\.statusbar__summary,\s*\.statusbar__details\s*\{\s*display:\s*contents;\s*\}/,
    );
    expect(shellCss).toMatch(/\.statusbar__toggle\s*\{\s*display:\s*none;\s*\}/);

    // Phone collapses topbar command trigger to a 44x44px icon button.
    expect(phone).toMatch(/\.cmd-trigger\s*\{[^}]*min-width:\s*0;[^}]*width:\s*44px;[^}]*height:\s*44px;/);
    expect(phone).toMatch(/\.cmd-trigger__placeholder,\s*\.cmd-trigger \.kbd\s*\{\s*display:\s*none;\s*\}/);

    // Phone collapses statusbar details until expanded and hides desktop keyboard hints.
    expect(phone).toMatch(/\.statusbar__details\s*\{[^}]*display:\s*none;/);
    expect(phone).toMatch(
      /\.statusbar\[data-expanded="true"\] \.statusbar__details\s*\{\s*display:\s*flex;\s*\}/,
    );
    expect(phone).toMatch(
      /\.statusbar__toggle\s*\{[^}]*display:\s*inline-flex;[^}]*min-height:\s*var\(--s-8\);[^}]*min-width:\s*44px;/,
    );
    expect(phone).toMatch(/\.status-seg--shortcuts\s*\{\s*display:\s*none;\s*\}/);

    // Every var(--...) referenced in shell.css is defined in the local aliases,
    // the canonical shared tokens, or shell.css itself.
    const defined = new Set<string>();
    for (const source of [tokensCss, sharedTokensCss, shellCss]) {
      for (const match of source.matchAll(/(?:^|[;{\n])\s*(--[a-zA-Z0-9_-]+)\s*:/g)) {
        defined.add(match[1]);
      }
    }
    const strippedShellCss = shellCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const undefinedVars = [...strippedShellCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)]
      .map((match) => match[1])
      .filter((token) => !defined.has(token));
    expect(undefinedVars).toEqual([]);
  });
});
