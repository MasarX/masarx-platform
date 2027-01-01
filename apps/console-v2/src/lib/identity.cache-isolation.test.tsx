// The next person or tenant in the same browser tab never sees what the previous one read.
import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Session = { user: { id: string } } | null;

const auth = vi.hoisted(() => ({
  emit: null as null | ((event: string, session: unknown) => void),
  session: null as unknown,
  hydrate: vi.fn(),
  rpc: vi.fn(),
  hydrateMetadata: vi.fn(async () => undefined),
}));

vi.mock('./auth', () => ({
  CONSOLE_LOGIN_PATH: '/login',
  getConsoleAuthClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: auth.session }, error: null }),
      onAuthStateChange: (callback: typeof auth.emit) => {
        auth.emit = callback;
        return { data: { subscription: { unsubscribe: () => undefined } } };
      },
    },
    rpc: auth.rpc,
  }),
  hydrateConsoleIdentity: auth.hydrate,
  rememberConsoleAuthRedirect: vi.fn(),
  signOutConsole: vi.fn(async () => undefined),
}));

vi.mock('./api', () => ({
  hasConsoleLiveBackend: () => true,
  isConsoleSeedModeEnabled: () => false,
  hydrateConsoleLiveMetadata: auth.hydrateMetadata,
}));

import { clearToasts, getToasts } from '@/components/toastStore';
import { loadConsoleCatalog } from './i18n-catalog';
import { AppGuard } from '@/shell/AppGuard';
import { liveMetadataCache } from './data-source';
import {
  peekExternalIntakeSourceToken,
  stashExternalIntakeSourceToken,
} from './external-intake-token-handoff';
import { I18nProvider } from './i18n';
import { IdentityProvider, useIdentity } from './identity';
import type { IdentitySupportSession } from './auth';

function identity(
  userId: string,
  organizationId: string,
  accessScope = 'tenant',
  supportSession: IdentitySupportSession | null = null,
  options?: { accessScopeId?: string | null; capabilities?: string[] },
) {
  const capabilities = options?.capabilities ?? [];
  return {
    user: {
      id: userId,
      name: userId,
      role: 'ops_admin',
      capabilities,
      access_scope_type: accessScope,
      access_scope_id: options?.accessScopeId ?? null,
      organization_id: organizationId,
    },
    scope: { tenant: { id: organizationId, label: organizationId, rank: 2 } },
    capabilities,
    supportSession,
  };
}

let queryClient: QueryClient;
let readRows: ReturnType<typeof vi.fn>;
/** What each authenticated render showed, to catch even one frame of someone else's rows. */
let frames: string[];
let screenMounts: number;

function Rows() {
  const { user, isAuthenticated, currentTenantId, switchScope } = useIdentity();
  const [oneTimeDialogToken, setOneTimeDialogToken] = useState<string | null>(null);
  useEffect(() => {
    screenMounts += 1;
  }, []);
  const rows = useQuery({
    queryKey: ['list', 'shipments'],
    queryFn: readRows as () => Promise<string>,
    enabled: isAuthenticated,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
  });
  if (!isAuthenticated) return <p>No access</p>;
  frames.push(`${user.id}/${currentTenantId()}:${rows.data ?? '-'}`);
  return (
    <>
      <p data-testid="rows">{`${user.id}/${currentTenantId()}:${rows.data ?? '-'}`}</p>
      <button onClick={() => switchScope({ tenant: { id: 'org_b', label: 'B', rank: 2 } })}>Switch</button>
      <button onClick={() => switchScope({ tenant: branch })}>Branch</button>
      <button onClick={() => setOneTimeDialogToken('one-time-source-secret')}>Show token</button>
      {oneTimeDialogToken ? (
        <div role="dialog" data-testid="one-time-token-dialog">
          {oneTimeDialogToken}
        </div>
      ) : null}
    </>
  );
}

async function open(first: ReturnType<typeof identity>, { withGuard = false } = {}) {
  auth.session = { user: { id: first.user.id } };
  auth.hydrate.mockResolvedValue(first);
  readRows.mockResolvedValue('A rows');
  const tree = withGuard ? (
    <I18nProvider>
      <IdentityProvider>
        <AppGuard>
          <Rows />
        </AppGuard>
      </IdentityProvider>
    </I18nProvider>
  ) : (
    <IdentityProvider>
      <Rows />
    </IdentityProvider>
  );
  const rendered = render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
  const { id, organization_id } = first.user;
  await waitFor(() =>
    expect(screen.getByTestId('rows')).toHaveTextContent(`${id}/${organization_id}:A rows`),
  );
  liveMetadataCache.workflowTemplateIds.cod = 'template-of-a';
  liveMetadataCache.driverHoursOfService.driver = null;
  liveMetadataCache.lookups.status = [];
  return rendered;
}

async function emit(event: string, session: Session) {
  auth.session = session;
  await act(async () => auth.emit?.(event, session));
}

const branch = { id: 'org_a', rank: 2, scopeKey: 'hierarchy:branch', nodeId: 'branch' } as const;
function receipt(organization_id: string, node_id: string, scope_key: string, label_en: string) {
  return { organization_id, node_id, scope_key, label_en };
}
const orgReceipt = receipt('org_b', 'root', 'organization:org_b', 'B');
const branchReceipt = receipt('org_a', 'branch', 'hierarchy:branch', 'East');
const saved = () =>
  Object.keys(localStorage)
    .filter((key) => key.includes('.activeTenantScope.'))
    .map((key) => JSON.parse(localStorage.getItem(key)!).tenant);

async function signInOther() {
  auth.hydrate.mockResolvedValue(identity('other', 'org_c', 'platform'));
  readRows.mockResolvedValue('C rows');
  await emit('SIGNED_IN', { user: { id: 'other' } });
  await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('other/org_c:C rows'));
}

function deferNext(mock = auth.rpc) {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  mock.mockReturnValueOnce(
    new Promise((accept, deny) => {
      resolve = accept;
      reject = deny;
    }),
  );
  return { resolve, reject };
}

describe('IdentityProvider cache isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    readRows = vi.fn();
    frames = [];
    screenMounts = 0;
    auth.hydrate.mockReset();
    clearToasts();
    auth.rpc.mockReset().mockResolvedValue({ data: orgReceipt });
    auth.hydrateMetadata.mockClear();
  });

  it('starts another person signed in from another tab with empty caches and unmounts an open dialog immediately', async () => {
    await open(identity('user_a', 'org_a'), { withGuard: true });
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);

    let finishB: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (finishB = resolve)));
    readRows.mockResolvedValue('B rows');

    await emit('SIGNED_IN', { user: { id: 'user_b' } });

    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screen.queryByTestId('rows')).toBeNull();
    expect(screen.getByTestId('app-guard-loading')).toBeInTheDocument();

    await act(async () => finishB(identity('user_b', 'org_b')));

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_b/org_b:B rows'));
    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screenMounts).toBe(2);
    expect(frames.filter((frame) => frame.startsWith('user_b'))).not.toContain('user_b/org_b:A rows');
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(liveMetadataCache.driverHoursOfService).toEqual({});
    expect(liveMetadataCache.lookups).toEqual({});
  });

  it('starts over and closes an open dialog when the same person now works in another organization', async () => {
    await open(identity('user_a', 'org_a'), { withGuard: true });
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    expect(screen.getByTestId('one-time-token-dialog')).toBeInTheDocument();
    expect(screenMounts).toBe(1);

    auth.hydrate.mockResolvedValue(identity('user_a', 'org_b'));
    readRows.mockResolvedValue('B rows');

    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_a/org_b:B rows'));
    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screenMounts).toBe(2);
    expect(frames).not.toContain('user_a/org_b:A rows');
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
  });

  it('keeps the screen and open one-time token dialog mounted on token refresh and tab return for the same person and organization', async () => {
    await open(identity('user_a', 'org_a'), { withGuard: true });
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);

    // Token refresh while the dialog is open: must stay mounted both while reading and after.
    let finishRefresh: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (finishRefresh = resolve)));
    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screen.queryByTestId('app-guard-loading')).toBeNull();
    await act(async () => finishRefresh(identity('user_a', 'org_a')));
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);

    // Tab return triggers SIGNED_IN for the same user: must also keep the dialog mounted.
    let finishReturn: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (finishReturn = resolve)));
    await emit('SIGNED_IN', { user: { id: 'user_a' } });
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screen.queryByTestId('app-guard-loading')).toBeNull();
    await act(async () => finishReturn(identity('user_a', 'org_a')));
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({ cod: 'template-of-a' });
  });

  it('unmounts an open dialog and clears caches when a support visit starts and when it ends', async () => {
    await open(identity('staff_1', 'org_platform', 'platform'), { withGuard: true });
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'platform-token',
      source_id: 'whs_platform',
      user_id: 'staff_1',
      organization_id: 'org_platform',
    });
    expect(screen.getByTestId('one-time-token-dialog')).toBeInTheDocument();
    expect(screenMounts).toBe(1);

    const supportVisit: IdentitySupportSession = {
      id: 'sup_visit_1',
      organization_id: 'org_customer',
      organization_name: 'Customer Org',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      allow_changes: false,
    };
    auth.hydrate.mockResolvedValue(identity('staff_1', 'org_customer', 'tenant', supportVisit));
    readRows.mockResolvedValue('Customer rows');

    await emit('TOKEN_REFRESHED', { user: { id: 'staff_1' } });

    await waitFor(() =>
      expect(screen.getByTestId('rows')).toHaveTextContent('staff_1/org_customer:Customer rows'),
    );
    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screenMounts).toBe(2);
    expect(frames).not.toContain('staff_1/org_customer:A rows');
    expect(
      peekExternalIntakeSourceToken('api-gateway', {
        user_id: 'staff_1',
        organization_id: 'org_platform',
      }),
    ).toBeNull();
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});

    // Open a dialog and stash a token during the support visit, then end the visit.
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'customer-token',
      source_id: 'whs_customer',
      user_id: 'staff_1',
      organization_id: 'org_customer',
    });
    liveMetadataCache.workflowTemplateIds.cod = 'template-of-customer';
    auth.hydrate.mockResolvedValue(identity('staff_1', 'org_platform', 'platform', null));
    readRows.mockResolvedValue('Platform rows');

    await emit('TOKEN_REFRESHED', { user: { id: 'staff_1' } });

    await waitFor(() =>
      expect(screen.getByTestId('rows')).toHaveTextContent('staff_1/org_platform:Platform rows'),
    );
    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screenMounts).toBe(3);
    expect(frames).not.toContain('staff_1/org_platform:Customer rows');
    expect(
      peekExternalIntakeSourceToken('webhook-tester', {
        user_id: 'staff_1',
        organization_id: 'org_customer',
      }),
    ).toBeNull();
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
  });

  it('starts over when a platform admin picks another active tenant', async () => {
    await open(identity('admin', 'org_a', 'platform'));
    readRows.mockResolvedValue('B rows');

    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_b:B rows'));
    expect(frames).not.toContain('admin/org_b:A rows');
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
  });

  it.each(['success', 'rejection'])('keeps the latest branch on late %s', async (late) => {
    await open(identity('admin', 'org_a', 'platform'));
    const b = deferNext();
    const c = deferNext();
    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());
    readRows.mockResolvedValue('Branch rows');
    frames = [];
    await act(async () => screen.getByRole('button', { name: 'Branch' }).click());
    expect(auth.rpc).toHaveBeenLastCalledWith('organization_switch_v1', {
      p_organization_id: 'org_a',
      p_node_id: 'branch',
    });
    expect(saved()).toEqual([]);
    await act(async () => c.resolve({ data: branchReceipt }));
    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_a:Branch rows'));
    await act(async () => {
      if (late === 'success') b.resolve({ data: orgReceipt });
      else b.reject(new Error('offline'));
    });
    expect(getToasts()).toEqual([]);
    expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_a:Branch rows');
    expect(frames).not.toContain('admin/org_a:A rows');
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(saved()).toEqual([{ ...branch, label: 'East' }]);
    expect(readRows).toHaveBeenCalledTimes(2);
  });

  it.each(['sign out', 'login', 'reject'])('ignores late results on %s', async (event) => {
    await open(identity('admin', 'org_a', 'platform'));
    const b = deferNext();
    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());
    expect(auth.rpc).toHaveBeenCalledTimes(1);
    if (event === 'sign out') await emit('SIGNED_OUT', null);
    else await signInOther();
    const mounts = screenMounts;
    await act(async () => {
      if (event === 'reject') b.reject(new Error('offline'));
      else b.resolve({ data: orgReceipt });
    });
    expect(saved()).toEqual([]);
    expect(getToasts()).toEqual([]);
    expect(screenMounts).toBe(mounts);
    if (event === 'sign out') expect(queryClient.getQueryData(['list', 'shipments'])).toBeUndefined();
    else expect(screen.getByTestId('rows')).toHaveTextContent('other/org_c:C rows');
  });

  it.each(['session', 'permissions'])('invalidates a pending switch after new %s', async (change) => {
    const first = identity('admin', 'org_a', 'platform');
    const login = (session_id: string, exp = 1) => ({
      user: { id: 'admin' },
      access_token: `e30.${btoa(JSON.stringify({ session_id, sub: 'admin', exp }))}.synthetic`,
    });
    await open(first);
    await emit('SIGNED_IN', login('A'));
    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_a:A rows'));
    const mounts = screenMounts;
    await emit('TOKEN_REFRESHED', login('A', 2));
    expect(screenMounts).toBe(mounts);
    const b = deferNext();
    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());
    expect(auth.rpc).toHaveBeenCalledTimes(1);
    if (change === 'session') await emit('SIGNED_IN', login('B'));
    else {
      const old = deferNext(auth.hydrate);
      await emit('TOKEN_REFRESHED', login('A'));
      auth.hydrate.mockResolvedValue(identity('admin', 'org_a'));
      await emit('USER_UPDATED', login('A'));
      await act(async () => old.resolve(first));
    }
    await act(async () => b.resolve({ data: orgReceipt }));
    expect(saved()).toEqual([]);
    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_a:A rows'));
    expect(frames.some((frame) => frame.startsWith('admin/org_b:'))).toBe(false);
    if (change === 'permissions') {
      await act(async () => screen.getByRole('button', { name: 'Switch' }).click());
      expect(auth.rpc).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['denied', 'node_id', 'scope_key', 'offline'])('rejects %s safely', async (failure) => {
    const ar = failure === 'offline';
    await loadConsoleCatalog(ar ? 'ar' : 'en');
    if (ar) localStorage.setItem('console-v2.locale', 'ar');
    await open(identity('admin', 'org_a', 'platform'));
    const c = deferNext();
    await act(async () => screen.getByRole('button', { name: 'Branch' }).click());
    await act(async () => {
      if (ar) c.reject(new Error('offline'));
      else if (failure === 'denied') c.resolve({ error: { code: '42501' } });
      else c.resolve({ data: { ...branchReceipt, [failure]: 'sibling' } });
    });
    expect(getToasts()).toEqual([
      expect.objectContaining({
        tone: 'danger',
        message: expect.stringMatching(ar ? /تعذّر تبديل النطاق/ : /Couldn’t switch scope/),
      }),
    ]);
    expect(saved()).toEqual([]);
    expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_a:A rows');
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({ cod: 'template-of-a' });
  });

  it('discards a pending saved-scope validation after a new login', async () => {
    await open(identity('admin', 'org_a', 'platform'));
    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());
    const original = saved();
    expect(original[0].id).toBe('org_b');
    const validation = deferNext();
    await emit('TOKEN_REFRESHED', { user: { id: 'admin' } });
    expect(auth.rpc).toHaveBeenCalledTimes(2);
    await signInOther();
    await act(async () => validation.reject(new Error('offline')));
    expect(saved()).toEqual(original);
    expect(getToasts()).toEqual([]);
    expect(screen.getByTestId('rows')).toHaveTextContent('other/org_c:C rows');
  });

  it('empties the caches on sign-out', async () => {
    await open(identity('user_a', 'org_a'));
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-intake-token-a',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-webhook-token-a',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });

    await emit('SIGNED_OUT', null);

    expect(screen.getByText('No access')).toBeInTheDocument();
    expect(queryClient.getQueriesData({}).filter(([, data]) => data !== undefined)).toEqual([]);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(
      peekExternalIntakeSourceToken('api-gateway', { user_id: 'user_a', organization_id: 'org_a' }),
    ).toBeNull();
    expect(
      peekExternalIntakeSourceToken('webhook-tester', { user_id: 'user_a', organization_id: 'org_a' }),
    ).toBeNull();
  });

  it('clears stashed external intake source tokens when switching user or tenant', async () => {
    await open(identity('admin', 'org_a', 'platform'));
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-intake-token-a',
      source_id: 'whs_a',
      user_id: 'admin',
      organization_id: 'org_a',
    });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-webhook-token-a',
      source_id: 'whs_a',
      user_id: 'admin',
      organization_id: 'org_a',
    });
    readRows.mockResolvedValue('B rows');

    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_b:B rows'));
    expect(
      peekExternalIntakeSourceToken('api-gateway', { user_id: 'admin', organization_id: 'org_a' }),
    ).toBeNull();
    expect(
      peekExternalIntakeSourceToken('webhook-tester', { user_id: 'admin', organization_id: 'org_a' }),
    ).toBeNull();

    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-intake-token-b',
      source_id: 'whs_b',
      user_id: 'admin',
      organization_id: 'org_b',
    });
    auth.hydrate.mockResolvedValue(identity('user_c', 'org_c'));
    readRows.mockResolvedValue('C rows');

    await emit('SIGNED_IN', { user: { id: 'user_c' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_c/org_c:C rows'));
    expect(
      peekExternalIntakeSourceToken('api-gateway', { user_id: 'admin', organization_id: 'org_b' }),
    ).toBeNull();
  });

  it('refuses and deletes a prior owner token when a closed tab reopens for another person or organization, but keeps it for the same owner', async () => {
    // Reopened tab with another person signed in: A's saved token must be deleted on first hydration.
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-token-of-a',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
    const firstRender = await open(identity('user_b', 'org_b'));
    expect(sessionStorage.length).toBe(0);
    expect(
      peekExternalIntakeSourceToken('webhook-tester', { user_id: 'user_b', organization_id: 'org_b' }),
    ).toBeNull();
    firstRender.unmount();

    // Reopened tab with same person in a different organization: org_a token must be deleted.
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-token-of-a-org-a',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
    const secondRender = await open(identity('user_a', 'org_b'));
    expect(sessionStorage.length).toBe(0);
    secondRender.unmount();

    // Normal reload by the same person in the same organization: token is kept.
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-token-of-a-kept',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
    await open(identity('user_a', 'org_a'));
    expect(
      peekExternalIntakeSourceToken('api-gateway', { user_id: 'user_a', organization_id: 'org_a' }),
    ).toMatchObject({
      token: 'synthetic-token-of-a-kept',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
  });

  it('keeps the caches on a token refresh', async () => {
    await open(identity('user_a', 'org_a'));

    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_a/org_a:A rows'));
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({ cod: 'template-of-a' });
  });

  it('ignores an identity read that ends after someone else signed in', async () => {
    await open(identity('user_a', 'org_a'));
    let endSlowRead: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (endSlowRead = resolve)));
    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
    auth.hydrate.mockResolvedValue(identity('user_b', 'org_b'));
    readRows.mockResolvedValue('B rows');

    await emit('SIGNED_IN', { user: { id: 'user_b' } });
    await act(async () => endSlowRead(identity('user_a', 'org_a')));

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_b/org_b:B rows'));
  });

  it('remounts, clears cached wider rows, and closes an open dialog when the same person has narrowed scope or capabilities within the same organization', async () => {
    await open(
      identity('user_a', 'org_a', 'platform', null, {
        capabilities: ['shipments.read', 'webhooks.write'],
      }),
      { withGuard: true },
    );
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);

    // Same rights in a different capability order: must stay mounted without closing the dialog.
    let finishSame: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (finishSame = resolve)));
    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
    await act(async () =>
      finishSame(
        identity('user_a', 'org_a', 'platform', null, {
          capabilities: ['webhooks.write', 'shipments.read'],
        }),
      ),
    );
    expect(screen.getByTestId('one-time-token-dialog')).toHaveTextContent('one-time-source-secret');
    expect(screenMounts).toBe(1);

    // Delayed identity read that narrows scope (platform -> tenant) and removes webhooks.write in the SAME org.
    let finishNarrow: (value: unknown) => void = () => undefined;
    auth.hydrate.mockReturnValueOnce(new Promise((resolve) => (finishNarrow = resolve)));
    readRows.mockResolvedValue('Narrow rows');

    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
    await act(async () =>
      finishNarrow(
        identity('user_a', 'org_a', 'tenant', null, {
          capabilities: ['shipments.read'],
        }),
      ),
    );

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_a/org_a:Narrow rows'));
    expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
    expect(screenMounts).toBe(2);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
  });

  it('fails closed after the identity refresh timeout and recovers on the next refresh', async () => {
    await open(identity('user_a', 'org_a'), { withGuard: true });
    await act(async () => screen.getByRole('button', { name: 'Show token' }).click());
    expect(screen.getByTestId('one-time-token-dialog')).toBeInTheDocument();

    vi.useFakeTimers();
    try {
      auth.hydrate.mockReturnValueOnce(new Promise(() => undefined));
      await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
      expect(screen.getByTestId('one-time-token-dialog')).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(screen.getByTestId('app-guard-auth-error')).toBeInTheDocument();
      expect(screen.queryByTestId('one-time-token-dialog')).toBeNull();
      expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    } finally {
      vi.useRealTimers();
    }

    auth.hydrate.mockResolvedValue(identity('user_a', 'org_a'));
    readRows.mockResolvedValue('Recovered rows');
    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });
    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_a/org_a:Recovered rows'));
  });

  it('keeps the same person stored intake token when a transient identity re-read fails', async () => {
    await open(identity('user_a', 'org_a'), { withGuard: true });
    stashExternalIntakeSourceToken('api-gateway', {
      token: 'synthetic-transient-token',
      source_id: 'whs_a',
      user_id: 'user_a',
      organization_id: 'org_a',
    });

    auth.hydrate.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });

    await waitFor(() => expect(screen.getByTestId('app-guard-auth-error')).toBeInTheDocument());
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(
      peekExternalIntakeSourceToken('api-gateway', { user_id: 'user_a', organization_id: 'org_a' }),
    ).toMatchObject({
      token: 'synthetic-transient-token',
      user_id: 'user_a',
      organization_id: 'org_a',
    });
  });
});
