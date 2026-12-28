import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({
  client: null as null | {
    auth: {
      signInWithPassword: ReturnType<typeof vi.fn>;
      signInWithOtp: ReturnType<typeof vi.fn>;
      exchangeCodeForSession: ReturnType<typeof vi.fn>;
      setSession: ReturnType<typeof vi.fn>;
      getSession: ReturnType<typeof vi.fn>;
      getUser: ReturnType<typeof vi.fn>;
      signOut: ReturnType<typeof vi.fn>;
    };
  },
  rpc: vi.fn(),
}));

vi.mock('./supabase', () => ({
  getSupabaseClient: () => authMocks.client,
  rpc: authMocks.rpc,
}));

import {
  CONSOLE_AUTH_REDIRECT_STORAGE_KEY,
  completeConsoleAuthCallback,
  readConsoleAuthLink,
  consumeConsoleAuthRedirect,
  hydrateConsoleIdentity,
  navigateToConsoleAuthTarget,
  normalizeConsoleAuthRedirect,
  normalizeUiMePayload,
  rememberConsoleAuthRedirect,
  sendConsoleMagicLink,
  signInConsoleWithPassword,
  signOutConsole,
} from './auth';
import {
  peekExternalIntakeSourceToken,
  stashExternalIntakeSourceToken,
} from './external-intake-token-handoff';

function makeClient() {
  return {
    auth: {
      signInWithPassword: vi.fn(async () => ({ data: { session: { access_token: 'tok' } }, error: null })),
      signInWithOtp: vi.fn(async () => ({ data: {}, error: null })),
      exchangeCodeForSession: vi.fn(async () => ({ data: { session: { access_token: 'tok' } }, error: null })),
      setSession: vi.fn(async () => ({ data: { session: { access_token: 'hash-tok' } }, error: null })),
      getSession: vi.fn(async () => ({ data: { session: { access_token: 'tok' } }, error: null })),
      getUser: vi.fn(async () => ({
        data: { user: { id: 'synthetic-invitee', email: 'invitee@example.test' } },
        error: null,
      })),
      signOut: vi.fn(async () => ({ error: null })),
    },
  };
}

const uiMePayload = {
  user: {
    id: 'usr_live_1',
    email: 'ops@example.com',
    name: 'Ops User',
    user_type: 'ops_admin',
    status: 'active',
  },
  org: { id: 'org_live_1', name: 'Live Tenant' },
  access_scope: {
    scope_type: 'tenant',
    scope_id: null,
    scope_label: 'Live Tenant',
  },
  capabilities: ['shipments.read', 'routes.write'],
};

describe('lib/auth', () => {
  beforeEach(() => {
    authMocks.client = makeClient();
    authMocks.rpc.mockReset();
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    vi.unstubAllEnvs();
  });

  it('normalizes api.ui_me_v1 into the Console identity snapshot', () => {
    const snapshot = normalizeUiMePayload(uiMePayload);

    expect(snapshot.user).toMatchObject({
      id: 'usr_live_1',
      email: 'ops@example.com',
      name: 'Ops User',
      role: 'ops_admin',
      access_scope_type: 'tenant',
      access_scope_id: null,
      organization_id: 'org_live_1',
      status: 'active',
    });
    expect(snapshot.scope.tenant).toMatchObject({
      id: 'org_live_1',
      label: 'Live Tenant',
    });
    expect(snapshot.capabilities).toEqual(['shipments.read', 'routes.write']);
  });

  it('rejects an invalid access scope from ui_me', () => {
    expect(() =>
      normalizeUiMePayload({
        ...uiMePayload,
        access_scope: { scope_type: 'client', scope_id: null },
      }),
    ).toThrow(/access_scope_id must be set/);
  });

  it('signs in with Supabase password auth', async () => {
    await expect(
      signInConsoleWithPassword({ email: ' ops@example.com ', password: 'secret' }),
    ).resolves.toMatchObject({ access_token: 'tok' });

    expect(authMocks.client?.auth.signInWithPassword).toHaveBeenCalledWith({
      email: 'ops@example.com',
      password: 'secret',
    });
  });

  it('sends a Supabase email link with the configured callback URL', async () => {
    vi.stubEnv('VITE_AUTH_REDIRECT_URL', 'https://console.example.com/auth/callback');

    await sendConsoleMagicLink(' ops@example.com ');

    expect(authMocks.client?.auth.signInWithOtp).toHaveBeenCalledWith({
      email: 'ops@example.com',
      options: { shouldCreateUser: false, emailRedirectTo: 'https://console.example.com/auth/callback' },
    });
  });

  it('exchanges auth callback code for a session', async () => {
    window.history.replaceState({}, '', '/auth/callback?code=abc123');

    await expect(completeConsoleAuthCallback()).resolves.toMatchObject({
      access_token: 'tok',
    });
    expect(authMocks.client?.auth.exchangeCodeForSession).toHaveBeenCalledWith('abc123');
  });

  it.each(['otp_disabled', 'signup_disabled', 'user_not_found'])(
    'reports an unknown address the same way as a known one (%s)',
    async (code) => {
      authMocks.client?.auth.signInWithOtp.mockResolvedValueOnce({ data: {}, error: { code, status: 422 } });
      await expect(sendConsoleMagicLink('stranger@example.test')).resolves.toBeUndefined();
    },
  );

  it('still reports a sign-in email that could not be requested', async () => {
    authMocks.client?.auth.signInWithOtp.mockResolvedValueOnce({ data: {}, error: { status: 429 } });
    await expect(sendConsoleMagicLink('ops@example.test')).rejects.toMatchObject({ status: 429 });
  });

  const HASH_LINK = '/auth/callback#access_token=access123&refresh_token=refresh456&type=invite';

  it('starts no session from callback tokens until the person confirms the account', async () => {
    window.history.replaceState({}, '', HASH_LINK);
    authMocks.client?.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await expect(completeConsoleAuthCallback()).rejects.toThrow(/did not return a console session/i);
    const link = await readConsoleAuthLink();
    expect(link).toMatchObject({ email: 'invitee@example.test' });
    expect(authMocks.client?.auth.getUser).toHaveBeenCalledWith('access123');
    expect(authMocks.client?.auth.setSession).not.toHaveBeenCalled();

    await expect(completeConsoleAuthCallback(link!)).resolves.toMatchObject({ access_token: 'hash-tok' });
    expect(authMocks.client?.auth.setSession).toHaveBeenCalledWith({
      access_token: 'access123',
      refresh_token: 'refresh456',
    });
  });

  it('ignores callback tokens in the query string', async () => {
    window.history.replaceState({}, '', '/auth/callback?access_token=access123&refresh_token=refresh456');
    authMocks.client?.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    await expect(readConsoleAuthLink()).resolves.toBeNull();
    await expect(completeConsoleAuthCallback()).rejects.toThrow(/did not return a console session/i);
    expect(authMocks.client?.auth.setSession).not.toHaveBeenCalled();
  });

  it('refuses a link for another account while someone is signed in', async () => {
    window.history.replaceState({}, '', HASH_LINK);
    const signedIn = (id: string) => ({ data: { session: { access_token: 'tok', user: { id } } }, error: null });
    authMocks.client?.auth.getSession.mockResolvedValueOnce(signedIn('someone-else'));
    await expect(readConsoleAuthLink()).rejects.toThrow(/different account/i);

    // Someone signs in from another tab while the confirmation is on screen.
    authMocks.client?.auth.getSession.mockResolvedValueOnce(signedIn('synthetic-invitee'));
    const link = await readConsoleAuthLink();
    authMocks.client?.auth.getSession.mockResolvedValueOnce(signedIn('someone-else'));
    await expect(completeConsoleAuthCallback(link!)).rejects.toThrow(/different account/i);
    expect(authMocks.client?.auth.setSession).not.toHaveBeenCalled();
  });

  it('accepts the signed-in recipient before completing a hosted invite callback', async () => {
    const invitee = { id: 'synthetic-invitee', invited_at: '2026-01-01T00:00:00Z' };
    authMocks.client?.auth.setSession.mockResolvedValueOnce({
      data: { session: { access_token: 'hash-tok', user: invitee } },
      error: null,
    });
    authMocks.rpc.mockResolvedValueOnce({ accepted: true, status: 'active' });
    window.history.replaceState(
      {},
      '',
      '/auth/callback#access_token=access123&refresh_token=refresh456&type=invite',
    );

    authMocks.client?.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const link = await readConsoleAuthLink();
    await expect(completeConsoleAuthCallback(link!)).resolves.toMatchObject({
      access_token: 'hash-tok',
    });
    expect(authMocks.client?.auth.setSession).toHaveBeenCalledWith({
      access_token: 'access123',
      refresh_token: 'refresh456',
    });
    expect(authMocks.client?.auth.exchangeCodeForSession).not.toHaveBeenCalled();
    expect(authMocks.rpc).toHaveBeenCalledWith('tenant_user_invite_accept_v1', {
      p_user_id: invitee.id,
    });
  });

  it('accepts an invite session already initialized by Supabase', async () => {
    window.history.replaceState({}, '', '/auth/callback');
    const invitee = { id: 'synthetic-invitee', invited_at: '2026-01-01T00:00:00Z' };
    authMocks.client?.auth.getSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: invitee } },
      error: null,
    });
    authMocks.rpc.mockResolvedValueOnce({ accepted: false, status: 'active' });

    await expect(completeConsoleAuthCallback()).resolves.toMatchObject({ user: invitee });
    expect(authMocks.rpc).toHaveBeenCalledWith('tenant_user_invite_accept_v1', {
      p_user_id: invitee.id,
    });
  });

  it('keeps ordinary callbacks free of invite mutations even with a URL invite marker', async () => {
    window.history.replaceState({}, '', '/auth/callback?code=abc123&type=invite');
    authMocks.client?.auth.exchangeCodeForSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: { id: 'synthetic-user' } } },
      error: null,
    });

    await expect(completeConsoleAuthCallback()).resolves.toMatchObject({ access_token: 'tok' });
    expect(authMocks.rpc).not.toHaveBeenCalled();
  });

  it('reports an invite that the acceptance RPC leaves inactive', async () => {
    const invitee = { id: 'synthetic-invitee', invited_at: '2026-01-01T00:00:00Z' };
    authMocks.client?.auth.getSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: invitee } },
      error: null,
    });
    authMocks.rpc.mockResolvedValueOnce({ accepted: false, status: 'suspended' });

    await expect(completeConsoleAuthCallback()).rejects.toThrow(/console account is suspended/i);
  });

  it('reports server-enforced invitation expiry after a later sign-in', async () => {
    window.history.replaceState({}, '', '/auth/callback?code=abc123');
    const invitee = { id: 'synthetic-invitee', invited_at: '2026-01-01T00:00:00Z' };
    authMocks.client?.auth.exchangeCodeForSession.mockResolvedValueOnce({
      data: { session: { access_token: 'tok', user: invitee } },
      error: null,
    });
    authMocks.rpc.mockRejectedValueOnce({ code: 'PT410', message: 'tenant_user_invite:expired' });

    await expect(completeConsoleAuthCallback()).rejects.toThrow(/invitation has expired/i);
  });

  it('does not treat an empty callback session as a successful sign-in', async () => {
    window.history.replaceState({}, '', '/auth/callback');
    authMocks.client?.auth.getSession.mockResolvedValueOnce({ data: { session: null }, error: null });

    await expect(completeConsoleAuthCallback()).rejects.toThrow(
      /sign-in link did not return a console session/i,
    );
  });

  it('surfaces callback hash errors before redirecting away', async () => {
    window.history.replaceState(
      {},
      '',
      '/auth/callback#error_description=Invite%20link%20expired',
    );

    await expect(completeConsoleAuthCallback()).rejects.toThrow(/invite link expired/i);
    expect(authMocks.client?.auth.getSession).not.toHaveBeenCalled();
  });

  it('hydrates identity from api.ui_me_v1', async () => {
    authMocks.rpc.mockResolvedValue(uiMePayload);

    await expect(hydrateConsoleIdentity()).resolves.toMatchObject({
      user: { id: 'usr_live_1', organization_id: 'org_live_1' },
    });
    expect(authMocks.rpc).toHaveBeenCalledWith('ui_me_v1');
  });

  it('signs out and clears the stored redirect and stashed intake tokens', async () => {
    const owner = { user_id: 'usr_live_1', organization_id: 'org_live_1' };
    localStorage.setItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY, '/operate/shipments');
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-token',
      source_id: 'whs_1',
      ...owner,
    });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-token-2',
      source_id: 'whs_2',
      ...owner,
    });

    await signOutConsole();

    expect(authMocks.client?.auth.signOut).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
    expect(peekExternalIntakeSourceToken('api-gateway', owner)).toBeNull();
    expect(peekExternalIntakeSourceToken('webhook-tester', owner)).toBeNull();
  });

  it('stores and consumes only same-origin Console redirects', () => {
    rememberConsoleAuthRedirect('/operate/shipments?status=open');
    expect(consumeConsoleAuthRedirect()).toBe('/operate/shipments?status=open');

    rememberConsoleAuthRedirect('/operate/shipments?status=open#panel-1');
    expect(consumeConsoleAuthRedirect()).toBe('/operate/shipments?status=open#panel-1');

    rememberConsoleAuthRedirect('/operate/../dispatch?tab=1#top');
    expect(consumeConsoleAuthRedirect()).toBe('/dispatch?tab=1#top');

    rememberConsoleAuthRedirect('https://evil.example/path');
    expect(consumeConsoleAuthRedirect()).toBe('/');

    rememberConsoleAuthRedirect('/.//evil.example');
    expect(consumeConsoleAuthRedirect()).toBe('/');

    rememberConsoleAuthRedirect('/login');
    expect(consumeConsoleAuthRedirect()).toBe('/');
  });

  it.each([
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['non-string', 42],
    ['protocol-relative', '//evil.example'],
    ['triple-slash protocol-relative', '///evil.example'],
    ['dot-segment protocol-relative', '/.//evil.example'],
    ['leading backslash', '/\\evil.example'],
    ['percent-encoded lowercase backslash', '/%5cevil.example'],
    ['percent-encoded uppercase backslash', '/%5Cevil.example'],
    ['embedded backslash', '/operate\\shipments'],
    ['newline control character', '/\n'],
    ['carriage-return control character', '/\r'],
    ['newline prefix bypass', '/\n/evil.example'],
    ['tab control character', '/\t/evil.example'],
    ['null byte control character', '\u0000/operate'],
    ['DEL control character', '/operate\u007f'],
    ['cross-origin https URL', 'https://evil.example/path'],
    ['cross-origin http URL', 'http://evil.example/path'],
    ['URL with credentials', 'https://user:pass@evil.example/path'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:text/html,boom'],
    ['login route', '/login'],
    ['login route with query', '/login?redirect_to=/operate'],
    ['login subpath', '/login/mfa'],
    ['auth root route', '/auth'],
    ['auth callback route', '/auth/callback'],
    ['auth callback with query', '/auth/callback?code=abc'],
    ['dot-segment login loop', '/operate/../login'],
    ['dot-segment auth callback loop', '/operate/../auth/callback'],
  ])('rejects unsafe redirect input (%s) and falls back to root', (_label, candidate) => {
    expect(normalizeConsoleAuthRedirect(candidate)).toBe('/');
    if (typeof candidate === 'string') {
      localStorage.setItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY, candidate);
      expect(consumeConsoleAuthRedirect()).toBe('/');
      expect(localStorage.getItem(CONSOLE_AUTH_REDIRECT_STORAGE_KEY)).toBeNull();
    }
  });

  it('navigates only to verified same-origin targets via replace or assign', () => {
    const origLocation = window.location;
    const assignFn = vi.fn();
    const replaceFn = vi.fn();
    const origin = 'https://console.example.invalid';

    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: {
        ...origLocation,
        origin,
        href: `${origin}/auth/callback`,
        assign: assignFn,
        replace: replaceFn,
      },
    });

    try {
      navigateToConsoleAuthTarget('/operate/shipments?status=open#row-1', 'replace');
      expect(replaceFn).toHaveBeenLastCalledWith(`${origin}/operate/shipments?status=open#row-1`);

      navigateToConsoleAuthTarget('/dispatch?view=board', 'assign');
      expect(assignFn).toHaveBeenLastCalledWith(`${origin}/dispatch?view=board`);

      navigateToConsoleAuthTarget('//evil.example/phish', 'replace');
      expect(replaceFn).toHaveBeenLastCalledWith(`${origin}/`);

      navigateToConsoleAuthTarget('/\\evil.example', 'assign');
      expect(assignFn).toHaveBeenLastCalledWith(`${origin}/`);

      navigateToConsoleAuthTarget('/%5cevil.example', 'replace');
      expect(replaceFn).toHaveBeenLastCalledWith(`${origin}/`);

      navigateToConsoleAuthTarget('javascript:alert(1)', 'assign');
      expect(assignFn).toHaveBeenLastCalledWith(`${origin}/`);

      navigateToConsoleAuthTarget('/auth/callback', 'replace');
      expect(replaceFn).toHaveBeenLastCalledWith(`${origin}/`);

      Object.defineProperty(window, 'location', {
        configurable: true,
        writable: true,
        value: {
          ...origLocation,
          origin: 'null',
          href: 'about:blank',
          assign: assignFn,
          replace: replaceFn,
        },
      });

      navigateToConsoleAuthTarget('/operate/shipments', 'replace');
      expect(replaceFn).toHaveBeenLastCalledWith('/');
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        writable: true,
        value: origLocation,
      });
    }
  });
});
