import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';

const authMocks = vi.hoisted(() => ({
  completeConsoleAuthCallback: vi.fn(async () => ({ access_token: 'tok' })),
  readConsoleAuthLink: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    ...actual,
    completeConsoleAuthCallback: authMocks.completeConsoleAuthCallback,
    readConsoleAuthLink: authMocks.readConsoleAuthLink,
  };
});

import { CONSOLE_AUTH_REDIRECT_STORAGE_KEY } from '@/lib/auth';
import { AuthCallbackModule } from './AuthCallbackModule';

describe('modules/auth/AuthCallbackModule', () => {
  let origLocation: Location;
  let replaceFn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    authMocks.completeConsoleAuthCallback.mockReset().mockResolvedValue({ access_token: 'tok' });
    authMocks.readConsoleAuthLink.mockReset().mockResolvedValue(null);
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

  const link = { email: 'invitee@example.test', userId: 'synthetic', accessToken: 'a', refreshToken: 'r' };

  it.each([
    ['en', 'Confirm your account', 'Sign in'],
    ['ar', 'تأكيد حسابك', 'تسجيل الدخول'],
  ] as const)(
    'shows the account of an emailed link and waits for the person (%s)',
    async (locale, title, action) => {
      authMocks.readConsoleAuthLink.mockResolvedValue(link);
      const refreshSession = vi.fn(async () => {});
      renderWithProviders(<AuthCallbackModule />, {
        locale,
        identity: { authStatus: 'unauthenticated', capabilities: [], refreshSession },
      });

      expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
      expect(screen.getByText('invitee@example.test')).toBeInTheDocument();
      expect(authMocks.completeConsoleAuthCallback).not.toHaveBeenCalled();
      expect(refreshSession).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: action }));
      await waitFor(() => expect(replaceFn).toHaveBeenCalledWith(`${origLocation.origin}/`));
      expect(authMocks.completeConsoleAuthCallback).toHaveBeenCalledWith(link);
    },
  );

  it('cancelling an emailed link starts no session', async () => {
    authMocks.readConsoleAuthLink.mockResolvedValue(link);
    renderWithProviders(<AuthCallbackModule />, {
      identity: { authStatus: 'unauthenticated', capabilities: [], refreshSession: vi.fn(async () => {}) },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(replaceFn).toHaveBeenCalledWith('/login');
    expect(authMocks.completeConsoleAuthCallback).not.toHaveBeenCalled();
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

  it('ends a recovery link on the set-password screen and drops its tokens from the address', async () => {
    window.location.href = `${origLocation.origin}/auth/callback#access_token=a&refresh_token=b&type=recovery`;
    const replaceState = vi.spyOn(window.history, 'replaceState');
    const refreshSession = vi.fn(async () => {});

    renderWithProviders(<AuthCallbackModule />, {
      identity: { authStatus: 'unauthenticated', capabilities: [], refreshSession },
    });

    expect(await screen.findByTestId('set-password')).toBeInTheDocument();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/auth/callback');
    expect(replaceFn).not.toHaveBeenCalled();
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('explains an expired link in the reader language', async () => {
    window.location.href = `${origLocation.origin}/auth/callback#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid`;
    authMocks.completeConsoleAuthCallback.mockRejectedValue(new Error('Email link is invalid'));

    renderWithProviders(<AuthCallbackModule />, {
      identity: { authStatus: 'unauthenticated', capabilities: [] },
      locale: 'ar',
    });

    expect(await screen.findByText(/انتهت صلاحية هذا الرابط/)).toBeInTheDocument();
    expect(screen.queryByText(/Email link is invalid/)).toBeNull();
  });
});
