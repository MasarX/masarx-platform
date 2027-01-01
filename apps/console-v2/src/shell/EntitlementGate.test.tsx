import { useState } from 'react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
} from '@tanstack/react-router';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { IdentityProvider, type IdentityProviderMockValue } from '@/lib/identity';
import { __resetSupabaseClientForTests } from '@/lib/supabase';
import { liveRpc, phaseC6ApiRpc, phaseC6Rpc } from '@/lib/data-source';
import { seedBillingCall } from '@/lib/seed-raw/saas-billing';
import * as auth from '@/lib/auth';
import { SubscriptionModule } from '@/modules/billing/subscription';
import { EntitlementGate } from './EntitlementGate';
import { SupportBanner } from './SupportBanner';

const home = '00000000-0000-0000-0000-000000000000';
const a = '00000000-0000-0000-0000-000000000001';
const b = '00000000-0000-0000-0000-000000000002';
const reader = 'saas_billing.read';
const writer = 'saas_billing.write';
const billing = '/platform/subscription';
const calls: string[] = [];
const dispatch = vi.fn();
const overview = vi.fn(() => ({
  ...(seedBillingCall('saas_billing_overview_v1', {}) as object),
  organization_id: a,
}));
const summary = vi.fn(async (id: string): Promise<unknown> => ({
  organization_id: id,
  state: 'hard_limit',
  recovery_href: '/portal/billing',
}));

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  localStorage.clear();
  calls.length = 0;
  dispatch.mockClear();
  summary.mockReset();
  overview.mockReset();
  vi.stubEnv('VITE_SUPABASE_URL', 'https://api.example.test');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test');
  __resetSupabaseClientForTests();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    const name = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push(name);
    if (name === 'ui_entitlement_summary_v1') {
      const result = await summary(JSON.parse(String(init.body)).p_organization_id);
      return result instanceof Response ? result : Response.json(result);
    }
    if (name === 'saas_billing_overview_v1') {
      return Response.json(overview());
    }
    if (name === 'saas_plan_change_quote_v1') {
      return Response.json({ message: 'private@example.invalid' }, { status: 403 });
    }
    return Response.json({ ok: true });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  __resetSupabaseClientForTests();
});

function open(identity: IdentityProviderMockValue = {}, locale: 'en' | 'ar' = 'en', initial = '/') {
  const refreshSession = vi.fn(async () => {});
  function Frame() {
    const { pathname } = useLocation();
    const [id, pick] = useState(a);
    const [userId, signIn] = useState('user');
    return (
      <IdentityProvider
        mockValue={{
          user: { id: userId, organization_id: a, access_scope_type: 'tenant', ...identity.user },
          scope: { tenant: { id, label: id, rank: 2 } },
          capabilities: [reader, writer],
          refreshSession,
          ...identity,
        }}
      >
        <button onClick={() => pick(a)}>A</button>
        <button onClick={() => pick(b)}>B</button>
        <button onClick={() => signIn('next')}>Switch user</button>
        <SupportBanner />
        <EntitlementGate pathname={pathname}>
          <Outlet />
        </EntitlementGate>
      </IdentityProvider>
    );
  }
  const root = createRootRoute({ component: Frame });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [initial] }),
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => <button onClick={dispatch}>Dispatch</button>,
      }),
      createRoute({ getParentRoute: () => root, path: billing, component: SubscriptionModule }),
    ]),
  });
  renderWithProviders(<RouterProvider router={router} />, { locale, identity: {} });
  return { router, refreshSession };
}

it.each([
  ['en', 'Review billing', 'Plan and billing'],
  ['ar', 'مراجعة الفوترة', 'الباقة والفوترة'],
] as const)('opens authorized billing from the restricted %s page', async (locale, action, title) => {
  const { router } = open({}, locale);
  const review = await screen.findByRole('button', { name: action });
  expect(screen.getByText('Dispatch').closest('[inert]')).not.toBeNull();
  await userEvent.click(screen.getByText('Dispatch'));
  expect(dispatch).not.toHaveBeenCalled();
  expect(review.closest('[inert]')).toBeNull();
  await userEvent.click(review);
  expect((await screen.findByRole('heading', { name: title })).closest('[inert]')).toBeNull();
  expect(router.state.location.pathname).toBe(billing);
  await screen.findAllByRole('tab');
  await expect(liveRpc('saas_report_payment_v1')).resolves.toMatchObject({ data: { ok: true } });
  await expect(phaseC6Rpc('create_vehicle_v1', {})).rejects.toThrow('tenant_entitlement_read_only');
  await expect(phaseC6ApiRpc('create_task_v1', {})).rejects.toThrow('tenant_entitlement_read_only');
  expect(calls).not.toContain('create_vehicle_v1');
  expect(calls).not.toContain('create_task_v1');
});

it('discards another organization’s billing response before rendering any plan details', async () => {
  overview.mockReturnValueOnce({ organization_id: b });
  open({}, 'en', billing);
  await screen.findByRole('alert');
  expect(calls).toContain('saas_billing_overview_v1');
  expect(screen.queryByRole('tab')).toBeNull();
});

it('shows localized recovery errors without forwarding private billing diagnostics', async () => {
  open({}, 'en', billing);
  await userEvent.click(await screen.findByRole('button', { name: 'Choose Growth' }));
  await screen.findByText(/The action could not be completed/);
  expect(screen.queryByText(/private@example.invalid/)).toBeNull();
});

it('retains read-only billing but refuses every billing change without write permission', async () => {
  open({ capabilities: [reader] });
  await userEvent.click(await screen.findByRole('button', { name: 'Review billing' }));
  await screen.findAllByRole('tab');
  expect(screen.queryByRole('button', { name: 'Choose Growth' })).toBeNull();
  await expect(liveRpc('saas_change_plan_v1')).rejects.toThrow('tenant_entitlement_read_only');
  expect(calls).not.toContain('saas_change_plan_v1');
});

it('offers contact only without read permission, including for a write-only role', async () => {
  const { router } = open({ capabilities: [writer] });
  await screen.findByText(/Contact your administrator/);
  expect(screen.queryByText('Review billing')).toBeNull();
  await act(() => router.navigate({ to: billing }));
  expect(screen.queryByRole('tab')).toBeNull();
  await expect(liveRpc('saas_billing_overview_v1')).rejects.toThrow('tenant_entitlement_read_only');
  expect(calls).not.toContain('saas_billing_overview_v1');
});

it('drops previous decisions through A → B → A and user switches, even when B answers late', async () => {
  let finish!: (result: unknown) => void;
  summary.mockResolvedValueOnce({ organization_id: a, state: 'healthy' }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  open({ user: { id: 'staff', organization_id: home, access_scope_type: 'platform' } });
  expect((await screen.findByText('Dispatch')).closest('[inert]')).toBeNull();
  await expect(liveRpc('create_task_v1', { p_args: { organization_id: b } })).rejects.toThrow(
    'tenant_entitlement_read_only',
  );
  await expect(liveRpc('create_task_v1', { p_args: { organization_id: a } })).resolves.toMatchObject({
    data: { ok: true },
  });
  await userEvent.click(screen.getByText('B'));
  await screen.findByText('Checking plan status…');
  await waitFor(() => expect(summary).toHaveBeenCalledWith(b));
  await expect(liveRpc('create_task_v1')).rejects.toThrow('tenant_entitlement_read_only');
  await userEvent.click(screen.getByText('A'));
  await screen.findByText(/Plan limit reached/);
  await act(async () => finish({ organization_id: b, state: 'healthy' }));
  expect(screen.getByText('Dispatch').closest('[inert]')).not.toBeNull();
  expect(screen.queryByText('Review billing')).toBeNull();
  expect(summary.mock.calls).toEqual([[a], [b], [a]]);
  await expect(liveRpc('saas_billing_overview_v1')).rejects.toThrow('tenant_entitlement_read_only');
});

it.each(['trial', 'soft_limit', 'unknown', 'past_due', 'suspended'])(
  'applies the server state %s',
  async (state) => {
    summary.mockResolvedValueOnce({ organization_id: a, state });
    open();
    await userEvent.click(await screen.findByText('Dispatch'));
    expect(dispatch).toHaveBeenCalledTimes(['trial', 'soft_limit'].includes(state) ? 1 : 0);
  },
);

it('rechecks the same organization for a different user', async () => {
  summary.mockResolvedValueOnce({ organization_id: a, state: 'healthy' });
  open();
  await screen.findByText('Dispatch');
  await userEvent.click(screen.getByText('Switch user'));
  await screen.findByText(/Plan limit reached/);
  expect(summary.mock.calls).toEqual([[a], [a]]);
});

it.each([
  () => ({ organization_id: b, state: 'healthy' }),
  () => ({ organization_id: a, state: 'unrecognized' }),
  () => Response.json({ message: 'PGRST202 secret@example.invalid' }, { status: 404 }),
])('fails closed on wrong scope, malformed state or missing RPC %#', async (response) => {
  summary.mockResolvedValueOnce(response());
  open();
  await screen.findByText(/Plan status unavailable/);
  expect(screen.queryByText(/secret|PGRST202|Dispatch|Review billing/)).toBeNull();
  await expect(liveRpc('create_task_v1')).rejects.toThrow('tenant_entitlement_read_only');
  await userEvent.click(screen.getByRole('button', { name: /retry/i }));
  await screen.findByText(/Plan limit reached/);
});

it('refuses to apply one support visit to another tenant', async () => {
  open({
    supportSession: {
      id: 'visit',
      organization_id: b,
      organization_name: 'Example',
      allow_changes: true,
      expires_at: new Date(Date.now() + 60000).toISOString(),
    },
  });
  await screen.findByText(/Plan status unavailable/);
  expect(summary).not.toHaveBeenCalled();
  await expect(liveRpc('create_task_v1')).rejects.toThrow('tenant_entitlement_read_only');
  expect(screen.queryByText('Review billing')).toBeNull();
});

it('keeps support exit and revocation open to the server, without allowing another support command', async () => {
  vi.spyOn(auth, 'getConsoleAuthClient').mockReturnValue(null);
  const { refreshSession } = open({
    supportSession: {
      id: 'visit',
      organization_id: a,
      organization_name: 'Example',
      allow_changes: false,
      expires_at: new Date(Date.now() + 60000).toISOString(),
    },
  });
  await screen.findByText(/Plan limit reached/);
  const end = screen.getByRole('button', { name: 'End' });
  expect(end.closest('[inert]')).toBeNull();
  await userEvent.click(end);
  await waitFor(() => expect(refreshSession).toHaveBeenCalled());
  expect(calls).toContain('support_access_end_v1');
  await liveRpc('support_access_revoke_v1', { p_organization_id: a });
  expect(calls).toContain('support_access_revoke_v1');
  await expect(liveRpc('support_access_start_v1')).rejects.toThrow('tenant_entitlement_read_only');
  await expect(liveRpc('saas_change_plan_v1')).rejects.toThrow('tenant_entitlement_read_only');
  expect(calls).not.toContain('support_access_start_v1');
});

it('does not require a tenant plan at platform home', async () => {
  open({ user: { id: 'staff', organization_id: a, access_scope_type: 'platform' } });
  expect((await screen.findByText('Dispatch')).closest('[inert]')).toBeNull();
  expect(summary).not.toHaveBeenCalled();
  await expect(liveRpc('ui_platform_tenants_v1')).resolves.toMatchObject({ data: { ok: true } });
});
