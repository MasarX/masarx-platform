import { act } from 'react';
import { screen, waitFor } from '@testing-library/react';
import { useIsFetching, useQuery } from '@tanstack/react-query';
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
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { decision_log } from '@/lib/seed-raw/decisions.js';
import { AppShell } from './AppShell';

// Renders every in-flight read, so a test knows the shell has re-rendered for a fetch before checking main.
function FetchingProbe() {
  return <output data-testid="fetching" data-count={useIsFetching()} />;
}

// The shell exposes when a screen has finished loading, so assistive tech and the WCAG runtime checks (#301)
// wait for that state instead of a quiet period.
describe('AppShell loading signals', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('marks main busy exactly while a read is in flight', async () => {
    const { queryClient } = renderWithProviders(<AppShell />, { capabilities: ['all'] });
    const main = document.getElementById('main');
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'false'));

    let finish: (value: null) => void = () => undefined;
    act(() => {
      void queryClient.fetchQuery({
        queryKey: ['busy-probe'],
        queryFn: () =>
          new Promise<null>((resolve) => {
            finish = resolve;
          }),
      });
    });
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'true'));

    act(() => finish(null));
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'false'));
  });

  it('keeps main idle while shown data refetches in the background', async () => {
    let response = Promise.resolve('loaded');
    function ShownData() {
      const { data } = useQuery({ queryKey: ['shown'], queryFn: () => response });
      return <span>{data}</span>;
    }
    const { queryClient } = renderWithProviders(
      <>
        <AppShell />
        <ShownData />
        <FetchingProbe />
      </>,
      { capabilities: ['all'] },
    );
    const main = document.getElementById('main');
    expect(await screen.findByText('loaded')).toBeVisible();
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'false'));

    let finish: (value: string) => void = () => undefined;
    response = new Promise<string>((resolve) => {
      finish = resolve;
    });
    act(() => {
      void queryClient.refetchQueries({ queryKey: ['shown'] });
    });
    await waitFor(() => expect(screen.getByTestId('fetching')).toHaveAttribute('data-count', '1'));
    expect(screen.getByText('loaded')).toBeVisible();
    expect(main).toHaveAttribute('aria-busy', 'false');

    act(() => finish('reloaded'));
    expect(await screen.findByText('reloaded')).toBeVisible();
    await waitFor(() => expect(screen.getByTestId('fetching')).toHaveAttribute('data-count', '0'));
    expect(main).toHaveAttribute('aria-busy', 'false');
  });

  it('keeps main idle on a poll tick, and busy again for a new query with no data', async () => {
    let calls = 0;
    let finishTick: (value: string) => void = () => undefined;
    function Poller() {
      const { data } = useQuery({
        queryKey: ['polled'],
        queryFn: () => {
          calls += 1;
          return calls === 1
            ? Promise.resolve('tick-1')
            : new Promise<string>((resolve) => {
                finishTick = resolve;
              });
        },
        refetchInterval: 20,
      });
      return <span>{data}</span>;
    }
    const { queryClient } = renderWithProviders(
      <>
        <AppShell />
        <Poller />
        <FetchingProbe />
      </>,
      { capabilities: ['all'] },
    );
    const main = document.getElementById('main');

    // The next interval tick refetches the polled data that is already shown.
    await waitFor(() => {
      expect(calls).toBe(2);
      expect(screen.getByTestId('fetching')).toHaveAttribute('data-count', '1');
      expect(screen.getByText('tick-1')).toBeVisible();
    });
    expect(main).toHaveAttribute('aria-busy', 'false');

    let finishNew: (value: null) => void = () => undefined;
    act(() => {
      void queryClient.fetchQuery({
        queryKey: ['new-key'],
        queryFn: () =>
          new Promise<null>((resolve) => {
            finishNew = resolve;
          }),
      });
    });
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'true'));

    act(() => finishNew(null));
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'false'));
    act(() => finishTick('tick-2'));
  });

  it('ends the status bar evidence replay on the newest decision, with its machine-readable time', async () => {
    renderWithProviders(<AppShell />, { capabilities: ['all'] });
    const [newest] = decision_log as Array<{ timestamp: string }>;

    await waitFor(
      () =>
        expect(document.querySelector('.status-evidence time')).toHaveAttribute('datetime', newest.timestamp),
      { timeout: 5_000 },
    );
  });
});
