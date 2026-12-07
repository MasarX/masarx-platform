import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(TEST_DIR, '..');

function mockDevtoolsModule(onLoaded: () => void) {
  vi.doMock('@tanstack/react-query-devtools', () => {
    onLoaded();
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
    vi.doUnmock('@tanstack/react-query-devtools');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('removes @ts-expect-error and static devtools import, and types Window.toggleQueryDevtools', () => {
    const appSource = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
    const devtoolsSource = readFileSync(join(SRC_DIR, 'components', 'QueryDevtools.tsx'), 'utf8');
    const envTypesSource = readFileSync(join(SRC_DIR, 'vite-env.d.ts'), 'utf8');

    expect(appSource).not.toContain('@ts-expect-error');
    expect(appSource).not.toMatch(/^\s*import\s+.*@tanstack\/react-query-devtools/m);
    expect(appSource).toContain('import.meta.env.DEV ? <QueryDevtools /> : null');
    expect(devtoolsSource).not.toContain('@ts-expect-error');
    expect(devtoolsSource).not.toMatch(/^\s*import\s+.*@tanstack\/react-query-devtools/m);
    expect(envTypesSource).toMatch(/interface Window\s*\{[\s\S]*toggleQueryDevtools\?:\s*\(\)\s*=>\s*void;/);

    const typedToggle: (() => void) | undefined = window.toggleQueryDevtools;
    expect(typedToggle).toBeUndefined();
  });

  it('registers window.toggleQueryDevtools lazily in DEV mode and cleans it up on unmount', async () => {
    vi.stubEnv('DEV', true);
    vi.resetModules();
    const devtoolsLoaded = vi.fn();
    mockDevtoolsModule(devtoolsLoaded);

    const { QueryDevtools } = await import('../components/QueryDevtools');
    const { unmount } = render(<QueryDevtools />);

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
    mockDevtoolsModule(vi.fn());

    const { QueryDevtools } = await import('../components/QueryDevtools');
    const { unmount } = render(<QueryDevtools />);
    const replacement = vi.fn();
    window.toggleQueryDevtools = replacement;

    unmount();
    expect(window.toggleQueryDevtools).toBe(replacement);
  });

  it('does not register window.toggleQueryDevtools or load devtools when DEV is false', async () => {
    vi.stubEnv('DEV', false);
    vi.resetModules();
    const devtoolsLoaded = vi.fn();
    mockDevtoolsModule(devtoolsLoaded);

    const { QueryDevtools } = await import('../components/QueryDevtools');
    render(<QueryDevtools />);

    expect(window.toggleQueryDevtools).toBeUndefined();
    expect(devtoolsLoaded).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rq-devtools')).toBeNull();
  });
});
