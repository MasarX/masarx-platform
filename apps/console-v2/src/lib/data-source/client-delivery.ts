import { liveRpc } from '../data-source';

export type ClientDeliveryDirection = 'inbound' | 'outbound';
export type ClientDeliveryReplayOutcome = 'success' | 'conflict' | 'skipped' | 'failed';

export interface ClientDeliveryDetail {
  delivery_id: string;
  direction: ClientDeliveryDirection;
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
  created_at?: string | null;
  completed_at?: string | null;
}

export interface ClientDeliveryReplayJob {
  id: string;
  status: string;
  total_items: number;
  processed_items: number;
  success_count: number;
  conflict_count: number;
  skipped_count: number;
  failed_count: number;
  correlation_id?: string | null;
  items: Array<{
    direction: ClientDeliveryDirection;
    delivery_id: string;
    outcome?: ClientDeliveryReplayOutcome | null;
    outcome_code?: string | null;
  }>;
}

export async function readClientDeliveryDetail(
  delivery_id: string,
  direction: ClientDeliveryDirection,
): Promise<ClientDeliveryDetail> {
  const live = await liveRpc<{ delivery?: ClientDeliveryDetail }>('ui_get_client_delivery_detail_v1', {
    p_args: { delivery_id, direction },
  });
  if (!live?.data?.delivery) throw new Error('Delivery detail is unavailable');
  return live.data.delivery;
}

export async function enqueueClientDeliveryReplay(
  items: Array<{ delivery_id: string; direction: ClientDeliveryDirection }>,
  idempotency_key: string,
): Promise<{ job_id: string; status: string }> {
  const live = await liveRpc<{ job_id?: string; status?: string }>('client_delivery_replay_enqueue_v1', {
    p_args: { items, idempotency_key },
  });
  if (!live?.data?.job_id) throw new Error('Replay job was not accepted');
  return { job_id: live.data.job_id, status: live.data.status ?? 'queued' };
}

export async function readClientDeliveryReplayJob(job_id: string): Promise<ClientDeliveryReplayJob> {
  const live = await liveRpc<{ job?: ClientDeliveryReplayJob }>('ui_get_client_delivery_replay_job_v1', {
    p_args: { job_id },
  });
  if (!live?.data?.job) throw new Error('Replay job is unavailable');
  return live.data.job;
}
