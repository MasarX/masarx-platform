import { act } from 'react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useLocation,
  useRouter,
} from '@tanstack/react-router';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/',
  search: '',
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>(
    '@tanstack/react-router',
  );
  return {
    ...actual,
    Outlet: () => <div data-testid="shell-outlet" />,
    useLocation: vi.fn(actual.useLocation),
    useRouter: vi.fn(actual.useRouter),
  };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { resolveLegacyConsoleLocation } from '@/lib/legacy-routes';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
import { AppShell } from './AppShell';

function createShellRouter(initialEntry = '/') {
  vi.mocked(useLocation).mockReset();
  vi.mocked(useRouter).mockReset();
  const rootRoute = createRootRoute();
  return createRouter({
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: '/', component: AppShell }),
      createRoute({ getParentRoute: () => rootRoute, path: '/network/zones', component: AppShell }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/insights/api-gateway',
        component: () => <h1>API request intake workspace</h1>,
      }),
    ]),
  });
}

function paletteRowByLabel(label: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>('.palette__item')).find(
    (item) => item.querySelector('.palette__item-label')?.textContent?.trim() === label,
  );
  expect(row, `missing palette row ${label}`).toBeTruthy();
  return row as HTMLElement;
}

describe('AppShell navigation permission UX', () => {
  beforeEach(() => {
    routerMocks.navigate.mockClear();
    routerMocks.pathname = '/';
    routerMocks.search = '';
    vi.mocked(useLocation).mockImplementation(() => ({
      pathname: routerMocks.pathname,
      search: routerMocks.search,
      searchStr: routerMocks.search,
    }) as never);
    vi.mocked(useRouter).mockImplementation(() => ({ navigate: routerMocks.navigate }) as never);
    window.history.pushState(null, '', '/');
    window.localStorage.setItem('console-v2.nav-pinned', '0');
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { columns: [{ key: 'name', label: 'Name' }] },
    { select: ['id', 'name', 'metadata'] },
  ])('reads the bookmarked record and displays its configured scalar fields (%j)', async (display) => {
    const target = resolveLegacyConsoleLocation('/resources/zone_districts', '?id=district-1&detail_open=1')!;
    routerMocks.pathname = target.to;
    routerMocks.search = target.search;
    const read = vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue({
      id: 'district-1', name: 'Central district', metadata: { diagnostic: 'Hidden payload' },
    });
    vi.spyOn(api, 'getReadRegistry').mockReturnValue({
      zone_districts: { label: 'Zone district', ...display },
    });

    renderWithProviders(<AppShell />, { capabilities: ['zones.read'] });

    const dialog = await screen.findByRole('dialog', { name: 'Zone district' });
    expect(await within(dialog).findByText('Central district')).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith('zone_districts', 'district-1');
    expect(dialog).not.toHaveTextContent('Hidden payload');
  });

  it.each(['Close button', 'Escape'])('dismisses the bookmarked record drawer with %s', async (dismissal) => {
    const user = userEvent.setup();
    const target = resolveLegacyConsoleLocation('/resources/zone_districts', '?id=district-1&view=list&filter=active')!;
    const router = createShellRouter(`${target.to}${target.search}#main`);
    vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue({ id: 'district-1', name: 'Central district' });
    vi.spyOn(api, 'getReadRegistry').mockReturnValue({
      zone_districts: { label: 'Zone district', columns: [{ key: 'name', label: 'Name' }] },
    });

    renderWithProviders(<RouterProvider router={router} />, { capabilities: ['zones.read'] });

    const dialog = await screen.findByRole('dialog', { name: 'Zone district' });
    expect(await within(dialog).findByText('Central district')).toBeInTheDocument();
    expect(dialog.contains(document.activeElement)).toBe(true);

    if (dismissal === 'Escape') await user.keyboard('{Escape}');
    else await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(router.state.location).toMatchObject({
      pathname: '/network/zones',
      searchStr: '?view=list&filter=active',
      hash: 'main',
    });
    expect(router.history.canGoBack()).toBe(false);
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('keeps module navigation selectable while disabling missing-capability command actions', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([
      {
        key: 'shipments.create',
        label: 'Create shipment',
        section: 'Shipments',
        capability: 'shipments.write',
        route_targets: { console: { path: '/operate/shipments' } },
      },
    ] as never);

    renderWithProviders(<AppShell />, {
      capabilities: ['shipments.read'],
      identity: {
        capabilities: ['shipments.read'],
        user: {
          access_scope_type: 'tenant',
          access_scope_id: null,
          organization_id: 'org_test',
        },
        scope: {
          tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 },
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /open command palette/i }));

    const actionRow = paletteRowByLabel('Create shipment');
    expect(actionRow).toHaveClass('is-disabled');
    expect(actionRow).toHaveTextContent(/Shipment Update permission required/i);

    routerMocks.navigate.mockClear();
    await user.click(actionRow);
    expect(routerMocks.navigate).not.toHaveBeenCalled();

    const moduleRow = paletteRowByLabel('Shipments');
    expect(moduleRow).not.toHaveClass('is-disabled');
    await user.click(moduleRow);
    expect(routerMocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/operate/shipments' }),
    );
  });

  it('refreshes an empty open command palette after metadata hydration completes', async () => {
    const user = userEvent.setup();
    let metadataReady = false;
    vi.spyOn(api, 'getNavigation').mockImplementation(() =>
      metadataReady ? (seedNavigation as never) : ({ groups: [] } as never),
    );
    vi.spyOn(api, 'getCommandRegistry').mockImplementation(() =>
      metadataReady
        ? ([
            {
              key: 'invoices.void',
              label: 'Void invoice',
              section: 'Billing',
              capability: 'billing.write',
              route_targets: { console: { path: '/finance/billing' } },
            },
          ] as never)
        : ([] as never),
    );
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockImplementation(async () => {
      metadataReady = true;
    });

    renderWithProviders(<AppShell />, {
      capabilities: ['billing.write'],
      identity: {
        capabilities: ['billing.write'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_platform',
        },
        scope: {
          global: { id: 'platform', label: 'Platform', rank: 1 },
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /open command palette/i }));
    expect(await screen.findByText('Void invoice')).toBeInTheDocument();

    const actionRow = paletteRowByLabel('Void invoice');
    expect(actionRow).not.toHaveClass('is-disabled');
    await user.click(actionRow);
    expect(routerMocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/finance/billing' }),
    );
  });

  it('disables platform-only command-palette routes for tenant-scoped signup readers', async () => {
    const user = userEvent.setup();

    renderWithProviders(<AppShell />, {
      identity: {
        capabilities: ['tenant_signup_requests.read', 'lookups.read'],
        user: {
          access_scope_type: 'tenant',
          access_scope_id: null,
          organization_id: 'org_rashed',
        },
        scope: {
          tenant: { id: 'org_rashed', label: 'Rashed Logistics', rank: 2 },
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /open command palette/i }));

    const organizationsRow = paletteRowByLabel('Organizations & requests');
    expect(organizationsRow).toHaveClass('is-disabled');
    expect(organizationsRow).toHaveTextContent(/Platform scope/i);

    await user.click(organizationsRow);
    expect(routerMocks.navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: '/platform/organizations' }),
    );
  });

  it('does not fetch shell alerts before the operator session is ready', async () => {
    const listSpy = vi.spyOn(api, 'ui_list_resource_v1');

    renderWithProviders(<AppShell />, {
      capabilities: ['all'],
      identity: {
        authStatus: 'loading',
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_platform',
        },
        scope: {
          global: { id: 'platform', label: 'Platform', rank: 1 },
        },
      },
    });

    expect(screen.getByTestId('app-guard-loading')).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    expect(listSpy).not.toHaveBeenCalledWith('ops_alerts', expect.anything());
  });

  it('persists the collapsed Operate flyout without navigating on a domain click', async () => {
    const user = userEvent.setup();
    const router = createShellRouter();
    const navigate = vi.spyOn(router, 'navigate');

    renderWithProviders(<RouterProvider router={router} />, {
      capabilities: ['all'],
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'tenant',
          access_scope_id: null,
          organization_id: 'org_test',
        },
        scope: {
          tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 },
        },
      },
    });

    const operateButton = await screen.findByRole('button', { name: 'Operate' });
    navigate.mockClear();
    await user.click(operateButton);

    expect(navigate).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe('/');
    expect(screen.getByText('Route plans')).toBeInTheDocument();
    expect(screen.getByText('Dispatch')).toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.mouseLeave(operateButton);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.getByText('Route plans')).toBeInTheDocument();
    expect(screen.getByText('Dispatch')).toBeInTheDocument();
  });

  it('closes the flyout at once when keyboard focus moves from the rail into the page', async () => {
    renderWithProviders(<AppShell />, { capabilities: ['all'] });
    const buttons = await screen.findAllByRole('button');
    const operateButton = screen.getByRole('button', { name: 'Operate' });
    act(() => operateButton.focus());
    expect(await screen.findByText('Route plans')).toBeInTheDocument();
    const outside = buttons.find((button) => !button.closest('#primary-nav'))!;
    act(() => outside.focus());
    expect(screen.queryByText('Route plans')).not.toBeInTheDocument();
  });

  it('keeps the flyout while focus is inside it and closes it when focus leaves', async () => {
    renderWithProviders(<AppShell />, { capabilities: ['all'] });
    const operateButton = await screen.findByRole('button', { name: 'Operate' });
    act(() => operateButton.focus());
    const link = (await screen.findByText('Route plans')).closest('a')!;
    vi.useFakeTimers();
    act(() => link.focus());
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(link).toHaveFocus();
    const outside = screen.getAllByRole('button').find((button) => !button.closest('#primary-nav'))!;
    act(() => outside.focus());
    expect(screen.queryByText('Route plans')).not.toBeInTheDocument();
  });

  it('#2306 clears a pending flyout close timer when the shell unmounts', async () => {
    const view = renderWithProviders(<AppShell />, {
      capabilities: ['all'],
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_platform',
        },
        scope: {
          global: { id: 'platform', label: 'Platform', rank: 1 },
        },
      },
    });
    const operateButton = await screen.findByRole('button', { name: 'Operate' });
    fireEvent.mouseEnter(operateButton);
    expect(await screen.findByText('Route plans')).toBeInTheDocument();

    vi.useFakeTimers();
    const setSpy = vi.spyOn(window, 'setTimeout');
    const clearSpy = vi.spyOn(window, 'clearTimeout');
    // Leaving the hovered domain starts the debounced flyout close.
    fireEvent.mouseLeave(operateButton);
    const closeCall = setSpy.mock.calls.findIndex((call) => typeof call[1] === 'number' && call[1] > 0);
    expect(closeCall).toBeGreaterThanOrEqual(0);
    const closeTimer = setSpy.mock.results[closeCall]?.value;

    view.unmount();
    expect(clearSpy.mock.calls.map((call) => call[0])).toContain(closeTimer);
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a stale collapsed flyout when another in-app control changes route', async () => {
    const user = userEvent.setup();
    const view = renderWithProviders(<AppShell />, {
      capabilities: ['all'],
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_platform',
        },
        scope: {
          global: { id: 'platform', label: 'Platform', rank: 1 },
        },
      },
    });

    await user.click(screen.getByRole('button', { name: 'Operate' }));
    expect(screen.getByText('Route plans')).toBeInTheDocument();

    routerMocks.pathname = '/platform/users';
    routerMocks.search = '?organization_id=org_handoff';
    view.rerender(<AppShell />);

    expect(screen.queryByText('Route plans')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Platform' })).toHaveClass('is-active');
  });

  it('keeps API request intake reachable from visible External Intake navigation', async () => {
    const user = userEvent.setup();
    const router = createShellRouter();
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(true);
    renderWithProviders(<RouterProvider router={router} />, {
      capabilities: ['all'],
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_platform',
        },
        scope: {
          global: { id: 'platform', label: 'Platform', rank: 1 },
        },
      },
    });

    await user.click(await screen.findByRole('button', { name: 'External Intake' }));
    await user.click(await screen.findByRole('link', { name: 'API request intake' }));

    expect(await screen.findByRole('heading', { name: 'API request intake workspace' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/insights/api-gateway');
  });
});
