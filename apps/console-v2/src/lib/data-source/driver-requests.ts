// What drivers send from the app and staff must answer: wallet withdrawals and identity or vehicle papers.
import {
  liveBackendUnavailableError,
  liveRpc,
  liveRpcTarget,
  resolve_resource_download_url_v1,
  seed,
  sleep,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';

export type WithdrawalState = 'requested' | 'approved' | 'paid' | 'rejected';
export type WithdrawalDecision = 'approve' | 'refuse' | 'mark_paid';

export interface DriverWithdrawal extends Record<string, unknown> {
  id: string;
  driver_user_id: string;
  driver_name: string | null;
  driver_code: string | null;
  amount: number;
  currency: string | null;
  state: WithdrawalState;
  requested_at: string;
  decided_at: string | null;
  reason: string | null;
  payment_reference: string | null;
  wallet_balance: number | null;
  is_own: boolean;
}

export type PaperState = 'pending' | 'approved' | 'rejected' | 'replaced';

export interface DriverPaper extends Record<string, unknown> {
  id: string;
  kind: 'document' | 'vehicle';
  doc_key: string;
  state: PaperState;
  driver_user_id: string;
  driver_name: string | null;
  driver_code: string | null;
  vehicle: { plate?: string; vin?: string; year?: string; model?: string } | null;
  submitted_at: string;
  reviewed_at: string | null;
  reviewed_by_name: string | null;
  reason: string | null;
  expires_on: string | null;
  is_own: boolean;
}

/** A stop its driver asked to hand over. It leaves the list once the stop has moved or the request is closed. */
export interface StopHandoverRequest {
  id: string;
  route_stop_id: string;
  shipment_id: string | null;
  tracking_number: string | null;
  requested_by_user_id: string | null;
  target_driver_user_id: string | null;
  target_driver_name: string | null;
  reason: string | null;
  created_at: string;
}

export async function listStopHandoverRequests(routeRunId: string): Promise<StopHandoverRequest[]> {
  const live = await liveRpc<StopHandoverRequest[]>('ui_route_stop_handover_requests_v1', {
    p_route_run_id: routeRunId,
  });
  return Array.isArray(live?.data) ? live.data : [];
}

export interface Page<T> {
  total: number;
  items: T[];
}

const seedRows = <T>(key: string): T[] => ((seed as Record<string, unknown>)[key] as T[] | undefined) ?? [];

function page<T>(data: Partial<Page<T>> | null): Page<T> {
  const items = Array.isArray(data?.items) ? data.items : [];
  return { items, total: Number(data?.total ?? items.length) };
}

export async function listDriverWithdrawals(): Promise<Page<DriverWithdrawal>> {
  const live = await liveRpc<Page<DriverWithdrawal>>('ui_list_driver_withdrawals_v1', { p_limit: 1000 });
  if (live) {
    const result = page(live.data);
    return { ...result, items: result.items.map((row) => ({ ...row, amount: Number(row.amount) })) };
  }
  await sleep(40);
  const items = seedRows<DriverWithdrawal>('driver_withdrawals').map((row) => ({ ...row }));
  return { items, total: items.length };
}

export interface WithdrawalAnswer {
  id: string;
  decision: WithdrawalDecision;
  idempotencyKey: string;
  reason?: string;
  paymentReference?: string;
}

export async function decideDriverWithdrawal(answer: WithdrawalAnswer): Promise<void> {
  const live = await liveRpc('decide_driver_withdrawal_v1', {
    p_task_id: answer.id,
    p_decision: answer.decision,
    p_idempotency_key: answer.idempotencyKey,
    p_reason: answer.reason || null,
    p_payment_reference: answer.paymentReference || null,
  });
  if (live) return;
  await sleep(40);
  const row = seedRows<DriverWithdrawal>('driver_withdrawals').find((item) => item.id === answer.id);
  if (!row) throw new Error('driver_withdrawal_not_found');
  Object.assign(row, {
    state: ({ approve: 'approved', refuse: 'rejected', mark_paid: 'paid' } as const)[answer.decision],
    decided_at: new Date().toISOString(),
    reason: answer.reason ?? null,
    payment_reference: answer.paymentReference ?? null,
    ...(answer.decision === 'mark_paid' && { wallet_balance: Number(row.wallet_balance ?? 0) - row.amount }),
  });
}

export interface WalletAdjustment {
  driverUserId: string;
  direction: 'in' | 'out';
  amount: number;
  currency: string;
  reason: string;
  idempotencyKey: string;
}

export async function adjustDriverWallet(change: WalletAdjustment): Promise<void> {
  const live = await liveRpc('adjust_driver_wallet_v1', {
    p_driver_user_id: change.driverUserId,
    p_direction: change.direction,
    p_amount: change.amount,
    p_currency: change.currency,
    p_reason: change.reason,
    p_idempotency_key: change.idempotencyKey,
  });
  if (live) return;
  await sleep(40);
  for (const row of seedRows<DriverWithdrawal>('driver_withdrawals')) {
    if (row.driver_user_id !== change.driverUserId || row.wallet_balance == null) continue;
    row.wallet_balance += change.direction === 'in' ? change.amount : -change.amount;
  }
}

export async function listDriverPapers(driverUserId?: string): Promise<Page<DriverPaper>> {
  const live = await liveRpc<Page<DriverPaper>>('ui_list_driver_kyc_v1', {
    p_driver_user_id: driverUserId ?? null,
    p_limit: 1000,
  });
  if (live) return page(live.data);
  await sleep(40);
  const items = seedRows<DriverPaper>('driver_papers')
    .filter((row) => !driverUserId || row.driver_user_id === driverUserId)
    .map((row) => ({ ...row }));
  return { items, total: items.length };
}

export interface PaperAnswer {
  id: string;
  decision: 'approve' | 'refuse';
  reason?: string;
  expiresOn?: string;
}

export async function reviewDriverPaper(answer: PaperAnswer): Promise<void> {
  const live = await liveRpc('review_driver_kyc_v1', {
    p_submission_id: answer.id,
    p_decision: answer.decision,
    p_reason: answer.reason || null,
    p_expires_on: answer.expiresOn || null,
  });
  if (live) return;
  await sleep(40);
  const row = seedRows<DriverPaper>('driver_papers').find((item) => item.id === answer.id);
  if (!row) throw new Error('driver_kyc_not_found');
  Object.assign(row, {
    state: answer.decision === 'approve' ? 'approved' : 'rejected',
    reviewed_at: new Date().toISOString(),
    reason: answer.reason ?? null,
    expires_on: answer.expiresOn ?? null,
  });
}

const SAMPLE_PAPER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300"><rect width="480" height="300" rx="16" fill="white"/><rect x="30" y="60" width="130" height="160" fill="tan"/><path d="M190 90h240M190 130h200M190 170h220M190 210h140" stroke="black" stroke-width="8"/></svg>';

/** The server checks the reviewer again, then signs a short-lived link. */
export async function fetchDriverPaperFile(id: string): Promise<Blob> {
  if (!liveRpcTarget()) {
    if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui-resource-download');
    return new Blob([SAMPLE_PAPER], { type: 'image/svg+xml' });
  }
  const { url } = await resolve_resource_download_url_v1({ resource: 'driver_kyc_file', id });
  const response = await fetch(url);
  if (!response.ok) throw new Error('The paper could not be read');
  return response.blob();
}
