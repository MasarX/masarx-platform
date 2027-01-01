// supabase.test.ts — coverage for the swap-seam factory.
//
// Confirms the contract the data-source.ts swap-seam relies on:
//   - returns null when env vars are absent (so adapters branch to in-memory),
//   - returns a non-null client when env vars are set (so adapters route via
//     supabase.rpc()),
//   - memoizes across consecutive calls (so a single SupabaseClient instance
//     is shared across the app — including auth/realtime channels),
//   - the test-only reset helper clears memoization.
//
// We mock @supabase/supabase-js so the factory can be exercised without a
// real network round-trip; vi.stubEnv drives the import.meta.env signal.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@supabase/supabase-js', () => {
  return {
    createClient: vi.fn((url: string, key: string) => ({
      __mock: true,
      url,
      key,
      rpc: vi.fn(),
      from: vi.fn(),
      auth: {
        getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
        signOut: vi.fn(async () => ({ error: null })),
      },
    })),
  };
});

import { createClient } from '@supabase/supabase-js';
import { bindConsoleAccess, clearConsoleAccess } from '../entitlement-policy';
import {
  __resetSupabaseClientForTests,
  getSupabaseClient,
} from '../supabase';

describe('lib/supabase — getSupabaseClient swap-seam', () => {
  beforeEach(() => {
    __resetSupabaseClientForTests();
    vi.mocked(createClient).mockClear();
  });

  afterEach(() => {
    clearConsoleAccess();
    vi.unstubAllEnvs();
    __resetSupabaseClientForTests();
  });

  it('returns null when VITE_SUPABASE_URL is missing', () => {
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'some-anon-key');

    expect(getSupabaseClient()).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('returns null when VITE_SUPABASE_ANON_KEY is missing', () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');

    expect(getSupabaseClient()).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('returns null when both env vars are missing', () => {
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');

    expect(getSupabaseClient()).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('returns a non-null client when both env vars are set', () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');

    const client = getSupabaseClient();

    expect(client).not.toBeNull();
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledWith(
      'https://api.example.test',
      'anon-key-xyz',
      expect.objectContaining({
        auth: expect.objectContaining({
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: 'pkce',
          storageKey: 'masarx-console-v2-auth',
        }),
        db: { schema: 'api' },
        global: expect.objectContaining({
          headers: expect.objectContaining({ 'x-client-info': 'console-v2' }),
        }),
      }),
    );
  });

  it('memoizes the client across consecutive calls', () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');

    const first = getSupabaseClient();
    const second = getSupabaseClient();
    const third = getSupabaseClient();

    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(second).toBe(third);
    // createClient must only run on the first call — subsequent calls hit cache.
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('memoizes the null result so absent env does not re-read every call', () => {
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');

    const first = getSupabaseClient();
    const second = getSupabaseClient();

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('__resetSupabaseClientForTests clears memoization so the factory re-reads env', () => {
    // First call: env unset -> null cached.
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');
    expect(getSupabaseClient()).toBeNull();

    // Set env, but without reset the memoized null still wins.
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');
    expect(getSupabaseClient()).toBeNull();
    expect(createClient).not.toHaveBeenCalled();

    // Reset clears the cache; next call re-reads env and constructs the client.
    __resetSupabaseClientForTests();
    const client = getSupabaseClient();
    expect(client).not.toBeNull();
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  // W41 F6 path-a (pivot): under vitest, when both env vars are set, the factory
  // constructs a real client just like production. MSW handlers are the SSOT for
  // intercepting the canonical RPC contract — not a vitest-only short-circuit.
  it('constructs the live client under vitest when env vars are set (W41 path-a)', () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');

    const client = getSupabaseClient();

    expect(client).not.toBeNull();
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  // #803: with no session supabase-js would send the anon key as the bearer.
  it('stops an Edge function call with no session before it is sent and signs out locally', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test/');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');
    const network = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', network);
    try {
      const client = getSupabaseClient() as unknown as { auth: { signOut: ReturnType<typeof vi.fn> } };
      const options = (vi.mocked(createClient).mock.calls[0] as unknown[])[2] as {
        global: { fetch: typeof fetch };
      };
      const fnUrl = 'https://api.example.test/functions/v1/label-renderer';

      await expect(
        options.global.fetch(fnUrl, { method: 'POST', headers: new Headers({ Authorization: 'Bearer anon-key-xyz' }) }),
      ).rejects.toThrow(/sign in again/);
      await expect(options.global.fetch(fnUrl, { method: 'POST' })).rejects.toThrow(/sign in again/);
      expect(network).not.toHaveBeenCalled();
      expect(client.auth.signOut).toHaveBeenCalledWith({ scope: 'local' });

      const signedIn = { method: 'POST', headers: { Authorization: 'Bearer signed-in-user-token' } };
      expect((await options.global.fetch(fnUrl, signedIn)).status).toBe(403);
      expect(network).not.toHaveBeenCalled();
      bindConsoleAccess({
        organizationId: 'org', platformHome: false, operations: true, billingRead: false, billingWrite: false,
      });
      await options.global.fetch(fnUrl, signedIn);
      expect(network).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // #803 review: a retryable refresh failure returns no session with an error; auth-js keeps
  // the stored session for a later refresh, so the wrapper must not sign out.
  it('stops an Edge function call after a failed session lookup but keeps the session', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test/');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');
    const network = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', network);
    try {
      const client = getSupabaseClient() as unknown as {
        auth: { getSession: ReturnType<typeof vi.fn>; signOut: ReturnType<typeof vi.fn> };
      };
      client.auth.getSession.mockResolvedValue({
        data: { session: null },
        error: Object.assign(new Error('Failed to fetch'), { status: 0 }),
      });
      const options = (vi.mocked(createClient).mock.calls[0] as unknown[])[2] as {
        global: { fetch: typeof fetch };
      };
      const fnUrl = 'https://api.example.test/functions/v1/label-renderer';

      await expect(
        options.global.fetch(fnUrl, { method: 'POST', headers: new Headers({ Authorization: 'Bearer anon-key-xyz' }) }),
      ).rejects.toThrow(/sign in again/);
      expect(network).not.toHaveBeenCalled();
      expect(client.auth.signOut).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // #803 review: signed-out REST and auth requests legitimately carry the anon key.
  it('sends REST and auth requests with the anon key as bearer to the network', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test/');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-xyz');
    const network = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', network);
    try {
      const client = getSupabaseClient() as unknown as { auth: { signOut: ReturnType<typeof vi.fn> } };
      const options = (vi.mocked(createClient).mock.calls[0] as unknown[])[2] as {
        global: { fetch: typeof fetch };
      };
      const anon = { Authorization: 'Bearer anon-key-xyz' };

      await options.global.fetch('https://api.example.test/rest/v1/x', { headers: anon });
      await options.global.fetch('https://api.example.test/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: anon,
      });
      expect(network).toHaveBeenCalledTimes(2);
      expect(client.auth.signOut).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
