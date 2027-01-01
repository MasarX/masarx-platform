// background-work.ts: messages, events, label jobs, driver app refusals and queues, and the actions that restart them.
import { liveRpc, normalizeLiveListResult, seed, sleep, type ListResult } from '../data-source';

/** The server lists the newest 1,000 rows, 100 at a time. */
export const WORK_PAGE_SIZE = 100;
export const WORK_MAX_PAGES = 10;

interface WorkRow extends Record<string, unknown> {
  id: string;
  /** Sent to platform staff only. */
  organization_name?: string | null;
  shipment_id?: string | null;
  tracking_number?: string | null;
  status?: string | null;
  reason_code?: string | null;
  attempts?: number | null;
  created_at?: string | null;
  finished_at?: string | null;
}

export interface MessageRow extends WorkRow {
  channel?: string | null;
  template?: string | null;
  recipient?: string | null;
  sent_again?: boolean;
  can_send_again?: boolean;
}

export type EventDirection = 'sent' | 'received';

export interface EventRow extends WorkRow {
  direction: EventDirection;
  name?: string | null;
  event_type?: string | null;
  shipment_status?: string | null;
  response_code?: number | null;
  latency_ms?: number | null;
  can_retry?: boolean;
}

export interface StoppedLabelRow extends WorkRow {
  label_type?: string | null;
  error_reason?: string | null;
  updated_at?: string | null;
  can_retry?: boolean;
}

export interface DriverRefusalRow extends WorkRow {
  driver_id?: string | null;
  driver_name?: string | null;
  action_kind?: string | null;
  route_run_id?: string | null;
  queued_at?: string | null;
  failed_at?: string | null;
  driver_informed?: boolean;
}

export interface QueueRow extends Record<string, unknown> {
  key: string;
  waiting: number;
  oldest_waiting_at: string | null;
  failed: number;
  set_aside: number;
}

export interface JobRow extends Record<string, unknown> {
  id: string;
  schedule?: string | null;
  interval_seconds?: number | null;
  last_run_at?: string | null;
  last_duration_ms?: number | null;
  status: string;
}

export interface BackgroundWork {
  scope: 'platform' | 'organization';
  checked_at: string;
  queues: QueueRow[];
  /** Null for an organization: jobs run for everyone, so only platform staff see them. */
  jobs: JobRow[] | null;
  dlq?: DlqRow[];
  workers?: WorkerState[];
  policies?: NeighborPolicy[];
}

export interface DlqRow extends Record<string, unknown> {
  id: string;
  queue_key: string;
  worker_name: string;
  status: string;
  attempts: number;
  reason_code?: string | null;
  created_at: string;
  updated_at?: string;
  organization_id?: string | null;
  can_retry?: boolean | null;
  source_kind?: string | null;
  source_id?: string | null;
}
export interface WorkerState {
  worker_name: string;
  paused: boolean;
  reason?: string | null;
  changed_at?: string | null;
}
export interface NeighborPolicy {
  scope_type: 'system' | 'tenant';
  scope_id?: string | null;
  queue_key: string;
  max_inflight: number;
  max_per_minute: number;
  enabled: boolean;
}

/** Each list, with its server read and its demo rows. */
const LISTS = {
  messages: { rpc: 'ui_list_messages_v1', seed: 'background_messages' },
  events: { rpc: 'ui_list_webhook_deliveries_v1', seed: 'background_events' },
  labels: { rpc: 'ui_list_stopped_labels_v1', seed: 'background_stopped_labels' },
  driverRefusals: { rpc: 'ui_list_driver_app_refusals_v1', seed: 'background_driver_refusals' },
} as const;

export type WorkList = keyof typeof LISTS;

export interface WorkFilter {
  view?: 'all' | 'failed';
  direction?: EventDirection;
  shipment_id?: string;
}

const demo = seed as unknown as Record<string, WorkRow[]>;

export async function listWork<T extends WorkRow>(
  list: WorkList,
  filter: WorkFilter,
  page: number,
): Promise<ListResult<T>> {
  const offset = page * WORK_PAGE_SIZE;
  const live = await liveRpc(LISTS[list].rpc, { p_args: { ...filter, limit: WORK_PAGE_SIZE, offset } });
  if (live) return normalizeLiveListResult<T>(live.data, page, WORK_PAGE_SIZE);

  await sleep(80);
  const rows = demo[LISTS[list].seed].filter(
    (row) =>
      (filter.view !== 'failed' || row.status === 'failed' || row.status === 'bounce') &&
      (!filter.direction || row.direction === filter.direction) &&
      (!filter.shipment_id || row.shipment_id === filter.shipment_id),
  );
  return {
    rows: rows.slice(offset, offset + WORK_PAGE_SIZE).map((row) => ({ ...row })) as T[],
    total: rows.length,
  };
}

export const QUEUE_STATUSES = ['queued', 'running', 'failed', 'dlq', 'quarantined'] as const;

export interface QueueFilter {
  organization_id?: string;
  queue_key?: string;
  status?: (typeof QUEUE_STATUSES)[number];
}

const demoWork = () => (seed as unknown as { background_work: BackgroundWork }).background_work;

export async function readBackgroundWork(filter: QueueFilter = {}): Promise<BackgroundWork> {
  const live = await liveRpc<BackgroundWork>('ui_system_work_v1', { p_args: filter });
  if (!live) {
    await sleep(80);
    const work = demoWork();
    const { organization_id, queue_key, status } = filter;
    const dlq = (work.dlq ?? []).filter(
      (row) =>
        (!organization_id || row.organization_id === organization_id) &&
        (!queue_key || row.queue_key === queue_key) &&
        (status ? row.status === status : row.status !== 'queued'),
    );
    const queues = work.queues.flatMap((row) => {
      if (
        (queue_key && row.key !== queue_key) ||
        (organization_id && organization_id !== row.organization_id)
      )
        return [];
      if (!status) return [row];
      const waiting = status === 'queued' ? row.waiting : 0;
      const failed = status === 'failed' ? row.failed : 0;
      const set_aside = status === 'dlq' ? row.set_aside : 0;
      return waiting || failed || set_aside
        ? [{ ...row, waiting, failed, set_aside, oldest_waiting_at: waiting ? row.oldest_waiting_at : null }]
        : [];
    });
    return { ...work, queues, dlq, policies: work.policies?.slice() };
  }
  if (!live.data || !Array.isArray(live.data.queues)) throw new Error('ui_system_work_v1 returned no queues');
  return live.data;
}

export type WorkActionResult = { ok: true; status: string } | { ok: false; code: string };

/** Runs one action. A refusal the server explains comes back as its code; anything else is thrown. */
async function runAction(
  rpc: string,
  args: Record<string, string | number | boolean | null | undefined>,
  demoAction: () => WorkActionResult,
): Promise<WorkActionResult> {
  const live = await liveRpc<{ ok?: boolean; status?: string; error?: { code?: string } }>(rpc, {
    p_args: args,
  });
  if (!live) {
    await sleep(80);
    return demoAction();
  }
  if (live.data?.ok === true && live.data.status) return { ok: true, status: live.data.status };
  if (live.data?.ok === false && live.data.error?.code) return { ok: false, code: live.data.error.code };
  throw new Error(`${rpc} returned no outcome`);
}

function demoChange(list: string, id: string, refusal: string, change: Partial<WorkRow>, status: string) {
  return (): WorkActionResult => {
    const row = demo[list].find((entry) => entry.id === id);
    if (!row) return { ok: false, code: refusal };
    Object.assign(row, change);
    return { ok: true, status };
  };
}

export const sendMessageAgain = (id: string) =>
  runAction(
    'ui_send_message_again_v1',
    { message_id: id },
    demoChange(
      'background_messages',
      id,
      'message_not_failed',
      { sent_again: true, can_send_again: false },
      'queued',
    ),
  );

export const retryEvent = (id: string) =>
  runAction(
    'ui_retry_webhook_delivery_v1',
    { delivery_id: id },
    demoChange(
      'background_events',
      id,
      'delivery_not_failed',
      { status: 'waiting', reason_code: null, can_retry: false },
      'waiting',
    ),
  );

export const retryLabel = (id: string) =>
  runAction('ui_requeue_label_job_v1', { label_job_id: id }, () => {
    const at = demo.background_stopped_labels.findIndex((row) => row.id === id);
    if (at < 0) return { ok: false, code: 'label_not_stopped' };
    demo.background_stopped_labels.splice(at, 1);
    return { ok: true, status: 'waiting' };
  });

export type SystemWorkAction =
  'retry' | 'cancel' | 'quarantine' | 'pause_worker' | 'resume_worker' | 'policy_upsert';

export type SystemWorkArgs = (
  | NeighborPolicy
  | { worker_name: string }
  | {
      item_id: string;
      organization_id?: string;
      queue_key?: string;
      source_kind?: string;
      source_id?: string;
    }
) & {
  reason: string;
  idempotency_key?: string;
};

export const systemWorkAction = async (action: SystemWorkAction, args: SystemWorkArgs) => {
  if (!args.idempotency_key?.trim()) throw new Error('systemWorkAction requires idempotency_key');
  return runAction('ui_system_work_action_v1', { ...args, action }, () => {
    const work = demoWork();
    if (action === 'cancel' && 'item_id' in args) {
      const item = work.dlq?.find((row) => row.id === args.item_id && row.status === 'queued');
      if (!item) return { ok: false, code: 'request_not_waiting' };
      work.dlq = work.dlq?.filter((row) => row !== item);
      work.queues = work.queues.map((q) => (q.key === item.queue_key ? { ...q, waiting: q.waiting - 1 } : q));
    } else if (action === 'policy_upsert' && 'max_inflight' in args) {
      const { scope_type, scope_id, queue_key, max_inflight, max_per_minute, enabled } = args;
      const policies = work.policies ?? [];
      work.policies = [
        ...policies.filter(
          (p) => p.scope_type !== scope_type || p.scope_id !== scope_id || p.queue_key !== queue_key,
        ),
        { scope_type, scope_id, queue_key, max_inflight, max_per_minute, enabled },
      ];
    } else if ((action === 'pause_worker' || action === 'resume_worker') && 'worker_name' in args) {
      const worker = work.workers?.find((entry) => entry.worker_name === args.worker_name);
      if (!worker) return { ok: false, code: 'worker_not_found' };
      worker.paused = action === 'pause_worker';
      worker.reason = args.reason;
      worker.changed_at = new Date().toISOString();
    }
    return { ok: true, status: `${action}_applied` };
  });
};

/** The server stores this in place of a problem when a person cancels a request. */
export const CANCELLED_BY_PERSON = 'cancelled_by_person';

export const cancelRequest = (id: string, reason: string) =>
  runAction(
    'ui_cancel_request_v1',
    { request_id: id, ...(reason.trim() ? { reason: reason.trim() } : {}) },
    demoChange(
      'requests',
      id,
      'request_not_waiting',
      { status: 'skipped', error_reason: CANCELLED_BY_PERSON },
      'cancelled',
    ),
  );

export const retryRequest = (id: string) =>
  runAction('ui_retry_request_v1', { request_id: id }, () =>
    demo.requests.find((row) => row.id === id)?.workflow_run_id
      ? { ok: false, code: 'request_work_ended' }
      : demoChange(
          'requests',
          id,
          'request_not_failed',
          { status: 'pending', error_reason: null },
          'waiting',
        )(),
  );

/** Settings and access changes are decided on their own screens; the server refuses to cancel them here. */
export function isDecidedElsewhere(eventType: unknown): boolean {
  return /^(settings_change|capability_grant|user_role|users?[._]|role[._]|session)/.test(
    String(eventType ?? ''),
  );
}
