// exception-queues.test.ts: what each queue action sends to the server, and what it does with the answer.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('@/lib/supabase', async (original) => ({
  ...(await original<typeof import('@/lib/supabase')>()),
  getSupabaseClient: () => ({ rpc }),
}));

import en from '@/lib/seed-raw/i18n/areas/en/exceptions';
import ar from '@/lib/seed-raw/i18n/areas/ar/exceptions';
import enStops from '@/lib/seed-raw/i18n/areas/en/change-stops';
import arStops from '@/lib/seed-raw/i18n/areas/ar/change-stops';
import {
  CHANGE_REFUSALS,
  NOT_CONFIRMED,
  SORT_REFUSALS,
  STOP_REFUSALS,
  claimExceptionTasks,
  refusalKey,
  requestExceptionZoneOverride,
  resolveMisSort,
  resortShipment,
  reviewChangeRequest,
} from './exception-queues';

/** Answers each RPC by name; `ui_get_resource_v1` is the read after the write. */
function server(answers: Record<string, unknown>) {
  rpc.mockImplementation(async (name: string) => {
    const answer = answers[name];
    return answer instanceof Error
      ? { data: null, error: { message: answer.message } }
      : { data: answer ?? null, error: null };
  });
}
const sent = (name: string) => rpc.mock.calls.find(([called]) => called === name)?.[1];

beforeEach(() => rpc.mockReset());

describe('claimExceptionTasks', () => {
  const claimed = {
    status: 'claimed',
    claimed_count: 1,
    already_assigned_count: 0,
    conflict_count: 1,
    results: [
      { task_id: 't1', status: 'claimed' },
      { task_id: 't2', status: 'conflict' },
    ],
  };

  it('sends the registered command and counts what the server did', async () => {
    server({ ui_execute_task_claim_v1: claimed, ui_get_resource_v1: { id: 't1', assigned_to: 'me' } });
    await expect(claimExceptionTasks(['t1', 't2'])).resolves.toEqual({
      claimed: 1,
      alreadyMine: 0,
      conflicts: 1,
    });
    expect(sent('ui_execute_task_claim_v1')).toEqual({
      p_action_key: 'unassigned_exceptions.claim',
      p_resource_key: 'unassigned_exceptions',
      p_selection_ids: ['t1', 't2'],
      p_selection_id: 't1',
      p_selection_count: 2,
      p_params: {},
    });
  });

  it('does not report success when the task still has no owner', async () => {
    server({ ui_execute_task_claim_v1: claimed, ui_get_resource_v1: { id: 't1', assigned_to: null } });
    await expect(claimExceptionTasks(['t1', 't2'])).rejects.toThrow(NOT_CONFIRMED);
  });
});

describe('resolveMisSort', () => {
  it.each(['mis_sort_exceptions', 'wrong_zone_exceptions'] as const)(
    'uses the action of %s',
    async (queue) => {
      server({ ui_execute_mis_sort_exception_resolve_v1: { status: 'resolved', count: 1, items: [{}] } });
      await resolveMisSort('m1', queue);
      expect(sent('ui_execute_mis_sort_exception_resolve_v1')).toMatchObject({
        p_action_key: `${queue}.resolve_reassign`,
        p_resource_key: queue,
        p_selection_ids: ['m1'],
      });
    },
  );

  it('fails when the exception is still in the queue afterwards', async () => {
    server({
      ui_execute_mis_sort_exception_resolve_v1: { status: 'resolved', count: 1, items: [{}] },
      ui_get_resource_v1: { id: 'm1' },
    });
    await expect(resolveMisSort('m1', 'mis_sort_exceptions')).rejects.toThrow(NOT_CONFIRMED);
  });

  it('passes a refusal on', async () => {
    server({ ui_execute_mis_sort_exception_resolve_v1: new Error('no basket target available') });
    await expect(resolveMisSort('m1', 'mis_sort_exceptions')).rejects.toThrow('no basket target available');
  });
});

describe('resortShipment', () => {
  it('sends the shipment and returns the outcome', async () => {
    server({ ui_resort_shipment_v1: { status: 'resorted', shipment_id: 's1' } });
    await expect(resortShipment('s1')).resolves.toBe('resorted');
    expect(sent('ui_resort_shipment_v1')).toEqual({ p_input: { shipment_id: 's1' } });
  });

  it('refuses with the reason the shipment is blocked for', async () => {
    server({ ui_resort_shipment_v1: { status: 'blocked', reason: 'zone_missing', shipment_id: 's1' } });
    const refusal = await resortShipment('s1').catch((error: unknown) => error);
    expect(refusalKey(refusal, SORT_REFUSALS)).toBe('zone_missing');
  });
});

describe('requestExceptionZoneOverride', () => {
  const request = { exceptionId: 'm1', shipmentId: 's1', reason: 'Customer moved' };

  it('sends the reason, and the zone only when one is picked', async () => {
    server({ ui_execute_zone_override_request_v1: { status: 'pending', items: [{ request_id: 'r1' }] } });
    await requestExceptionZoneOverride(request);
    expect(sent('ui_execute_zone_override_request_v1')).toMatchObject({
      p_action_key: 'wrong_zone_exceptions.request_zone_override',
      p_selection_ids: ['m1'],
      p_params: { override_reason: 'Customer moved' },
    });
    rpc.mockClear();
    await requestExceptionZoneOverride({ ...request, zoneId: 'z2' });
    expect(sent('ui_execute_zone_override_request_v1').p_params).toEqual({
      override_reason: 'Customer moved',
      requested_zone_id: 'z2',
    });
  });

  it('needs the id of the saved request', async () => {
    server({ ui_execute_zone_override_request_v1: { status: 'pending', items: [{}] } });
    await expect(requestExceptionZoneOverride(request)).rejects.toThrow(NOT_CONFIRMED);
  });
});

describe('reviewChangeRequest', () => {
  it('sends the decision and note, and trusts only the saved result', async () => {
    server({
      public_tracking_review_request_v1: { ok: true, support_case_id: 'c1', outcome: 'rejected' },
      ui_get_resource_v1: { id: 'c1', request_outcome: 'rejected' },
    });
    await expect(reviewChangeRequest('c1', 'rejected', 'Too late')).resolves.toEqual({
      outcome: 'rejected',
      alreadyProcessed: false,
    });
    expect(sent('public_tracking_review_request_v1')).toEqual({
      p_input: { support_case_id: 'c1', decision: 'rejected', reason: 'Too late' },
    });
  });

  it('reports the earlier decision when someone else was first', async () => {
    server({
      public_tracking_review_request_v1: {
        ok: true,
        already_processed: true,
        support_case_id: 'c1',
        outcome: 'rejected',
      },
      ui_get_resource_v1: { id: 'c1', request_outcome: 'rejected' },
    });
    await expect(reviewChangeRequest('c1', 'approved', '')).resolves.toEqual({
      outcome: 'rejected',
      alreadyProcessed: true,
    });
    expect(sent('public_tracking_review_request_v1').p_input).not.toHaveProperty('reason');
  });

  it('fails when the change could not be applied or was not saved', async () => {
    server({ public_tracking_review_request_v1: { ok: false, error: { code: 'capacity_exceeded' } } });
    const refusal = await reviewChangeRequest('c1', 'approved', '').catch((error: unknown) => error);
    expect(refusalKey(refusal, CHANGE_REFUSALS)).toBe('capacity_exceeded');

    server({
      public_tracking_review_request_v1: { ok: true, support_case_id: 'c1', outcome: 'applied' },
      ui_get_resource_v1: { id: 'c1', request_outcome: 'pending_review' },
    });
    await expect(reviewChangeRequest('c1', 'approved', '')).rejects.toThrow(NOT_CONFIRMED);
  });
});

describe('refusal words', () => {
  it('has both languages for every refusal', () => {
    for (const catalog of [en, ar]) {
      expect(Object.keys(catalog.exceptionQueues.refusal).sort()).toEqual([...SORT_REFUSALS].sort());
      expect(Object.keys(catalog.changeRequests.refusal).sort()).toEqual([...CHANGE_REFUSALS].sort());
    }
    for (const catalog of [enStops, arStops]) {
      expect(Object.keys(catalog.changeStops.refusal).sort()).toEqual([...STOP_REFUSALS].sort());
    }
  });

  it.each([
    ['capability denied: baskets.write', 'denied'],
    ['no basket target available for shipment', 'no_basket'],
    ['something new went wrong', 'other'],
  ])('reads "%s" as %s', (message, key) => {
    expect(refusalKey(new Error(message), SORT_REFUSALS)).toBe(key);
  });
});
