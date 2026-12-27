// route-plans.test.tsx — covers CLAIM-B route plans hardening.
//
// Targets:
//   1. Module mounts and the registry-driven DataTable renders rows.
//   2. Header `New plan` is gated by `route_plans.write`; Validate constraints is read-scoped.
//   3. Row click opens a drawer with the lifecycle stepper and the validate panel.
//   4. SLA breach indicator renders for stale published plans (regression guard).
//   5. Bulk action bar exposes Solve/Freeze/Publish/Apply (4 lifecycle actions).
//   6. Decision-trail row action uses the universal drawer spec (no navigation).
//
// Tests mount the live `RoutePlansModule` via `renderWithProviders`, exercising
// the seam (queries.ts → api.ts → data-source.ts) end-to-end.

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { RoutePlansModule } from '@/modules/operate/route-plans';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';
import * as supabase from '@/lib/supabase';
import { routePlanningListResource } from './__tests__/route-plans.fixtures';

const LIST_RESOURCE = ds.ui_list_resource_v1;
const LIST_SPY = vi.spyOn(ds, 'ui_list_resource_v1');
const SOLVE_SPY = vi.spyOn(ds, 'ui_solve_route_plan_v1');

beforeEach(() => {
  vi.spyOn(supabase, 'rpc').mockResolvedValue([]);
  LIST_SPY.mockClear();
  LIST_SPY.mockImplementation((key, opts) => routePlanningListResource(key, opts, LIST_RESOURCE));
  SOLVE_SPY.mockClear();
  SOLVE_SPY.mockResolvedValue({ ok: true, plan_id: 'rpl_fixture_alpha', status: 'solved' });
});

describe('RoutePlansModule', () => {
  it('shows denied state without issuing protected route planning reads', async () => {
    const listSpy = vi.spyOn(api, 'ui_list_resource_v1');
    const settingsSpy = vi.spyOn(api, 'resolveSettings');

    try {
      renderWithProviders(<RoutePlansModule />, { capabilities: [] });

      expect(await screen.findByText(/You do not have permission to view route plans/i)).toBeInTheDocument();
      await waitFor(() => {
        const resources = listSpy.mock.calls.map(([resource]) => resource);
        expect(resources).not.toContain('route_plans');
        expect(resources).not.toContain('route_plan_directory');
        expect(resources).not.toContain('hubs');
        expect(resources).not.toContain('route_runs');
        expect(resources).not.toContain('route_stops');
        expect(resources).not.toContain('wave_catalog');
        expect(settingsSpy).not.toHaveBeenCalled();
      });
    } finally {
      listSpy.mockRestore();
      settingsSpy.mockRestore();
    }
  });

  it('mounts the page header and registry-driven table with rows', async () => {
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
  });

  it('keeps read-only validation available while disabling `New plan` without route_plans.write', async () => {
    renderWithProviders(<RoutePlansModule />, { capabilities: ['route_plans.read'] });
    // Wait for the action bar — confirms canonical route_plan_thresholds
    // has resolved past the page-level policy-not-seeded guard.
    const newBtn = await screen.findByRole('button', { name: /New plan/ });
    const validateBtn = screen.getByRole('button', { name: /Validate constraints/ });
    expect(newBtn).toBeDisabled();
    expect(validateBtn).not.toBeDisabled();
    // CapabilityLock chip surfaces the missing capability for the operator.
    expect(screen.getAllByText(/Route plan update permission required/i).length).toBeGreaterThan(0);
  });

  it('opens the lifecycle stepper drawer when a row is clicked', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
    await user.click(document.querySelector('.dt__table tbody tr') as Element);
    await waitFor(() => {
      expect(document.querySelector('.drawer')).not.toBeNull();
    });
    // Six stage labels render (Draft / Solved / Frozen / Published / Applied / Executing).
    expect(document.body.textContent).toMatch(/Draft/);
    expect(document.body.textContent).toMatch(/Solved/);
    expect(document.body.textContent).toMatch(/Frozen/);
    expect(document.body.textContent).toMatch(/Published/);
    expect(document.body.textContent).toMatch(/Applied/);
    expect(document.body.textContent).toMatch(/Executing/);
    // The validate-constraints panel idle state shows the run trigger.
    expect(document.body.textContent).toMatch(/Run validation/);
  });

  it('shows geocoded route stops on the plan drawer map', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
    await user.click(document.querySelector('.dt__table tbody tr') as Element);
    const map = await screen.findByTestId('route-plan-stop-map');
    expect(map.querySelector('.maplibre-backdrop')).toHaveAttribute('data-policy-status', 'approved');
    expect(within(map).getByRole('application', { name: 'Route plan stop map' })).toBeInTheDocument();
    expect(map.textContent).toMatch(/OpenStreetMap contributors/);
  });

  it('drawer footer surfaces Solve / Freeze / Rebalance / Publish / Apply', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
    await user.click(document.querySelector('.dt__table tbody tr') as Element);
    await waitFor(() => {
      expect(document.querySelector('.drawer__footer')).not.toBeNull();
    });
    const footer = document.querySelector('.drawer__footer')!;
    expect(footer.textContent).toMatch(/Solve/);
    expect(footer.textContent).toMatch(/Freeze/);
    expect(footer.textContent).toMatch(/Rebalance/);
    expect(footer.textContent).toMatch(/Publish/);
    expect(footer.textContent).toMatch(/Apply/);
  });

  it('opens the new-plan modal with hub + wave + date controls when authorized', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    // Wait for canonical route_plan_thresholds resolution past the
    // page-level policy-not-seeded guard before clicking the action button.
    const newBtn = await screen.findByRole('button', { name: /New plan/ });
    await user.click(newBtn);
    await waitFor(() => {
      // Both pickers and the date input should be present.
      expect(screen.getByLabelText('Pick hub')).toBeInTheDocument();
      expect(screen.getByLabelText('Pick wave')).toBeInTheDocument();
      expect(screen.getByLabelText('Plan date')).toBeInTheDocument();
    });
  });

  it('selects every due shipment for the new plan at once', async () => {
    const user = userEvent.setup();
    vi.spyOn(supabase, 'rpc').mockResolvedValue(
      ['a', 'b'].map((id, index) => ({
        shipment_id: `shp_test_${id}`,
        client_id: 'client_test',
        tracking_number: `TEST-${id}`,
        sequence_order: index + 1,
      })),
    );
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await user.click(await screen.findByRole('button', { name: /New plan/ }));
    const all = await screen.findByRole('checkbox', { name: 'Select all shipments' });
    await user.click(all);
    expect(all).toBeChecked();
    expect(screen.getByText('Shipments to plan (2 selected)')).toBeInTheDocument();
    await user.click(all);
    expect(screen.getByText('Shipments to plan (0 selected)')).toBeInTheDocument();
  });

  it('bulk action bar exposes the 4 lifecycle actions when rows are selected', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
    const checkbox = screen.getAllByLabelText('Select row')[0];
    expect(checkbox).toBeDefined();
    await user.click(checkbox!);
    await waitFor(() => {
      expect(document.querySelector('.dt-bulkbar')).not.toBeNull();
    });
    const bar = document.querySelector('.dt-bulkbar')!;
    expect(bar.textContent).toMatch(/Solve sequence/);
    expect(bar.textContent).toMatch(/Freeze/);
    expect(bar.textContent).toMatch(/Publish/);
    expect(bar.textContent).toMatch(/Apply/);
  });

  it('Solve action calls the mutation hook (cache-invalidation path)', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
    });
    // Open the row drawer.
    await user.click(document.querySelector('.dt__table tbody tr') as Element);
    await waitFor(() => {
      expect(document.querySelector('.drawer__footer')).not.toBeNull();
    });
    const solveBtn = Array.from(document.querySelectorAll('.drawer__footer button')).find((b) =>
      b.textContent?.includes('Solve'),
    );
    expect(solveBtn).toBeDefined();
    // Spy on the canonical query key invalidation.
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(solveBtn as Element);
    await waitFor(() => {
      expect(SOLVE_SPY).toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalled();
    });
  });

  it('stays in loading without flashing threshold error while route_plan_thresholds is pending (#2076)', async () => {
    const originalResolve = api.resolveSettings;
    let releaseSettings!: () => void;
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    let plansSettled = false;

    LIST_SPY.mockImplementation(async (key, opts) => {
      const res = await routePlanningListResource(key, opts, LIST_RESOURCE);
      if (key === 'route_plans') {
        plansSettled = true;
      }
      return res;
    });
    const settingsSpy = vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) => {
      if (category === 'route_plan_thresholds') {
        await settingsGate;
      }
      return originalResolve(category, scope);
    });

    try {
      const { queryClient } = renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });

      await waitFor(() => {
        expect(plansSettled).toBe(true);
        expect(queryClient.isFetching({ queryKey: ['list', 'route_plans'] })).toBe(0);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(document.querySelector('.state--loading')).not.toBeNull();
      expect(document.querySelector('.state--error')).toBeNull();
      expect(screen.queryByText(/Route-plan thresholds are not configured/i)).toBeNull();

      releaseSettings();
      await waitFor(() => {
        expect(document.querySelector('.state--loading')).toBeNull();
        expect(screen.getByRole('button', { name: /New plan/ })).toBeInTheDocument();
        expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
      });
    } finally {
      releaseSettings();
      settingsSpy.mockRestore();
    }
  });

  it('still shows the loud threshold error when route_plan_thresholds resolves without fail_count_warn (#2076)', async () => {
    const originalResolve = api.resolveSettings;
    const settingsSpy = vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) => {
      const res = await originalResolve(category, scope);
      if (category === 'route_plan_thresholds') {
        return { ...res, value: {} };
      }
      return res;
    });

    try {
      renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
      expect(
        await screen.findByText(/Route-plan thresholds are not configured/i),
      ).toBeInTheDocument();
      expect(document.querySelector('.state--error')).not.toBeNull();
    } finally {
      settingsSpy.mockRestore();
    }
  });
});

describe('Route plan steps and lists', () => {
  async function openPlan(index: number) {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await waitFor(() => expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(index));
    await user.click(document.querySelectorAll('.dt__table tbody tr')[index] as Element);
    await waitFor(() => expect(document.querySelector('.drawer__footer')).not.toBeNull());
    return user;
  }

  it.each([
    [0, 'Solve', 'Step 1 of 6: Draft. Next: Solve.'],
    [1, 'Freeze', 'Step 2 of 6: Solved. Next: Freeze.'],
  ])('offers only the next step as the filled button (plan %i: %s)', async (index, label, sentence) => {
    await openPlan(index);
    const filled = [...document.querySelectorAll('.drawer__footer .btn--primary')];
    expect(filled.map((button) => button.textContent)).toEqual([label]);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(document.querySelectorAll('.plan-actions__more button')).toHaveLength(3);
  });

  it('shows the result of every check and lets it run again', async () => {
    const validate = vi.spyOn(ds, 'route_plan_validate_constraints_v1').mockResolvedValue({
      items: [
        { name: 'Vehicle type fit', status: 'pass', passed: 5, failed: 0 },
        { name: 'Hub cutoff', status: 'warn', passed: 4, failed: 1, detail: 'Run 3 returns late' },
      ],
      fail_count: 1,
    } as never);
    const user = await openPlan(0);
    await user.click(screen.getByRole('button', { name: 'Run validation' }));
    const checks = screen.getByRole('region', { name: 'Validate constraints' });
    const rows = await within(checks).findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(/Pass.*Vehicle type fit.*5 pass · 0 fail/);
    expect(rows[1]).toHaveTextContent(/Warn.*Hub cutoff.*Run 3 returns late.*4 pass · 1 fail/);
    await user.click(within(checks).getByRole('button', { name: 'Run again' }));
    await waitFor(() => expect(validate).toHaveBeenCalledTimes(2));
  });

  it('list tabs count and filter the plans', async () => {
    const user = userEvent.setup();
    renderWithProviders(<RoutePlansModule />, { capabilities: ['all'] });
    await user.click(await screen.findByRole('tab', { name: 'Applied 0' }));
    expect(document.querySelectorAll('.dt__table tbody tr')).toHaveLength(0);
    await user.click(screen.getByRole('tab', { name: 'Open 2' }));
    expect(document.querySelectorAll('.dt__table tbody tr')).toHaveLength(2);
  });
});
