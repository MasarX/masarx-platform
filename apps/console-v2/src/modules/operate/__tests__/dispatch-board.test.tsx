// The parts of the Dispatch board that carry their own logic: run search, map labels, the next step and row menu.
import { useState } from 'react';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ds from '@/lib/data-source';
import { renderWithProviders } from '@/test/render';
import { DispatchModule } from '../dispatch';
import { filterRunViews, type DispatchRunView, type DispatchStopView } from '../dispatch-model';
import { groupStopPoints } from '../dispatch-run-map';
import { StopActionsMenu, type DispatchStopAction } from '../dispatch-stop-actions';
import { nextStopAction } from '../dispatch-stops-pane';

const action = (
  key: DispatchStopAction['key'],
  extra: Partial<DispatchStopAction> = {},
): DispatchStopAction => ({
  key,
  label: key,
  iconName: 'check',
  capability: 'routes.read',
  disabled: false,
  run: vi.fn(),
  ...extra,
});

describe('run search and filters', () => {
  const view = (extra: Partial<DispatchRunView>) =>
    ({
      label: 'RUN-1',
      owner: 'Demo Driver',
      vehicle: 'RUH 1',
      partnerOwned: false,
      departed: false,
      statusTone: 'info',
      run: { id: '1', status: 'planned' },
      ...extra,
    }) as DispatchRunView;
  const views = [
    view({}),
    view({ label: 'RUN-2', owner: 'سائق تجريبي', vehicle: 'JED 2', departed: true }),
    view({ label: 'RUN-3', owner: 'Demo Partner', partnerOwned: true }),
  ];

  it('finds a run by number, driver or plate, in any letter case', () => {
    expect(filterRunViews(views, 'all', 'run-2').map((v) => v.label)).toEqual(['RUN-2']);
    expect(filterRunViews(views, 'all', ' demo driver ').map((v) => v.label)).toEqual(['RUN-1']);
    expect(filterRunViews(views, 'all', 'jed').map((v) => v.label)).toEqual(['RUN-2']);
    expect(filterRunViews(views, 'all', 'تجريبي').map((v) => v.label)).toEqual(['RUN-2']);
    expect(filterRunViews(views, 'all', 'nothing')).toEqual([]);
  });

  it('combines the filter with the search', () => {
    expect(filterRunViews(views, 'toDepart', '').map((v) => v.label)).toEqual(['RUN-1', 'RUN-3']);
    expect(filterRunViews(views, 'partner', 'run').map((v) => v.label)).toEqual(['RUN-3']);
  });
});

describe('groupStopPoints', () => {
  const point = (seq: number, lat: number, lng: number) => ({
    id: `s${seq}`,
    lat,
    lng,
    label: `SHP-${seq}`,
    badge: `#${seq}`,
  });

  it('shows one label with a count where labels would sit on top of each other', () => {
    const points = groupStopPoints(
      [point(1, 24.7, 46.7), point(2, 24.7, 46.7), point(3, 24.7001, 46.7001), point(4, 24.9, 46.9)],
      300,
      176,
      String,
    );
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ badge: '#1 +2', label: 'SHP-1, SHP-2, SHP-3' });
    expect(points[1]).toMatchObject({ badge: '#4', label: 'SHP-4' });
  });
});

describe('nextStopAction', () => {
  const actions = [action('close'), action('scan'), action('move')];
  const stop = (extra: Partial<DispatchStopView>) =>
    ({ loaded: false, result: null, ...extra }) as DispatchStopView;

  it('is the load scan before departure, closing after it, and nothing once the step is done', () => {
    expect(nextStopAction(stop({}), false, actions)?.key).toBe('scan');
    expect(nextStopAction(stop({ loaded: true }), false, actions)).toBeUndefined();
    expect(nextStopAction(stop({ loaded: true }), true, actions)?.key).toBe('close');
    expect(nextStopAction(stop({ loaded: true, result: 'delivered' }), true, actions)).toBeUndefined();
  });
});

describe('StopActionsMenu', () => {
  function Harness({ items }: { items: DispatchStopAction[] }) {
    const [actions] = useState(items);
    return <StopActionsMenu label="More actions" actions={actions} />;
  }

  it('is worked from the keyboard and gives focus back', async () => {
    const user = userEvent.setup();
    const items = [action('close'), action('move'), action('shipment')];
    renderWithProviders(<Harness items={items} />, { capabilities: ['routes.read'] });
    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const [first, second, last] = screen.getAllByRole('menuitem');
    expect(first).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(last).toHaveFocus();
    await user.keyboard('{Home}{ArrowDown}');
    expect(second).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}{End}{Enter}');
    expect(items[2]!.run).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps a blocked action focusable, says why, and does not run it', () => {
    const blocked = action('close', { disabled: true, reason: 'Confirm departure first' });
    const denied = action('move', { capability: 'routes.write' });
    renderWithProviders(<Harness items={[blocked, denied]} />, { capabilities: ['routes.read'] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    expect(items[0]).toHaveTextContent('Confirm departure first');
    expect(items[1]).toHaveTextContent(/permission required/i);
    for (const item of items) {
      expect(item).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(item);
    }
    expect(blocked.run).not.toHaveBeenCalled();
    expect(denied.run).not.toHaveBeenCalled();
  });
});

describe('moving one stop from its row menu', () => {
  beforeEach(() => window.history.pushState(null, '', '/operate/dispatch'));
  afterEach(() => vi.restoreAllMocks());

  it('gives focus back to the button that opened the panel', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
    const trigger = await screen.findByRole('button', { name: 'More actions for stop 3' });
    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: 'Move to another run' }));
    expect(screen.getByRole('searchbox', { name: 'Find a run' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('dispatch-move-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('moves only that stop to the run found in the panel search', async () => {
    const user = userEvent.setup();
    const move = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1').mockResolvedValue({
      ok: true,
      count: 1,
      items: [{ target_route_run_id: 'rr_target' }],
      assignment_status: 'reassigned',
    } as never);
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await user.click(await screen.findByRole('button', { name: 'More actions for stop 3' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to another run' }));
    expect(screen.getByRole('checkbox', { name: 'Select stop 3' })).toBeChecked();

    const panel = within(screen.getByTestId('dispatch-move-panel'));
    await user.type(panel.getByRole('searchbox'), 'RUN-2843');
    expect(panel.getAllByRole('radio')).toHaveLength(1);
    await user.click(panel.getByRole('radio'));
    await user.click(panel.getByRole('button', { name: 'Move 1 stop' }));

    expect(move).toHaveBeenCalledTimes(1);
    expect(move.mock.calls[0]?.[0]).toEqual(['rs_44002']);
  });
});
