import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { completeConsoleAuthCallback, readConsoleAuthLink } from '../auth';
import { __resetSupabaseClientForTests, getSupabaseClient } from '../supabase';

// The real auth client on purpose: what these tests prove is its behaviour.
const base = 'https://api.example.test';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');

function tokens() {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return {
    access_token: [part({ alg: 'HS256' }), part({ sub: 'u1', exp }), part('sig')].join('.'),
    refresh_token: 'r'.repeat(12),
  };
}

function answer(paths: Record<string, () => Response>) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const match = Object.keys(paths).find((path) => url.startsWith(`${base}${path}`));
    return match ? paths[match]!() : json(404, {});
  });
}

describe('lib/supabase - a session ended by someone else', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv('VITE_SUPABASE_URL', base);
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');
    __resetSupabaseClientForTests();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
    __resetSupabaseClientForTests();
  });

  it.each([
    ['PT401', true],
    ['PGRST301', false],
  ])('a 401 with code %s signs this browser out: %s', async (code, signedOut) => {
    answer({
      '/auth/v1/user': () => json(200, { id: 'u1' }),
      '/auth/v1/logout': () => json(403, { code: 'session_not_found', message: 'gone' }),
      '/rest/v1/': () => json(401, { code, message: 'refused' }),
    });
    const client = getSupabaseClient()!;
    await client.auth.setSession(tokens());
    const events: string[] = [];
    client.auth.onAuthStateChange((event) => events.push(event));

    const { error } = await client.rpc('ui_me_v1');

    expect(error?.code).toBe(code);
    if (signedOut) await vi.waitFor(() => expect(events).toContain('SIGNED_OUT'));
    const { data } = await client.auth.getSession();
    expect(Boolean(data.session)).toBe(!signedOut);
  });

  it('keeps a newer session when an old request is refused late', async () => {
    const old = tokens();
    answer({
      '/auth/v1/user': () => json(200, { id: 'u1' }),
      '/rest/v1/': () => json(401, { code: 'PT401' }),
    });
    const client = getSupabaseClient()!;
    await client.auth.setSession({
      ...tokens(),
      access_token: old.access_token.replace(/[^.]+$/, part('new')),
    });

    await client.rpc('ui_me_v1').setHeader('Authorization', `Bearer ${old.access_token}`);

    await new Promise((resolve) => {
      // eslint-disable-next-line no-restricted-syntax -- Give a wrong late sign-out time to run before asserting that none happened.
      setTimeout(resolve, 50);
    });
    expect((await client.auth.getSession()).data.session).not.toBeNull();
  });

  it('opens the session a recovery email link carries', async () => {
    answer({ '/auth/v1/user': () => json(200, { id: 'u1', email: 'sara@example.test' }) });
    window.history.replaceState(
      null,
      '',
      `/auth/callback#${new URLSearchParams({ ...tokens(), type: 'recovery' })}`,
    );

    const link = await readConsoleAuthLink();
    expect(link?.email).toBe('sara@example.test');
    await expect(completeConsoleAuthCallback(link!)).resolves.toMatchObject({
      user: { email: 'sara@example.test' },
    });
  });
});
