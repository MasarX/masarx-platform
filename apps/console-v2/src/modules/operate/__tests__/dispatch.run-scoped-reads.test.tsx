import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DispatchModule } from '@/modules/operate/dispatch';
import * as ds from '@/lib/data-source';
import { installDispatchLifecycleMocks } from './dispatch.lifecycle.fixtures';

const realList = ds.ui_list_resource_v1;
const realComplete = ds.ui_list_resource_complete;

async function seedStops() {
  return (await realComplete<Record<string, string>>('route_stops')).rows;
}

async function boardReady() {
  await waitFor(() => expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0));
}

function runRow(name: RegExp) {
  const row = Array.from(document.querySelectorAll<HTMLElement>('.run-row')).find((el) =>
    name.test(el.textContent ?? ''),
  );
  expect(row).toBeDefined();
  return row!;
}

describe('Dispatch reads only what the open run needs', () => {
  installDispatchLifecycleMocks();

  it('never reads the full stop, shipment or basket item lists, nor every task', async () => {
    const reads: Array<[string, unknown]> = [];
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      reads.push([resource, opts?.filter]);
      return realComplete(resource, opts);
    });
    vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      reads.push([resource, opts?.filter]);
      return realList(resource, opts);
    });

    const { queryClient } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await boardReady();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    const large = ['route_stops', 'shipments', 'basket_items', 'tasks'];
    expect(reads.filter(([resource, filter]) => large.includes(resource) && !filter)).toEqual([]);
    const runIds = new Set(
      reads
        .filter(([resource]) => resource === 'route_stops')
        .map(([, filter]) => (filter as Record<string, unknown>).route_run_id),
    );
    expect(runIds.size).toBe(1);
  });

  it('shows the progress of other runs from the counts of the run directory', async () => {
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource === 'route_runs') {
        return { ...result, rows: result.rows.map((row) => ({ ...row, status: 'planned', metadata: {} })) };
      }
      if (resource !== 'route_run_directory') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          row.id === 'run_2842'
            ? {
                ...row,
                run_display_id: 'RUN-COUNTED',
                stop_count: 9,
                loaded_stop_count: 4,
                closed_stop_count: 4,
              }
            : row.id === 'run_2843'
              ? { ...row, run_display_id: 'RUN-HIDDEN', stop_count: 7, loaded_stop_count: null }
              : row,
        ),
      };
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await boardReady();

    expect(runRow(/RUN-COUNTED/)).toHaveTextContent(/4\D+9/);
    expect(runRow(/RUN-HIDDEN/).querySelector('.run-progress')).toBeNull();
    expect(runRow(/RUN-HIDDEN/)).toHaveTextContent('7 stops');
  });

  it('keeps stops ticked on one run while a run that cannot take them is open', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource !== 'route_runs') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          row.id === 'run_2842' ? { ...row, organization_id: 'org_other_tenant' } : row,
        ),
      };
    });
    const { queryClient } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    await boardReady();

    await user.click(document.querySelector<HTMLInputElement>('.dnd-stop input[type="checkbox"]')!);
    expect(await screen.findByRole('button', { name: /Move stops · 1/i })).toBeInTheDocument();
    const firstRunStop = document.querySelector('.dnd-stop')!.textContent;

    await user.click(runRow(/2842/).querySelector<HTMLElement>('.run-row__select-btn')!);
    await boardReady();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(document.querySelector('.dnd-stop')!.textContent).not.toBe(firstRunStop);
    expect(screen.getByRole('button', { name: /Move stops · 1/i })).toBeInTheDocument();
  });

  it.each(['id', 'shipment_id'] as const)('opens the run of a linked stop by its %s', async (key) => {
    const target = (await seedStops()).find((stop) => stop.route_run_id === 'run_2843')!;
    window.history.pushState(null, '', `/operate/dispatch?route_stop=${target[key]}`);

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      const ticked = document.querySelector<HTMLInputElement>('.dnd-stop input[type="checkbox"]:checked');
      expect(ticked).not.toBeNull();
    });
    expect(
      within(document.querySelector<HTMLElement>('.run-row.is-active')!).getByText(/2843/),
    ).toBeInTheDocument();
  });
});
