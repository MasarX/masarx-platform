import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({
  callback: null as null | ((event: string, session: unknown) => void),
  getSession: vi.fn(),
  unsubscribe: vi.fn(),
  hydrateConsoleIdentity: vi.fn(),
  client: null as null | {
    auth: {
      getSession: ReturnType<typeof vi.fn>;
      onAuthStateChange: ReturnType<typeof vi.fn>;
    };
    rpc: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('./auth', () => ({
  getConsoleAuthClient: () => authMocks.client,
  hydrateConsoleIdentity: authMocks.hydrateConsoleIdentity,
}));

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { liveMetadataCache } from './data-source';
import { IdentityProvider, useIdentity } from './identity';

const snapshot = {
  user: {
    id: 'usr_live_1',
    name: 'Live Operator',
    email: 'live@example.com',
    role: 'ops_admin',
    capabilities: ['shipments.read'],
    access_scope_type: 'tenant',
    access_scope_id: null,
    organization_id: 'org_live_1',
  },
  scope: { tenant: { id: 'org_live_1', label: 'Live Tenant', rank: 2 } },
  capabilities: ['shipments.read'],
};

const queryClient = new QueryClient();

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <IdentityProvider>{children}</IdentityProvider>
    </QueryClientProvider>
  );
}

function installClient(session: unknown) {
  if (session && typeof session === 'object' && !('user' in session)) session = { ...session, user: { id: snapshot.user.id } };
  authMocks.getSession.mockResolvedValue({ data: { session }, error: null });
  authMocks.client = {
    auth: {
      getSession: authMocks.getSession,
      onAuthStateChange: vi.fn((cb) => {
        authMocks.callback = cb;
        return { data: { subscription: { unsubscribe: authMocks.unsubscribe } } };
      }),
    },
    rpc: vi.fn().mockResolvedValue({ data: {
      organization_id: 'org_live_2', node_id: 'org_node_2', scope_key: 'organization:org_live_2',
      label_en: 'Second Live Tenant', label_ar: 'المؤسسة الثانية',
    }, error: null }),
  };
}

describe('lib/identity - Supabase live auth hydration', () => {
  beforeEach(() => {
    authMocks.callback = null;
    authMocks.getSession.mockReset();
    authMocks.unsubscribe.mockReset();
    authMocks.hydrateConsoleIdentity.mockReset();
    authMocks.client = null;
    window.localStorage.clear();
  });

  it('fails closed to unauthenticated when Supabase has no session', async () => {
    installClient(null);

    const { result, unmount } = renderHook(() => useIdentity(), { wrapper });

    expect(result.current.authStatus).toBe('loading');
    await waitFor(() => expect(result.current.authStatus).toBe('unauthenticated'));
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.hasCapability('shipments.read')).toBe(false);

    unmount();
    expect(authMocks.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hydrates user, scope, and capabilities from ui_me_v1 when a session exists', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue(snapshot);

    const { result } = renderHook(() => useIdentity(), { wrapper });

    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    expect(result.current.user).toMatchObject({
      id: 'usr_live_1',
      organization_id: 'org_live_1',
      access_scope_type: 'tenant',
    });
    expect(result.current.currentTenantId()).toBe('org_live_1');
    expect(result.current.hasCapability('shipments.read')).toBe(true);
  });

  it('deduplicates overlapping live session refreshes from mount and auth events', async () => {
    let resolveSession: (value: { data: { session: unknown }; error: null }) => void = () => {};
    authMocks.getSession.mockImplementation(() => new Promise((resolve) => {
      resolveSession = resolve;
    }));
    authMocks.client = {
      auth: {
        getSession: authMocks.getSession,
        onAuthStateChange: vi.fn((cb) => {
          authMocks.callback = cb;
          return { data: { subscription: { unsubscribe: authMocks.unsubscribe } } };
        }),
      },
      rpc: vi.fn(),
    };
    authMocks.hydrateConsoleIdentity.mockResolvedValue(snapshot);

    const { result } = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(authMocks.callback).not.toBeNull());

    act(() => {
      authMocks.callback?.('INITIAL_SESSION', { access_token: 'tok' });
    });
    expect(authMocks.getSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSession({ data: { session: { access_token: 'tok' } }, error: null });
    });
    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    expect(authMocks.hydrateConsoleIdentity).toHaveBeenCalledTimes(1);
  });

  it('honors backend "*" wildcard from ui_me_v1 in live auth mode', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue({
      ...snapshot,
      capabilities: ['*'],
      user: {
        ...snapshot.user,
        role: 'super_admin',
        capabilities: ['*'],
        access_scope_type: 'platform',
      },
    });

    const { result } = renderHook(() => useIdentity(), { wrapper });

    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    expect(result.current.hasCapability('finance.write')).toBe(true);
    expect(result.current.hasCapability('any.future.capability')).toBe(true);
  });

  it('lets platform users switch the active tenant lens in live auth mode', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue({
      ...snapshot,
      user: {
        ...snapshot.user,
        role: 'super_admin',
        access_scope_type: 'platform',
      },
      scope: {
        global: { id: 'platform', label: 'Platform', rank: 1 },
        tenant: { id: 'org_live_1', label: 'Live Tenant', rank: 2 },
      },
      capabilities: ['*'],
    });

    const { result } = renderHook(() => useIdentity(), { wrapper });

    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    await act(async () => {
      result.current.switchScope({
        tenant: { id: 'org_live_2', label: 'Second Live Tenant', rank: 2 },
      });
    });

    await waitFor(() => expect(result.current.scope.tenant).toMatchObject({
      id: 'org_live_2',
      label: 'Second Live Tenant',
    }));
    expect(result.current.currentScopeType()).toBe('platform');
    expect(result.current.currentTenantId()).toBe('org_live_2');
  });

  it('leaves the active scope untouched when the switch receipt names a different organization', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue({
      ...snapshot, user: { ...snapshot.user, access_scope_type: 'platform' },
    });
    const { result } = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    await act(async () => result.current.switchScope({ tenant: { id: 'org_live_3', rank: 2 } }));
    expect(authMocks.client?.rpc).toHaveBeenCalledWith('organization_switch_v1', { p_organization_id: 'org_live_3', p_node_id: null });
    expect(result.current.currentScopeKey()).toBe('organization:org_live_1');
  });

  it('persists the platform active tenant lens across live auth hydration', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue({
      ...snapshot,
      user: {
        ...snapshot.user,
        role: 'super_admin',
        access_scope_type: 'platform',
      },
      scope: {
        global: { id: 'platform', label: 'Platform', rank: 1 },
        tenant: { id: 'org_live_1', label: 'Live Tenant', rank: 2 },
      },
      capabilities: ['*'],
    });

    const first = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(first.result.current.authStatus).toBe('authenticated'));

    await act(async () => {
      first.result.current.switchScope({
        tenant: { id: 'org_live_2', label: 'Second Live Tenant', rank: 2 },
      });
    });
    expect(first.result.current.currentTenantId()).toBe('org_live_2');
    first.unmount();

    const second = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(second.result.current.authStatus).toBe('authenticated'));

    expect(second.result.current.scope.tenant).toMatchObject({
      id: 'org_live_2',
      label: 'Second Live Tenant',
    });
    expect(second.result.current.currentTenantId()).toBe('org_live_2');
    expect(authMocks.client?.rpc).toHaveBeenLastCalledWith('organization_switch_v1', {
      p_organization_id: 'org_live_2', p_node_id: 'org_node_2',
    });
    second.unmount();
    const key = Object.keys(localStorage).find(key => key.endsWith('.activeTenantScope.usr_live_1'))!;
    const raw = localStorage.getItem(key)!;
    const forged = JSON.parse(raw);
    forged.tenant.scopeKey = 'hierarchy:sibling';
    localStorage.setItem(key, JSON.stringify(forged));
    const mismatch = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(mismatch.result.current.authStatus).toBe('authenticated'));
    expect(mismatch.result.current.currentScopeKey()).toBe('organization:org_live_1');
    expect(localStorage.getItem(key)).toBeNull();
    mismatch.unmount();
    localStorage.setItem(key, raw);
    authMocks.client?.rpc.mockResolvedValueOnce({ error: { code: '42501' } });
    const revoked = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(revoked.result.current.authStatus).toBe('authenticated'));
    expect(revoked.result.current.currentScopeKey()).toBe('organization:org_live_1');
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('clears live identity on Supabase SIGNED_OUT events', async () => {
    installClient({ access_token: 'tok' });
    authMocks.hydrateConsoleIdentity.mockResolvedValue(snapshot);

    const { result } = renderHook(() => useIdentity(), { wrapper });
    await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

    act(() => {
      authMocks.callback?.('SIGNED_OUT', null);
    });

    expect(result.current.authStatus).toBe('unauthenticated');
    expect(result.current.user.id).toBe('');
    expect(result.current.hasCapability('shipments.read')).toBe(false);
  });

  describe('cached rows of the previous user', () => {
    const sessionOf = (id: string) => ({ access_token: `tok-${id}`, user: { id } });
    const identityOf = (id: string) => ({ ...snapshot, user: { ...snapshot.user, id } });

    async function signedInAs(id: string) {
      installClient(sessionOf(id));
      authMocks.hydrateConsoleIdentity.mockResolvedValue(identityOf(id));
      const queryClient = new QueryClient();
      const hook = renderHook(() => useIdentity(), {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <QueryClientProvider client={queryClient}><IdentityProvider>{children}</IdentityProvider></QueryClientProvider>
        ),
      });
      await waitFor(() => expect(hook.result.current.authStatus).toBe('authenticated'));
      queryClient.setQueryData(['list', 'shipments'], ['row of A']);
      liveMetadataCache.lookups = { status: [] };
      liveMetadataCache.driverHoursOfService = { drv: null };
      return { ...hook, queryClient };
    }

    function expectCleared(queryClient: QueryClient) {
      expect(queryClient.getQueryData(['list', 'shipments'])).toBeUndefined();
      expect(liveMetadataCache.lookups).toEqual({});
      expect(liveMetadataCache.driverHoursOfService).toEqual({});
    }

    it('are dropped when the session ends in any tab', async () => {
      const { queryClient } = await signedInAs('user-a');
      act(() => authMocks.callback?.('SIGNED_OUT', null));
      expectCleared(queryClient);
    });

    it('are dropped when another tab signs in as someone else', async () => {
      const { queryClient, result } = await signedInAs('user-a');
      authMocks.getSession.mockResolvedValue({ data: { session: sessionOf('user-b') }, error: null });
      authMocks.hydrateConsoleIdentity.mockResolvedValue(identityOf('user-b'));
      act(() => authMocks.callback?.('SIGNED_IN', sessionOf('user-b')));
      expectCleared(queryClient);
      await waitFor(() => expect(result.current.user.id).toBe('user-b'));
    });

    it('are kept when the same user refreshes the session', async () => {
      const { queryClient, result } = await signedInAs('user-a');
      act(() => authMocks.callback?.('TOKEN_REFRESHED', sessionOf('user-a')));
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(queryClient.getQueryData(['list', 'shipments'])).toEqual(['row of A']);
    });

    it('do not come back from an identity read that was running at sign-out', async () => {
      const { result } = await signedInAs('user-a');
      let finish: (value: unknown) => void = () => {};
      authMocks.hydrateConsoleIdentity.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      const calls = authMocks.hydrateConsoleIdentity.mock.calls.length;
      act(() => authMocks.callback?.('TOKEN_REFRESHED', sessionOf('user-a')));
      await waitFor(() => expect(authMocks.hydrateConsoleIdentity.mock.calls.length).toBe(calls + 1));
      act(() => authMocks.callback?.('SIGNED_OUT', null));
      await act(async () => finish(identityOf('user-a')));
      expect(result.current.authStatus).toBe('unauthenticated');
    });
  });
});
