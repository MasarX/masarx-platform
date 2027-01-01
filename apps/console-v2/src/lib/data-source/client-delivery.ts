import { liveRpc } from '../data-source';
import type { EventRow } from './background-work';

export const REPLAY_LIMIT = 100;
export type ClientDeliveryDirection = 'inbound' | 'outbound';
export interface DeliveryRef {
  delivery_id: string;
  direction: ClientDeliveryDirection;
}

export const deliveryKey = ({ direction, delivery_id }: DeliveryRef) => direction + '/' + delivery_id;

export function deliveryRef(row: EventRow): DeliveryRef {
  return { delivery_id: row.id, direction: row.direction === 'sent' ? 'outbound' : 'inbound' };
}

// Received rows always have can_retry=false. That flag controls the direct outbound RPC only.
// The replay worker rechecks ownership, terminal state and retry policy under lock.
export function canReplay(row: EventRow) {
  return Boolean(
    row.id &&
    row.status === 'failed' &&
    row.retry_block_reason == null &&
    (row.direction === 'received' || (row.direction === 'sent' && row.can_retry === true)),
  );
}

interface ClientDeliveryDetail extends DeliveryRef {
  organization_id: string;
  client_id: string;
  status: string;
  request_method?: string | null;
  request_url?: string | null;
  request_headers?: Record<string, unknown> | null;
  request_body?: unknown;
  response_status?: number | null;
  response_headers?: Record<string, unknown> | null;
  response_body?: unknown;
  attempt_timeline?: Array<Record<string, unknown>>;
  retry_count?: number | null;
  max_retries?: number | null;
  scheduled_at?: string | null;
  lease_expires_at?: string | null;
  dlq_reason?: string | null;
  correlation_id?: string | null;
  correlation_ids?: Record<string, unknown> | null;
}

const outcomes = ['success', 'conflict', 'skipped', 'failed'] as const;
const statuses = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
type Status = (typeof statuses)[number];

export interface ClientDeliveryReplayJob {
  id: string;
  status: Status;
  total_items: number;
  processed_items: number;
  items: Array<
    DeliveryRef & {
      outcome: (typeof outcomes)[number] | null;
      outcome_code?: string | null;
    }
  >;
}

export async function readClientDeliveryDetail(
  { delivery_id, direction }: DeliveryRef,
  tenant?: string,
  client?: string | null,
): Promise<ClientDeliveryDetail> {
  const live = await liveRpc<{ ok: boolean; delivery?: ClientDeliveryDetail }>(
    'ui_get_client_delivery_detail_v1',
    {
      p_args: { delivery_id, direction },
    },
  );
  const detail = live?.data?.delivery;
  if (
    live?.data?.ok !== true ||
    !detail ||
    detail.delivery_id !== delivery_id ||
    detail.direction !== direction ||
    !detail.status ||
    !detail.organization_id ||
    !detail.client_id ||
    (tenant && detail.organization_id !== tenant) ||
    (client && detail.client_id !== client)
  ) {
    throw new Error('Delivery detail is unavailable');
  }
  return detail;
}

export async function enqueueClientDeliveryReplay(selection: DeliveryRef[], idempotency_key: string) {
  const items = [...new Map(selection.map((item) => [deliveryKey(item), item])).values()];
  if (!idempotency_key || !items.length || items.length > REPLAY_LIMIT)
    throw new Error('Invalid replay selection');
  const live = await liveRpc<{ ok: boolean; job_id: string; status: Status }>(
    'client_delivery_replay_enqueue_v1',
    {
      p_args: { items, idempotency_key },
    },
  );
  const result = live?.data;
  if (
    result?.ok !== true ||
    typeof result.job_id !== 'string' ||
    !result.job_id.trim() ||
    !statuses.includes(result.status)
  ) {
    throw new Error('Replay job was not accepted');
  }
  return result.job_id;
}

export async function readClientDeliveryReplayJob(job_id: string, selection: DeliveryRef[]) {
  const live = await liveRpc<{ ok: boolean; job?: ClientDeliveryReplayJob }>(
    'ui_get_client_delivery_replay_job_v1',
    {
      p_args: { job_id },
    },
  );
  const job = live?.data?.job;
  const expected = new Set(selection.map(deliveryKey));
  if (
    live?.data?.ok !== true ||
    !job ||
    job.id !== job_id ||
    !statuses.includes(job.status) ||
    job.total_items !== expected.size ||
    !Array.isArray(job.items) ||
    job.items.length !== expected.size ||
    !job.items.every(
      (item) =>
        item &&
        expected.delete(deliveryKey(item)) &&
        (item.outcome === null || outcomes.includes(item.outcome)),
    ) ||
    job.processed_items !== job.items.filter((item) => item.outcome !== null).length ||
    (job.status === 'completed' && job.processed_items !== job.total_items)
  ) {
    throw new Error('Replay job is unavailable');
  }
  return job;
}
