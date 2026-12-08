import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';

const authMocks = vi.hoisted(() => ({
  completeConsoleAuthCallback: vi.fn(async () => ({ access_token: 'tok' })),
}));

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    ...actual,
    completeConsoleAuthCallback: authMocks.completeConsoleAuthCallback,
  };
});

import { CONSOLE_AUTH_REDIRECT_STORAGE_KEY } from '@/lib/auth';
import { AuthCallbackModule } from './AuthCallbackModule';

describe('modules/auth/AuthCallbackModule', () => {
  let origLocation: Location;
  let replaceFn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    authMocks.completeConsoleAuthCallback.mockReset().mockResolvedValue({ access_token: 'tok' });
    localStorage.clear();
    origLocation = window.location;
    replaceFn = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: {
        ...origLocation,
        origin: origLocation.origin,
        href: `${origLocation.origin}/auth/callback`,
        replace: replaceFn,
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: origLocation,
    });
  });

  it('replaces location with the verified same-origin target after callback completion', async () => {
    localStorage.setItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY, '/operate/shipments?status=open#panel');
    const refreshSession = vi.fn(async () => {});

    renderWithProviders(<AuthCallbackModule />, {
      identity: {
        authStatus: 'unauthenticated',
        capabilities: [],
        refreshSession,
      },
    });

    await waitFor(() =>
      expect(replaceFn).toHaveBeenCalledWith(`${origLocation.origin}/operate/shipments?status=open#panel`),
    );
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
  });

  it.each([
    ['protocol-relative', '//evil.example/path'],
    ['backslash', '/\\evil.example'],
    ['encoded backslash', '/%5cevil.example'],
    ['control character', '/\r/evil.example'],
    ['cross-origin URL', 'https://evil.example/path'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['auth loop', '/auth/callback'],
  ])('falls back to same-origin root when stored target is unsafe (%s)', async (_label, unsafeTarget) => {
    localStorage.setItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY, unsafeTarget);
    const refreshSession = vi.fn(async () => {});

    renderWithProviders(<AuthCallbackModule />, {
      identity: {
        authStatus: 'unauthenticated',
        capabilities: [],
        refreshSession,
      },
    });

    await waitFor(() => expect(replaceFn).toHaveBeenCalledWith(`${origLocation.origin}/`));
    expect(localStorage.getItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
  });
});
