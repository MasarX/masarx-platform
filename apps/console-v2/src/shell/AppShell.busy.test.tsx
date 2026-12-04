import { act } from 'react';
import { waitFor } from '@testing-library/react';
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
        queryFn: () => new Promise<null>((resolve) => { finish = resolve; }),
      });
    });
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'true'));

    act(() => finish(null));
    await waitFor(() => expect(main).toHaveAttribute('aria-busy', 'false'));
  });

  it('ends the status bar evidence replay on the newest decision, with its machine-readable time', async () => {
    renderWithProviders(<AppShell />, { capabilities: ['all'] });
    const [newest] = decision_log as Array<{ timestamp: string }>;

    await waitFor(() =>
      expect(document.querySelector('.status-evidence time')).toHaveAttribute('datetime', newest.timestamp),
      { timeout: 5_000 },
    );
  });
});
