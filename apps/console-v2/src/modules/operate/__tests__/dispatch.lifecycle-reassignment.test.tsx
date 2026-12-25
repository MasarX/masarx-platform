import { describe, it, expect, vi } from 'vitest';
import {
  installDispatchLifecycleMocks,
  expectInvalidatedResource,
  expectInvalidatedCompleteResource,
} from './dispatch.lifecycle.fixtures';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { DispatchModule } from '@/modules/operate/dispatch';
import userEvent from '@testing-library/user-event';
import * as ds from '@/lib/data-source';

describe('DispatchModule lifecycle wiring', () => {
  installDispatchLifecycleMocks();

  it('bulk reassigns selected stops through ui_execute_route_stop_reassign_v1', async () => {
    const user = userEvent.setup();
    let targetRunId = '';
    let reassignedStopIds: string[] = [];
    const realComplete = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource !== 'route_stops') return realComplete(resource, opts);
      const result = await realComplete(resource);
      const runId = opts?.filter?.route_run_id;
      const rows = result.rows
        .map((row) =>
          reassignedStopIds.includes(String(row.id)) ? { ...row, route_run_id: targetRunId } : row,
        )
        .filter((row) => !runId || row.route_run_id === runId);
      return { ...result, rows, total: rows.length };
    });
    const reassignSpy = vi
      .spyOn(ds, 'ui_execute_route_stop_reassign_v1')
      .mockImplementation(async (stopIds, target) => {
        reassignedStopIds = stopIds;
        return {
          ok: true,
          count: stopIds.length,
          target,
          assignment_status: 'reassigned',
          target_route_run_id: targetRunId,
        };
      });

    const { queryClient } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
      expect(queryClient.isFetching()).toBe(0);
    });

    const firstStop = document.querySelector('.dnd-stop') as HTMLElement;
    const firstStopText = (firstStop.textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(firstStopText.length).toBeGreaterThan(0);
    const checkbox = firstStop.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    await user.click(checkbox);

    const moveStops = await screen.findByRole('button', { name: /Move stops · 1/i });
    await waitFor(() => expect(moveStops).not.toBeDisabled());
    await user.click(moveStops);

    const panel = within(await screen.findByTestId('dispatch-move-panel'));
    const targetRuns = panel.getAllByRole('radio') as HTMLInputElement[];
    expect(targetRuns.length).toBeGreaterThan(1);
    targetRunId = targetRuns[1]!.value;
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(targetRuns[1]!);
    expect(targetRuns[1]).toBeChecked();
    await user.click(panel.getByRole('button', { name: /^Move 1 stop$/i }));

    await waitFor(() => {
      expect(reassignSpy).toHaveBeenCalledTimes(1);
    });
    const [stopIds, target] = reassignSpy.mock.calls[0] as [
      string[],
      { target_route_run_id?: string; driver_user_id?: string; vehicle_id?: string },
    ];
    expect(stopIds).toHaveLength(1);
    expect(stopIds[0]).toMatch(/^rs_/);
    expect(target.target_route_run_id).toBeUndefined();
    expect(target.driver_user_id).toEqual(expect.any(String));
    expect(target.driver_user_id?.length).toBeGreaterThan(0);
    await waitFor(() => {
      expectInvalidatedResource(invalidate, 'route_runs');
      expectInvalidatedResource(invalidate, 'route_stops');
      expectInvalidatedResource(invalidate, 'route_run_directory');
      expectInvalidatedResource(invalidate, 'route_stop_reassignment_events');
      expectInvalidatedResource(invalidate, 'tasks');
      expectInvalidatedCompleteResource(invalidate, 'route_runs');
      expectInvalidatedCompleteResource(invalidate, 'route_stops');
      expectInvalidatedCompleteResource(invalidate, 'route_run_directory');
      expectInvalidatedCompleteResource(invalidate, 'tasks');
    });
    await waitFor(() => {
      const visibleStops = Array.from(document.querySelectorAll('.dnd-stop')).map((row) =>
        (row.textContent ?? '').replace(/\s+/g, ' ').trim(),
      );
      expect(visibleStops.some((text) => text.includes(firstStopText))).toBe(true);
    });
  });

  it('blocks whole-route stop reassignment in favor of route takeover', async () => {
    const user = userEvent.setup();
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1');

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop input[type="checkbox"]').length).toBeGreaterThan(0);
    });

    const checkboxes = Array.from(
      document.querySelectorAll('.dnd-stop input[type="checkbox"]'),
    ) as HTMLInputElement[];
    for (const checkbox of checkboxes) {
      await user.click(checkbox);
    }

    const reassignButton = await screen.findByRole('button', { name: /Move stops/i });
    expect(reassignButton).toBeDisabled();
    expect(reassignButton).toHaveAttribute(
      'title',
      'At least one stop must stay on the run. To hand over the whole run, assign another driver.',
    );
    expect(reassignSpy).not.toHaveBeenCalled();
  });

  it('moves selected stops to the run the panel suggests', async () => {
    const user = userEvent.setup();
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1').mockResolvedValue({
      ok: true,
      count: 1,
      items: [{ target_route_run_id: 'rr_split_target' }],
      assignment_status: 'reassigned',
    } as never);

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
    });

    const firstStop = document.querySelector('.dnd-stop') as HTMLElement;
    const checkbox = firstStop.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await user.click(checkbox);

    const moveSelected = await screen.findByRole('button', { name: /^Move 1 stop$/i });
    await waitFor(() => expect(moveSelected).not.toBeDisabled());
    await user.click(moveSelected);

    await waitFor(() => {
      expect(reassignSpy).toHaveBeenCalledTimes(1);
    });
    const [, target] = reassignSpy.mock.calls[0] as [
      string[],
      { target_route_run_id?: string; driver_user_id?: string; partner_id?: string },
    ];
    expect(target.target_route_run_id).toBeUndefined();
    expect(target.driver_user_id || target.partner_id).toEqual(expect.any(String));
  });

  it('suggests a run that is not finished, and none when every run is', async () => {
    const user = userEvent.setup();
    const realComplete = ds.ui_list_resource_complete;
    let firstTargetId = '';
    let finishAll = false;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource !== 'route_runs') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          finishAll || row.id === firstTargetId ? { ...row, status: 'completed' } : row,
        ),
      };
    });
    const openPanel = async () => {
      const view = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
        expect(view.queryClient.isFetching()).toBe(0);
      });
      await user.click(document.querySelector('.dnd-stop input[type="checkbox"]')!);
      const panel = within(await screen.findByTestId('dispatch-move-panel'));
      return { view, panel, radios: panel.getAllByRole('radio') as HTMLInputElement[] };
    };

    const first = await openPanel();
    firstTargetId = first.radios.find((radio) => radio.checked)!.value;
    first.view.unmount();

    const second = await openPanel();
    expect(second.radios.find((radio) => radio.value === firstTargetId)).not.toBeChecked();
    expect(second.radios.filter((radio) => radio.checked)).toHaveLength(1);
    second.view.unmount();

    finishAll = true;
    const third = await openPanel();
    expect(third.radios.some((radio) => radio.checked)).toBe(false);
    expect(third.panel.getByTestId('dispatch-move-submit')).toBeDisabled();
  });

  it('moves selected stops from Move here on a run row', async () => {
    const user = userEvent.setup();
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1').mockResolvedValue({
      ok: true,
      count: 1,
      items: [{ target_route_run_id: 'rr_split_target' }],
      assignment_status: 'reassigned',
    } as never);

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
    });

    const firstStop = document.querySelector('.dnd-stop') as HTMLElement;
    const checkbox = firstStop.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await user.click(checkbox);

    const moveButtons = await screen.findAllByRole('button', { name: /^Move here$/i });
    expect(moveButtons.length).toBeGreaterThan(0);
    await user.click(moveButtons[0]!);

    await waitFor(() => {
      expect(reassignSpy).toHaveBeenCalledTimes(1);
    });
    const [, target] = reassignSpy.mock.calls[0] as [
      string[],
      { target_route_run_id?: string; driver_user_id?: string; partner_id?: string },
    ];
    expect(target.target_route_run_id).toBeUndefined();
    expect(target.driver_user_id || target.partner_id).toEqual(expect.any(String));
  });

  it('clicking an eligible target run row moves selected stops', async () => {
    const user = userEvent.setup();
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1').mockResolvedValue({
      ok: true,
      count: 1,
      items: [{ target_route_run_id: 'rr_split_target' }],
      assignment_status: 'reassigned',
    } as never);

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelectorAll('.dnd-stop').length).toBeGreaterThan(0);
    });

    const firstStop = document.querySelector('.dnd-stop') as HTMLElement;
    const checkbox = firstStop.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await user.click(checkbox);

    const targetRow = Array.from(document.querySelectorAll('.run-row')).find((row) =>
      (row.textContent ?? '').includes('Move here'),
    ) as HTMLElement | undefined;
    expect(targetRow).toBeTruthy();
    await user.click(targetRow!);

    await waitFor(() => {
      expect(reassignSpy).toHaveBeenCalledTimes(1);
    });
  });
});
