// field-operations.test.ts: the exact calls behind pickup choices, pickup names and proposal answers.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/supabase', async (load) => ({
  ...(await load<typeof import('@/lib/supabase')>()),
  getSupabaseClient: () => ({ schema: () => ({ rpc }) }),
}));

import {
  acceptRouteStopReschedule,
  pickupAssignmentChoices,
  pickupRelationshipLabels,
} from '../field-operations';

describe('field operations adapter', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('reads drivers and partners from the options and vehicles from the lookup', async () => {
    rpc.mockImplementation(async (name: string) => ({
      error: null,
      data:
        name === 'pickup_vehicle_lookup_v1'
          ? [{ vehicle_id: 'vehicle-1', label: 'TST 1001', branch_name: 'Test Hub' }]
          : { drivers: [{ value: 'driver-1', label: 'Test Driver' }], vehicles: [], partners: [] },
    }));
    await expect(pickupAssignmentChoices('org-1')).resolves.toEqual({
      drivers: [{ value: 'driver-1', label: 'Test Driver' }],
      vehicles: [{ value: 'vehicle-1', label: 'TST 1001', sub: 'Test Hub' }],
      partners: [],
    });
    for (const name of ['pickup_assignment_options_v1', 'pickup_vehicle_lookup_v1']) {
      expect(rpc).toHaveBeenCalledWith(name, { p_organization_id: 'org-1', p_limit: 250 });
    }
  });

  it('asks for names at most 100 ids at a time', async () => {
    rpc.mockImplementation(async (_name: string, args: { p_route_run_ids: string[] }) => ({
      error: null,
      data: { [`route:${args.p_route_run_ids[0]}`]: { driver_label: 'Test Driver' } },
    }));
    const rows = Array.from({ length: 101 }, (_, index) => ({ route_run_id: `run-${index}` }));
    await expect(pickupRelationshipLabels('route', rows)).resolves.toEqual({
      'route:run-0': { driver_label: 'Test Driver' },
      'route:run-100': { driver_label: 'Test Driver' },
    });
    expect(rpc.mock.calls.map(([, args]) => args.p_route_run_ids.length)).toEqual([100, 1]);
  });

  it('accepts a proposal by its task and fails when the server confirms nothing', async () => {
    rpc.mockImplementation(async (name: string) => ({
      error: null,
      data:
        name === 'ui_accept_route_stop_reschedule_v1'
          ? { acceptance: { slot_date: '2027-01-12' } }
          : { id: 'task-1', status: 'completed' },
    }));
    await expect(acceptRouteStopReschedule('task-1')).resolves.toEqual({ slotDate: '2027-01-12' });
    expect(rpc).toHaveBeenCalledWith('ui_accept_route_stop_reschedule_v1', {
      p_action_key: 'tasks.accept_route_stop_reschedule',
      p_resource_key: 'tasks',
      p_selection_ids: ['task-1'],
      p_selection_id: 'task-1',
      p_selection_count: 1,
      p_params: {},
    });
    rpc.mockResolvedValue({ error: null, data: {} });
    await expect(acceptRouteStopReschedule('task-1')).rejects.toThrow('no acceptance');
  });
});
