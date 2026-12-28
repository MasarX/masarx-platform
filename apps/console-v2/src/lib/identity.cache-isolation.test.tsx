// The next person or tenant in the same browser tab never sees what the previous one read.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Session = { user: { id: string } } | null;

const auth = vi.hoisted(() => ({
  emit: null as null | ((event: string, session: unknown) => void),
  session: null as unknown,
  hydrate: vi.fn(),
}));

vi.mock('./auth', () => ({
  getConsoleAuthClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: auth.session }, error: null }),
      onAuthStateChange: (callback: typeof auth.emit) => {
        auth.emit = callback;
        return { data: { subscription: { unsubscribe: () => undefined } } };
      },
    },
  }),
  hydrateConsoleIdentity: auth.hydrate,
}));

import { liveMetadataCache } from './data-source';
import {
  peekExternalIntakeSourceToken,
  stashExternalIntakeSourceToken,
} from './external-intake-token-handoff';
import { IdentityProvider, useIdentity } from './identity';

function identity(userId: string, organizationId: string, accessScope = 'tenant') {
  return {
    user: {
      id: userId,
      name: userId,
      role: 'ops_admin',
      capabilities: [],
      access_scope_type: accessScope,
      access_scope_id: null,
      organization_id: organizationId,
    },
    scope: { tenant: { id: organizationId, label: organizationId, rank: 2 } },
    capabilities: [],
  };
}

let queryClient: QueryClient;
let readRows: ReturnType<typeof vi.fn>;
/** What each authenticated render showed, to catch even one frame of someone else's rows. */
let frames: string[];

function Rows() {
  const { user, isAuthenticated, currentTenantId, switchScope } = useIdentity();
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
    </>
  );
}

async function open(first: ReturnType<typeof identity>) {
  auth.session = { user: { id: first.user.id } };
  auth.hydrate.mockResolvedValue(first);
  readRows.mockResolvedValue('A rows');
  render(
    <QueryClientProvider client={queryClient}>
      <IdentityProvider>
        <Rows />
      </IdentityProvider>
    </QueryClientProvider>,
  );
  const { id, organization_id } = first.user;
  await waitFor(() =>
    expect(screen.getByTestId('rows')).toHaveTextContent(`${id}/${organization_id}:A rows`),
  );
  liveMetadataCache.workflowTemplateIds.cod = 'template-of-a';
  liveMetadataCache.driverHoursOfService.driver = null;
  liveMetadataCache.lookups.status = [];
}

async function emit(event: string, session: Session) {
  auth.session = session;
  await act(async () => auth.emit?.(event, session));
}

describe('IdentityProvider cache isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    readRows = vi.fn();
    frames = [];
    auth.hydrate.mockReset();
  });

  it('starts another person signed in from another tab with empty caches', async () => {
    await open(identity('user_a', 'org_a'));
    auth.hydrate.mockResolvedValue(identity('user_b', 'org_b'));
    readRows.mockResolvedValue('B rows');

    await emit('SIGNED_IN', { user: { id: 'user_b' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_b/org_b:B rows'));
    expect(frames.filter((frame) => frame.startsWith('user_b'))).not.toContain('user_b/org_b:A rows');
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(liveMetadataCache.driverHoursOfService).toEqual({});
    expect(liveMetadataCache.lookups).toEqual({});
  });

  it('starts over when the same person now works in another organization', async () => {
    await open(identity('user_a', 'org_a'));
    auth.hydrate.mockResolvedValue(identity('user_a', 'org_b'));
    readRows.mockResolvedValue('B rows');

    await emit('TOKEN_REFRESHED', { user: { id: 'user_a' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_a/org_b:B rows'));
    expect(frames).not.toContain('user_a/org_b:A rows');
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

  it('empties the caches on sign-out', async () => {
    await open(identity('user_a', 'org_a'));
    stashExternalIntakeSourceToken('api-gateway', { token: 'synthetic-intake-token-a', source_id: 'whs_a' });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-webhook-token-a',
      source_id: 'whs_a',
    });

    await emit('SIGNED_OUT', null);

    expect(screen.getByText('No access')).toBeInTheDocument();
    expect(queryClient.getQueriesData({}).filter(([, data]) => data !== undefined)).toEqual([]);
    expect(liveMetadataCache.workflowTemplateIds).toEqual({});
    expect(peekExternalIntakeSourceToken('api-gateway')).toBeNull();
    expect(peekExternalIntakeSourceToken('webhook-tester')).toBeNull();
  });

  it('clears stashed external intake source tokens when switching user or tenant', async () => {
    await open(identity('admin', 'org_a', 'platform'));
    stashExternalIntakeSourceToken('api-gateway', { token: 'synthetic-intake-token-a', source_id: 'whs_a' });
    stashExternalIntakeSourceToken('webhook-tester', {
      token: 'synthetic-webhook-token-a',
      source_id: 'whs_a',
    });
    readRows.mockResolvedValue('B rows');

    await act(async () => screen.getByRole('button', { name: 'Switch' }).click());

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('admin/org_b:B rows'));
    expect(peekExternalIntakeSourceToken('api-gateway')).toBeNull();
    expect(peekExternalIntakeSourceToken('webhook-tester')).toBeNull();

    stashExternalIntakeSourceToken('api-gateway', { token: 'synthetic-intake-token-b', source_id: 'whs_b' });
    auth.hydrate.mockResolvedValue(identity('user_c', 'org_c'));
    readRows.mockResolvedValue('C rows');

    await emit('SIGNED_IN', { user: { id: 'user_c' } });

    await waitFor(() => expect(screen.getByTestId('rows')).toHaveTextContent('user_c/org_c:C rows'));
    expect(peekExternalIntakeSourceToken('api-gateway')).toBeNull();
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
});
