import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(TEST_DIR, '..');

function mockAppShell(onDevtoolsModuleLoaded: () => void) {
  vi.doMock('@tanstack/react-router', () => ({
    createRouter: vi.fn(() => ({})),
    RouterProvider: () => <div data-testid="router-stub" />,
  }));
  vi.doMock('../routeTree.gen', () => ({ routeTree: {} }));
  vi.doMock('../lib/i18n', () => ({
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    TenantTimeZoneSync: () => null,
  }));
  vi.doMock('@/lib/identity', () => ({
    IdentityProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  }));
  vi.doMock('../lib/theme', () => ({
    ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  }));
  vi.doMock('../shell/ToastRoot', () => ({ ToastRoot: () => null }));
  vi.doMock('../shell/RouteError', () => ({ RouteError: () => null }));
  vi.doMock('../shell/RouteNotFound', () => ({ RouteNotFound: () => null }));
  vi.doMock('../components/ErrorBoundary', () => ({
    ErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
  }));
  vi.doMock('@tanstack/react-query-devtools', () => {
    onDevtoolsModuleLoaded();
    return {
      ReactQueryDevtools: ({ initialIsOpen }: { initialIsOpen?: boolean }) => (
        <div data-testid="rq-devtools" data-initial-open={String(initialIsOpen)} />
      ),
    };
  });
}

describe('App query devtools toggle (#659)', () => {
  afterEach(() => {
    delete window.toggleQueryDevtools;
    vi.doUnmock('@tanstack/react-router');
    vi.doUnmock('../routeTree.gen');
    vi.doUnmock('../lib/i18n');
    vi.doUnmock('@/lib/identity');
    vi.doUnmock('../lib/theme');
    vi.doUnmock('../shell/ToastRoot');
    vi.doUnmock('../shell/RouteError');
    vi.doUnmock('../shell/RouteNotFound');
    vi.doUnmock('../components/ErrorBoundary');
    vi.doUnmock('@tanstack/react-query-devtools');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('removes @ts-expect-error and static devtools import, and types Window.toggleQueryDevtools', () => {
    const appSource = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
    const envTypesSource = readFileSync(join(SRC_DIR, 'vite-env.d.ts'), 'utf8');

    expect(appSource).not.toContain('@ts-expect-error');
    expect(appSource).not.toMatch(/^\s*import\s+.*@tanstack\/react-query-devtools/m);
    expect(envTypesSource).toMatch(/interface Window\s*\{[\s\S]*toggleQueryDevtools\?:\s*\(\)\s*=>\s*void;/);

    const typedToggle: (() => void) | undefined = window.toggleQueryDevtools;
    expect(typedToggle).toBeUndefined();
  });

  it('registers window.toggleQueryDevtools lazily in DEV mode and cleans it up on unmount', async () => {
    vi.stubEnv('DEV', true);
    vi.resetModules();
    const devtoolsLoaded = vi.fn();
    mockAppShell(devtoolsLoaded);

    const { App } = await import('../App');
    const { unmount } = render(<App />);

    expect(typeof window.toggleQueryDevtools).toBe('function');
    expect(devtoolsLoaded).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rq-devtools')).toBeNull();

    act(() => {
      window.toggleQueryDevtools?.();
    });

    const devtools = await screen.findByTestId('rq-devtools');
    expect(devtoolsLoaded).toHaveBeenCalledTimes(1);
    expect(devtools).toHaveAttribute('data-initial-open', 'false');

    act(() => {
      window.toggleQueryDevtools?.();
    });
    expect(screen.queryByTestId('rq-devtools')).toBeNull();

    unmount();
    expect(window.toggleQueryDevtools).toBeUndefined();
  });

  it('does not clobber a replaced window.toggleQueryDevtools handler on unmount', async () => {
    vi.stubEnv('DEV', true);
    vi.resetModules();
    mockAppShell(vi.fn());

    const { App } = await import('../App');
    const { unmount } = render(<App />);
    const replacement = vi.fn();
    window.toggleQueryDevtools = replacement;

    unmount();
    expect(window.toggleQueryDevtools).toBe(replacement);
  });

  it('does not register window.toggleQueryDevtools or load devtools when DEV is false', async () => {
    vi.stubEnv('DEV', false);
    vi.resetModules();
    const devtoolsLoaded = vi.fn();
    mockAppShell(devtoolsLoaded);

    const { App } = await import('../App');
    render(<App />);

    expect(window.toggleQueryDevtools).toBeUndefined();
    expect(devtoolsLoaded).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rq-devtools')).toBeNull();
  });
});
