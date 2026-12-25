// What an organization pays its drivers for finished work, what that paid, and what a driver wallet is made of.
import { applySettingsValue, liveRpc, seed, sleep } from '../data-source';

export const EARNING_KINDS = ['completed_stop', 'delivered_shipment', 'finished_run'] as const;
export type EarningKind = (typeof EARNING_KINDS)[number];
export type EarningState = 'waiting' | 'credited' | 'reversed' | 'not_paid' | 'failed';

export interface EarningRule {
  kind: EarningKind;
  /** Plain decimal text, so the amount stays exact. */
  amount: string;
  currency: string;
  starts_on?: string;
}

export interface EarningPolicy {
  enabled: boolean;
  rules: EarningRule[];
}

export interface EarningRow extends Record<string, unknown> {
  id: string;
  kind: EarningKind;
  /** False when taking the money back failed. */
  finished: boolean;
  state: EarningState;
  reason: string | null;
  occurred_at: string;
  amount: string | null;
  currency: string | null;
  driver_name: string | null;
  driver_code: string | null;
  tracking_number: string | null;
  run_date: string | null;
}

export interface DriverEarnings {
  organization_id: string;
  currency: string | null;
  /** Null until the organization saves rules: nothing is paid automatically. */
  policy: (EarningPolicy & { changed_at?: string; changed_by_name?: string | null }) | null;
  failed: number;
  total: number;
  items: EarningRow[];
}

export interface WalletPart {
  key: string;
  count: number;
  amount: string;
}

const seedValue = <T>(key: string): T => (seed as Record<string, unknown>)[key] as T;

export async function readDriverEarnings(): Promise<DriverEarnings> {
  const live = await liveRpc<DriverEarnings>('ui_driver_earnings_v1', { p_limit: 1000 });
  if (live) {
    if (!live.data || !Array.isArray(live.data.items)) throw new Error('driver_earnings_unreadable');
    return live.data;
  }
  await sleep(40);
  return structuredClone(seedValue<DriverEarnings>('driver_earnings'));
}

export async function saveDriverEarningsPolicy(change: {
  organizationId: string;
  policy: EarningPolicy;
}): Promise<void> {
  await applySettingsValue(
    'driver_earnings_policy',
    { scope_type: 'tenant', scope_id: change.organizationId },
    change.policy,
    { justification: 'Driver earnings changed in Finance' },
  );
  const demo = seedValue<DriverEarnings | undefined>('driver_earnings');
  if (demo) demo.policy = { ...change.policy, changed_at: new Date().toISOString() };
}

export async function retryDriverEarnings(): Promise<{ still_failed: number }> {
  const live = await liveRpc<{ still_failed: number }>('ui_retry_driver_earnings_v1', {});
  return { still_failed: Number(live?.data?.still_failed ?? 0) };
}

export async function readWalletBreakdown(driverUserId: string, currency: string): Promise<WalletPart[]> {
  const live = await liveRpc<WalletPart[]>('ui_driver_wallet_breakdown_v1', {
    p_driver_user_id: driverUserId,
    p_currency: currency,
  });
  if (live) return Array.isArray(live.data) ? live.data : [];
  await sleep(40);
  return seedValue<Record<string, WalletPart[]>>('driver_wallet_breakdown')[driverUserId] ?? [];
}
