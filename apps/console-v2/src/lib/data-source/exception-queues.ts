// exception-queues.ts: reads and actions of the exception queues and the customer change requests.
// Queue definitions, capabilities and actions come from the server registries:
//   ui_read_registry / ui_command_registry   202604032230, 202604051730, 202604061130, 202604061530
//   ui_resort_shipment_v1                    202604061930
//   public_tracking_review_request_v1        202609041050
import {
  firstRpcRow,
  liveBackendUnavailableError,
  liveRpc,
  liveRpcTarget,
  public_tracking_review_request_v1,
  requireLiveMutationResult,
  seed,
  sleep,
  state,
  ui_get_resource_v1,
  ui_list_resource_complete,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';
import { asNonEmptyString } from './shared';
import { normalizeTaskListRow } from './tasks';

type Row = Record<string, unknown>;

export const TASK_QUEUES = [
  'dispatch_exception_review_mine',
  'unassigned_exceptions',
  'sla_deadline_alerts',
] as const;
export const SORT_QUEUES = ['mis_sort_exceptions', 'wrong_zone_exceptions'] as const;
export type TaskQueue = (typeof TASK_QUEUES)[number];
export type SortQueue = (typeof SORT_QUEUES)[number];

/** The server accepted the call, but reading the record back does not show the result. */
export const NOT_CONFIRMED = 'not_confirmed';

const CLOSED_TASK_STATUSES = ['completed', 'canceled', 'exception'];

function commandArgs(actionKey: string, resourceKey: string, ids: string[], params: Row = {}) {
  return {
    p_action_key: actionKey,
    p_resource_key: resourceKey,
    p_selection_ids: ids,
    p_selection_id: ids[0] ?? null,
    p_selection_count: ids.length,
    p_params: params,
  };
}

function requireSeedMode(rpcName: string): void {
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError(`RPC ${rpcName}`);
}

function removeSeedRow(rows: unknown, id: string): Row | null {
  if (!Array.isArray(rows)) return null;
  const index = rows.findIndex((row) => (row as Row).id === id);
  return index < 0 ? null : (rows.splice(index, 1)[0] as Row);
}

export async function listExceptionQueueTasks(queue: TaskQueue): Promise<Row[]> {
  if (liveRpcTarget()) {
    const { rows } = await ui_list_resource_complete<Row>(queue);
    return rows.map(normalizeTaskListRow);
  }
  requireSeedMode('ui_list_resource_v1');
  await sleep(30);
  // Same rules as the queue definitions in the server read registry.
  return ((seed.tasks as Row[]) ?? [])
    .filter(
      (task) =>
        task.task_type === 'dispatch_exception_review' && !CLOSED_TASK_STATUSES.includes(String(task.status)),
    )
    .filter((task) => {
      if (queue === 'unassigned_exceptions') return !task.assigned_to;
      if (queue === 'dispatch_exception_review_mine') return task.assigned_to === state.user.id;
      return Boolean(task.sla_due_at) && new Date(String(task.sla_due_at)).getTime() <= Date.now();
    })
    .map(normalizeTaskListRow);
}

export interface ClaimResult {
  claimed: number;
  alreadyMine: number;
  conflicts: number;
}

export async function claimExceptionTasks(taskIds: string[]): Promise<ClaimResult> {
  const live = await liveRpc<Row>(
    'ui_execute_task_claim_v1',
    commandArgs('unassigned_exceptions.claim', 'unassigned_exceptions', taskIds),
  );
  if (live) {
    const result = requireLiveMutationResult(live.data, 'ui_execute_task_claim_v1', [
      'claimed_count',
      'results',
    ]);
    const claimed = Number(result.claimed_count ?? 0);
    if (claimed > 0) {
      const claimedIds = (Array.isArray(result.results) ? (result.results as Row[]) : [])
        .filter((item) => item.status === 'claimed')
        .map((item) => String(item.task_id));
      const tasks = await Promise.all(claimedIds.map((id) => ui_get_resource_v1<Row>('tasks', id)));
      if (tasks.some((task) => !asNonEmptyString(task?.assigned_to))) throw new Error(NOT_CONFIRMED);
    }
    return {
      claimed,
      alreadyMine: Number(result.already_assigned_count ?? 0),
      conflicts: Number(result.conflict_count ?? 0),
    };
  }
  requireSeedMode('ui_execute_task_claim_v1');
  await sleep(60);
  const result: ClaimResult = { claimed: 0, alreadyMine: 0, conflicts: 0 };
  for (const task of ((seed.tasks as Row[]) ?? []).filter((row) => taskIds.includes(String(row.id)))) {
    if (!task.assigned_to) {
      task.assigned_to = state.user.id;
      result.claimed += 1;
    } else if (task.assigned_to === state.user.id) result.alreadyMine += 1;
    else result.conflicts += 1;
  }
  return result;
}

/** Moves the shipment to the basket the rules pick. */
export async function resolveMisSort(exceptionId: string, queue: SortQueue): Promise<void> {
  const live = await liveRpc<Row>(
    'ui_execute_mis_sort_exception_resolve_v1',
    commandArgs(`${queue}.resolve_reassign`, queue, [exceptionId]),
  );
  if (live) {
    const result = requireLiveMutationResult(live.data, 'ui_execute_mis_sort_exception_resolve_v1', [
      'items',
    ]);
    if (Number(result.count ?? 0) < 1 || (await ui_get_resource_v1<Row>(queue, exceptionId))) {
      throw new Error(NOT_CONFIRMED);
    }
    return;
  }
  requireSeedMode('ui_execute_mis_sort_exception_resolve_v1');
  await sleep(60);
  if (!removeSeedRow(seed.mis_sort_exceptions, exceptionId)) throw new Error('exception not found');
}

export type ResortOutcome = 'resorted' | 'already_sorted' | 'started';

/** Runs the basket rules again for one shipment. A shipment the rules cannot place throws the server's reason. */
export async function resortShipment(shipmentId: string): Promise<ResortOutcome> {
  const live = await liveRpc<Row>('ui_resort_shipment_v1', { p_input: { shipment_id: shipmentId } });
  if (live) {
    const result = requireLiveMutationResult(live.data, 'ui_resort_shipment_v1', ['shipment_id']);
    return result.status === 'resorted' || result.status === 'already_sorted' ? result.status : 'started';
  }
  requireSeedMode('ui_resort_shipment_v1');
  await sleep(60);
  const row = ((seed.mis_sort_exceptions as Row[]) ?? []).find((item) => item.shipment_id === shipmentId);
  return row && removeSeedRow(seed.mis_sort_exceptions, String(row.id)) ? 'resorted' : 'already_sorted';
}

export interface ZoneOverrideRequest {
  exceptionId: string;
  shipmentId: string;
  reason: string;
  /** Empty keeps the zone of the basket the shipment is in now. */
  zoneId?: string;
}

export async function requestExceptionZoneOverride(request: ZoneOverrideRequest): Promise<void> {
  const params: Row = { override_reason: request.reason };
  if (request.zoneId) params.requested_zone_id = request.zoneId;
  const live = await liveRpc<Row>(
    'ui_execute_zone_override_request_v1',
    commandArgs(
      'wrong_zone_exceptions.request_zone_override',
      'wrong_zone_exceptions',
      [request.exceptionId],
      params,
    ),
  );
  if (live) {
    const result = requireLiveMutationResult(live.data, 'ui_execute_zone_override_request_v1', ['items']);
    const items = Array.isArray(result.items) ? (result.items as Row[]) : [];
    if (!asNonEmptyString(items[0]?.request_id)) throw new Error(NOT_CONFIRMED);
    return;
  }
  requireSeedMode('ui_execute_zone_override_request_v1');
  await sleep(60);
  (seed.zone_override_requests as Row[] | undefined)?.push({
    id: `zor_${request.exceptionId}`,
    shipment_id: request.shipmentId,
    requested_zone_id: request.zoneId ?? null,
    status: 'pending',
    metadata: { change_kind: 'manual_override' },
    payload: { change_kind: 'manual_override' },
    created_at: new Date().toISOString(),
  });
}

export type ChangeDecision = 'approved' | 'rejected';
export interface ChangeReviewResult {
  outcome: 'applied' | 'rejected';
  alreadyProcessed: boolean;
}

export async function reviewChangeRequest(
  supportCaseId: string,
  decision: ChangeDecision,
  reason: string,
): Promise<ChangeReviewResult> {
  const result = await public_tracking_review_request_v1({
    support_case_id: supportCaseId,
    decision,
    ...(reason ? { reason } : {}),
  });
  const outcome = result.outcome === 'applied' ? 'applied' : 'rejected';
  if (liveRpcTarget()) {
    const saved = firstRpcRow<Row>(await ui_get_resource_v1<Row>('customer_shipment_changes', supportCaseId));
    if (saved?.request_outcome !== outcome) throw new Error(NOT_CONFIRMED);
  } else {
    const row = ((seed.customer_shipment_changes as Row[]) ?? []).find((item) => item.id === supportCaseId);
    if (row) {
      const metadata = row.metadata as Row;
      Object.assign(row, { status: 'resolved', status_reason: outcome, request_outcome: outcome });
      Object.assign(metadata, { request_outcome: outcome, review_reason: reason || null });
      if (outcome === 'applied') metadata.current_snapshot = metadata.requested_snapshot;
    }
  }
  return { outcome, alreadyProcessed: result.already_processed === true };
}

/** Refusals the sort queues have words for (`exceptionQueues.refusal`). */
export const SORT_REFUSALS = [
  'zone_missing',
  'branch_missing',
  'service_missing',
  'branch_service_unavailable',
  'route_policy_missing',
  'route_missing',
  'priority_missing',
  'priority_policy_missing',
  'priority_bucket_missing',
  'policy_disabled',
  'no_basket',
  'not_found',
  'already_requested',
  'same_zone',
  'zone_inactive',
  'denied',
  NOT_CONFIRMED,
  'other',
] as const;

/** Refusals a change request has words for (`changeRequests.refusal`). */
export const CHANGE_REFUSALS = [
  'branch_unmapped',
  'unavailable',
  'capacity_exceeded',
  'blackout',
  'invalid_window',
  'policy_disabled',
  'branch_uncovered',
  'zone_unmapped',
  'canonical_district_missing',
  'shipment_not_found',
  'shipment_state_blocked',
  'request_not_found',
  'invalid_request',
  'denied',
  NOT_CONFIRMED,
  'other',
] as const;

/** Further refusals of a cancellation or a return (`changeStops.refusal`). */
export const STOP_REFUSALS = [
  'shipment_write_required',
  'shipment_status_not_allowed',
  'shipment_delete_window_expired',
  'shipment_return_already_open',
  'shipment_return_already_completed',
  'operation_not_finished',
  'request_closed',
] as const;

const REFUSALS: Array<[RegExp, string]> = [
  // The registry check says "not visible" once someone else has cleared the row.
  [/exception .*not (found|visible)/i, 'not_found'],
  [/\bcapability\b|permission denied|not visible in resource|outside current tenant|forbidden/i, 'denied'],
  [/no basket target available/i, 'no_basket'],
  [/already has open zone override/i, 'already_requested'],
  [/requested zone matches/i, 'same_zone'],
  [/requested zone .* is not active/i, 'zone_inactive'],
];

/** The catalog key for why the server said no: its own reason code when we have words for it, else `other`. */
export function refusalKey(error: unknown, knownCodes: readonly string[]): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const code = message
    .match(/[a-z]+(?:_[a-z]+)*/g)
    ?.find((word) => word !== 'other' && knownCodes.includes(word));
  if (code) return code;
  const pattern = REFUSALS.find(([test, key]) => knownCodes.includes(key) && test.test(message));
  return pattern?.[1] ?? 'other';
}
