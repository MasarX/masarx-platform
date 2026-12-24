// dispatch.test.tsx — covers CLAIM-B Dispatch Canvas hardening.
//
// Targets:
//   1. Module mounts with the 3-pane layout and KPI strip.
//   2. `Check load` and `Confirm departure` use backend-aligned gates.
//   3. `Move stops` is disabled when no stops are selected and enabled (with
//      capability) when one or more are.
//   4. Selecting a stop and pressing `Move stops` opens the target-run panel.
//   5. Rules and history shows the route_assignment_policy LadderViz rows.
//   6. Limits shows the cash on the run against its resolved limit.

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Profiler } from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DispatchModule, routeRunAssignTargetForDriver, routeStopDeliveryOption } from '@/modules/operate/dispatch';
import { en } from '@/lib/seed-raw/i18n/en';
import { ar } from '@/lib/seed-raw/i18n/ar';
import * as api from '@/lib/api';
import { ui_get_resource_v1, ui_list_resource_complete } from '@/lib/data-source';
import { qk } from '@/lib/queries';

function loadActions(container: HTMLElement) {
  return within(container.querySelector<HTMLElement>('.dispatch-load-bar')!);
}

function runActions() {
  return within(document.querySelector<HTMLElement>('.dispatch-run-head__actions')!);
}

beforeEach(() => {
  window.history.pushState(null, '', '/operate/dispatch');
});

afterEach(() => {
  document.body.style.pointerEvents = '';
  window.history.pushState(null, '', '/operate/dispatch');
});

describe('DispatchModule', () => {
  it('sends the selected tenant and the active vehicle with the driver assignment', () => {
    expect(routeRunAssignTargetForDriver({ id: 'test-driver', vehicle_id: 'test-vehicle' }, 'test-tenant'))
      .toEqual({ driver_user_id: 'test-driver', vehicle_id: 'test-vehicle', organization_id: 'test-tenant' });
    expect(routeRunAssignTargetForDriver({ id: 'test-driver', vehicle_id: null }, 'test-tenant'))
      .toEqual({ driver_user_id: 'test-driver', organization_id: 'test-tenant' });
  });

  it('mounts with the page header and KPI strip', async () => {
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelectorAll('.kpi').length).toBeGreaterThan(0);
    });
  });

  it('renders the 3-pane Dispatch canvas (runs / stops / insight rail)', async () => {
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.pane').length).toBe(3);
    });
    expect(document.querySelectorAll('.run-row').length).toBeGreaterThan(0);
  });

  it('renders a backend-backed active run stop map with the approved open map policy', async () => {
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    const map = await screen.findByTestId('dispatch-active-run-map');
    await waitFor(() => {
      expect(map.querySelector('.maplibre-backdrop')).toHaveAttribute('data-policy-status', 'approved');
    });
    expect(within(map).getByRole('application', { name: 'Map of stops on this run' })).toBeInTheDocument();
    expect(map.textContent).toMatch(/OpenStreetMap contributors/);
  });

  it('focuses a route stop from the route_stop query parameter', async () => {
    window.history.pushState(null, '', '/operate/dispatch?route_stop=rs_44000');
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelector('.dnd-stop.is-selected')?.textContent ?? '').toMatch(/SHP-9381201|9381201/);
    });
  });

  it('allows dispatch reads but disables route execution writes for read-only operators', async () => {
    const user = userEvent.setup();
    const reconcileSpy = vi.spyOn(api, 'route_run_scan_out_reconciliation_v1');
    try {
      const { container } = renderWithProviders(<DispatchModule />, { capabilities: ['routes.read'] });
      await waitFor(() => {
        expect(container.querySelector('.run-row.is-active')).not.toBeNull();
      });
      const actions = loadActions(container);
      const reconcile = actions.getByRole('button', { name: /Check load/ });
      const confirm = actions.getByRole('button', { name: /Confirm departure/ });
      const assignDriver = runActions().getByRole('button', { name: /Assign driver/i });
      const reassign = runActions().getByRole('button', { name: /Move stops/ });

      expect(reconcile).toBeDisabled();
      expect(confirm).toBeDisabled();
      expect(assignDriver).toBeDisabled();
      expect(reassign).toBeDisabled();
      expect(screen.getAllByText(/Route update permission required/i).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Task completion permission required/i).length).toBeGreaterThan(0);

      await user.click(reconcile);
      expect(reconcileSpy).not.toHaveBeenCalled();
    } finally {
      reconcileSpy.mockRestore();
    }
  });

  it('disables `Confirm departure` when routes.write exists without tasks.complete', async () => {
    const { container } = renderWithProviders(<DispatchModule />, { capabilities: ['routes.read', 'routes.write'] });
    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });
    const actions = loadActions(container);
    const reconcile = actions.getByRole('button', { name: /Check load/ });
    const confirm = actions.getByRole('button', { name: /Confirm departure/ });
    expect(reconcile).not.toBeDisabled();
    expect(confirm).toBeDisabled();
    expect(screen.getAllByText(/Task completion permission required/i).length).toBeGreaterThan(0);
  });

  it('disables `Confirm departure` when tasks.complete exists without routes.write', async () => {
    const { container } = renderWithProviders(<DispatchModule />, { capabilities: ['routes.read', 'tasks.complete'] });
    await waitFor(() => {
      expect(container.querySelector('.run-row.is-active')).not.toBeNull();
    });
    const confirm = loadActions(container).getByRole('button', { name: /Confirm departure/ });
    expect(confirm).toBeDisabled();
    expect(screen.getAllByText(/Route update permission required/i).length).toBeGreaterThan(0);
  });

  it('invalidates dispatch projections after scan-out reconciliation', async () => {
    const user = userEvent.setup();
    const reconcileSpy = vi
      .spyOn(api, 'route_run_scan_out_reconciliation_v1')
      .mockResolvedValue({
        ok: true,
        expected: 3,
        scanned: 3,
        discrepancies: [],
        run_id: 'rr_test',
      });
    try {
      const { container, queryClient } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(document.querySelector('.run-row.is-active')).not.toBeNull();
      });
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await user.click(loadActions(container).getByRole('button', { name: /Check load/ }));
      await waitFor(() => {
        const calls = invalidate.mock.calls.map(([arg]) => JSON.stringify(arg));
        expect(calls.some((call) => call.includes('"route_runs"'))).toBe(true);
        expect(calls.some((call) => call.includes('"route_stops"'))).toBe(true);
        expect(calls.some((call) => call.includes('"route_run_directory"'))).toBe(true);
      });
    } finally {
      reconcileSpy.mockRestore();
    }
  });

  it('Refresh refetches the dispatch route resources', async () => {
    const user = userEvent.setup();
    const listSpy = vi.spyOn(api, 'ui_list_resource_complete');
    try {
      const { container } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(document.querySelector('.run-row')).not.toBeNull();
      });
      const runsHeader = container.querySelector('#dispatch-pane-runs-title')!.closest<HTMLElement>('.pane__header')!;
      const refresh = within(runsHeader).getByRole('button', { name: /^Refresh$/i });
      await waitFor(() => {
        expect(refresh).not.toBeDisabled();
      });

      listSpy.mockClear();
      await user.click(refresh);

      await waitFor(() => {
        const resources = listSpy.mock.calls.map(([resource]) => resource);
        expect(resources).toEqual(expect.arrayContaining([
          'route_runs',
          'route_stops',
          'route_run_directory',
          'route_run_assignments',
          'route_run_assignment_events',
        ]));
      });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('builds vehicle scanner matches from backend vehicle_directory reads and refetches the selected drawer', async () => {
    const user = userEvent.setup();
    const listVehicle = {
      id: 'veh_van_118',
      organization_id: 'org_rashed',
      plate_number: 'BACKEND-VHL-001',
      plate: 'BACKEND-VHL-001',
      code: 'BACKEND-VHL-CODE',
      status: 'available',
      vehicle_type_label: 'List-only vehicle type',
    };
    const detailVehicle = {
      ...listVehicle,
      plate_number: 'BACKEND-VHL-DETAIL',
      vehicle_type_label: 'Backend detail refrigerated van',
    };
    const listSpy = vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'vehicle_directory') {
        return { rows: [listVehicle], total: 1, page: 0, page_size: 100 };
      }
      return ui_list_resource_complete(resource, opts);
    });
    const getSpy = vi.spyOn(api, 'ui_get_resource_v1').mockImplementation(async (resource: string, id: string) => {
      if (resource === 'vehicle_directory' && id === 'veh_van_118') return detailVehicle;
      return ui_get_resource_v1(resource, id);
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      const scannerPanel = within(await screen.findByTestId('ops-scanner-panel'));
      const scanner = scannerPanel.getByTestId('ops-scanner-input');
      await waitFor(() => {
        expect(listSpy.mock.calls.some(([resource]) => resource === 'vehicle_directory')).toBe(true);
      });

      await user.type(scanner, 'BACKEND-VHL-001');
      const match = await waitFor(() => {
        const result = scannerPanel.getByTestId('ops-scanner-match');
        expect(result).toHaveTextContent('Vehicle');
        return result;
      });
      await user.click(within(match).getByRole('button', { name: /Open Vehicle context BACKEND-VHL-001/i }));

      const drawer = await screen.findByTestId('dispatch-vehicle-context-drawer');
      await waitFor(() => {
        expect(within(drawer).getByText('BACKEND-VHL-DETAIL')).toBeInTheDocument();
      });
      expect(within(drawer).getByText('Backend detail refrigerated van')).toBeInTheDocument();
      expect(getSpy).toHaveBeenCalledWith('vehicle_directory', 'veh_van_118');
    } finally {
      listSpy.mockRestore();
      getSpy.mockRestore();
    }
  });

  it('builds basket scanner matches from backend basket reads and refetches the selected drawer', async () => {
    const user = userEvent.setup();
    const listBasket = {
      id: 'bsk_ruh_north_001',
      organization_id: 'org_rashed',
      basket_type: 'zone_based',
      state: 'forming',
      current_count: 0,
      capacity_count: 25,
      barcode: 'BASKET-BACKEND-SCAN',
      code: 'BASKET-BACKEND-CODE',
      label: 'Backend list basket',
    };
    const detailBasket = {
      ...listBasket,
      state: 'ready',
      current_count: 4,
      capacity_count: 40,
      label: 'Backend detail basket',
    };
    const listSpy = vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'baskets') {
        return { rows: [listBasket], total: 1, page: 0, page_size: 100 };
      }
      return ui_list_resource_complete(resource, opts);
    });
    const getSpy = vi.spyOn(api, 'ui_get_resource_v1').mockImplementation(async (resource: string, id: string) => {
      if (resource === 'baskets' && id === 'bsk_ruh_north_001') return detailBasket;
      return ui_get_resource_v1(resource, id);
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      const scannerPanel = within(await screen.findByTestId('ops-scanner-panel'));
      const scanner = scannerPanel.getByTestId('ops-scanner-input');
      await waitFor(() => {
        expect(listSpy.mock.calls.some(([resource]) => resource === 'baskets')).toBe(true);
      });

      await user.type(scanner, 'BASKET-BACKEND-SCAN');
      const match = await waitFor(() => {
        const result = scannerPanel.getByTestId('ops-scanner-match');
        expect(result).toHaveTextContent('Basket');
        return result;
      });
      await user.click(within(match).getByRole('button', { name: /Open Basket context Backend list basket/i }));

      const drawer = await screen.findByTestId('dispatch-basket-context-drawer');
      await waitFor(() => {
        expect(within(drawer).getByText('Backend detail basket')).toBeInTheDocument();
      });
      expect(within(drawer).getByText('4 / 40')).toBeInTheDocument();
      expect(getSpy).toHaveBeenCalledWith('baskets', 'bsk_ruh_north_001');
    } finally {
      listSpy.mockRestore();
      getSpy.mockRestore();
    }
  });

  it('disables Move stops until stops are selected', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
    });
    const reassignBtn = runActions().getByRole('button', { name: /Move stops/ });
    expect(reassignBtn).toBeDisabled();

    // Select one stop.
    const firstStopCheckbox = document.querySelector('.dnd-stop input[type="checkbox"]') as HTMLInputElement;
    expect(firstStopCheckbox).not.toBeNull();
    await user.click(firstStopCheckbox);
    await waitFor(() => {
      expect(runActions().getByRole('button', { name: /Move stops · 1/ })).not.toBeDisabled();
    });
  });

  it('opens the target-run panel with its search focused when Move stops is pressed', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
    });
    const checkbox = document.querySelector('.dnd-stop input[type="checkbox"]') as HTMLInputElement;
    await user.click(checkbox);
    await waitFor(() => {
      expect(runActions().getByRole('button', { name: /Move stops · 1/ })).not.toBeDisabled();
    });
    await user.click(runActions().getByRole('button', { name: /Move stops · 1/ }));
    const panel = within(await screen.findByTestId('dispatch-move-panel'));
    expect(panel.getByRole('searchbox', { name: 'Find a run' })).toHaveFocus();
    expect(panel.getAllByRole('radio').length).toBeGreaterThan(1);
    expect(panel.getByRole('button', { name: 'Move 1 stop' })).toBeEnabled();
  });

  it('Rules and history shows the operator-facing assignment rules with LadderViz, closed until asked for', async () => {
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Assignment rules/);
      expect(document.body.textContent).not.toMatch(/route_assignment_policy/);
      expect(document.body.textContent).not.toMatch(/route_stop_execute|driver_user_id|driver: usr/i);
    });
    // LadderViz renders steps with `.ladder__step` class.
    await waitFor(() => {
      expect(document.querySelectorAll('.ladder__step').length).toBeGreaterThan(0);
    });
    expect(screen.getByTestId('dispatch-rules-history')).not.toHaveAttribute('open');
  });

  it('shows the cash on the run against its limit', async () => {
    // The cash limit resolves from settings without exposing internal
    // setting keys in the operator UI.
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Cash carried/);
    });
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Cash limit set by/);
    });
    expect(document.body.textContent).not.toMatch(/static demo limit/);
    expect(document.body.textContent).not.toMatch(/no cod_float_policy SSOT yet/);
    expect(document.body.textContent).not.toMatch(/cod\.float\.max_per_driver/);
  });
});

const catalogLookup = (catalog: unknown) => (path: string, fallback?: string) => {
  const value = path.split('.').reduce<unknown>(
    (node, key) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined),
    catalog,
  );
  return typeof value === 'string' ? value : fallback ?? path;
};

describe('routeStopDeliveryOption', () => {
  it.each([
    { lang: 'en', catalog: en, branch: 'Branch pickup', reception: 'Safe place: reception', other: 'Safe place: other' },
    { lang: 'ar', catalog: ar, branch: 'استلام من الفرع', reception: 'مكان آمن: الاستقبال', other: 'مكان آمن: مكان آخر' },
  ])('labels the recipient delivery option on the stop ($lang)', ({ catalog, branch, reception, other }) => {
    const t = catalogLookup(catalog);
    const stop = (option: Record<string, unknown> | undefined) => ({ metadata: option ? { recipient_delivery_option: option } : {} });
    expect(routeStopDeliveryOption(stop(undefined), t)).toBeNull();
    expect(routeStopDeliveryOption(stop({ option: 'home_delivery' }), t)).toBeNull();
    expect(routeStopDeliveryOption(stop({ option: 'branch_pickup', branch_id: 'branch-1' }), t))
      .toEqual({ label: branch, tone: 'warn', instruction: null });
    expect(routeStopDeliveryOption(stop({ option: 'safe_place', place: 'reception', instruction: 'ignored' }), t))
      .toEqual({ label: reception, tone: 'info', instruction: null });
    expect(routeStopDeliveryOption(stop({ option: 'safe_place', place: 'other', instruction: ' Side gate ' }), t))
      .toEqual({ label: other, tone: 'info', instruction: 'Side gate' });
  });
});

// #689 — Dispatch must not show readiness, a restricted state or an enabled
// Refresh from a render where route_runs is in but route_stops is not.
describe('DispatchModule readiness (#689)', () => {
  it('waits for route_stops before showing the run ready, with no false restriction or Refresh flip', async () => {
    const user = userEvent.setup();
    let releaseStops!: () => void;
    const stopsHeld = new Promise<void>((resolve) => { releaseStops = resolve; });
    let releaseStopTasks!: () => void;
    const stopTasksHeld = new Promise<void>((resolve) => { releaseStopTasks = resolve; });
    const listSpy = vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'route_stops') await stopsHeld;
      if (resource === 'tasks' && opts?.filter?.resource_type === 'route_stop') await stopTasksHeld;
      return ui_list_resource_complete(resource, opts);
    });
    // One entry per React commit, read from the committed DOM.
    const commits: Array<{ ready: boolean; stopsShown: boolean; restricted: boolean; refresh: 'absent' | 'disabled' | 'enabled' }> = [];
    const recordCommit = () => {
      const refresh = document
        .querySelector('#dispatch-pane-runs-title')
        ?.closest('.pane__header')
        ?.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
      commits.push({
        ready: document.querySelector('.run-row.is-active') !== null,
        stopsShown: document.querySelector('.dnd-stop') !== null,
        restricted: /cannot see (its|their) details|stop details hidden/i.test(document.body.textContent ?? ''),
        refresh: !refresh ? 'absent' : refresh.disabled ? 'disabled' : 'enabled',
      });
    };
    try {
      const { container, queryClient } = renderWithProviders(
        <Profiler id="dispatch" onRender={recordCommit}><DispatchModule /></Profiler>,
        { capabilities: ['all'] },
      );
      const reconcile = () => screen.queryByRole('button', { name: /Check load/ });

      // Runs and the directory (with its stop counts) are in; stops are held.
      await waitFor(() => {
        expect(queryClient.getQueryState(qk.completeList('route_runs'))?.status).toBe('success');
        expect(queryClient.getQueryState(qk.completeList('route_run_directory'))?.status).toBe('success');
      });
      expect(commits.some((c) => c.ready || c.restricted || c.refresh !== 'absent')).toBe(false);
      expect(reconcile()).toBeNull();

      // Stops are in; the active-stop task reads are held.
      const beforeStops = commits.length;
      releaseStops();
      await waitFor(() => {
        expect(container.querySelector('.run-row.is-active')).not.toBeNull();
      });
      const afterStops = commits.slice(beforeStops);
      expect(afterStops.some((c) => c.ready)).toBe(true);
      expect(afterStops.filter((c) => c.ready).every((c) => c.stopsShown)).toBe(true);
      expect(commits.some((c) => c.restricted)).toBe(false);
      expect(commits.some((c) => c.refresh === 'enabled')).toBe(false);
      expect(reconcile()).toBeEnabled();

      // Active-stop task reads settle; only now may Refresh enable.
      releaseStopTasks();
      const runsHeader = container.querySelector('#dispatch-pane-runs-title')!.closest<HTMLElement>('.pane__header')!;
      const refresh = within(runsHeader).getByRole('button', { name: /^Refresh$/i });
      await waitFor(() => {
        expect(refresh).not.toBeDisabled();
      });
      expect(commits.some((c) => c.restricted)).toBe(false);

      listSpy.mockClear();
      await user.click(refresh);
      await waitFor(() => {
        const resources = listSpy.mock.calls.map(([resource]) => resource);
        expect(resources).toEqual(expect.arrayContaining(['route_runs', 'route_stops']));
      });
    } finally {
      releaseStops();
      releaseStopTasks();
      listSpy.mockRestore();
    }
  });
});
