// What the contract room, settlements and dispute screens read out of the server records.
import type { Json } from '@/lib/marketplace-contracts-queries';

export const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
export const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
export const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) : [];
/** Text people typed keeps its own direction inside a sentence of the other one. */
export const isolate = (value: string): string => (value ? `\u2068${value}\u2069` : '');

const OPEN_DISPUTE = ['open', 'under_review'];
export const isOpenDispute = (dispute: Json): boolean => OPEN_DISPUTE.includes(text(dispute.status));

export interface Price {
  amount: number;
  currency: string;
  basis: string;
}

/** The agreed amount, looked up in the order the server uses when it records the payment. */
export function agreedPrice(room: Json, fallbackCurrency = ''): Price | null {
  const pricing = record(record(room.offer).pricing);
  const award = record(record(room.award).award_terms);
  const terms = record(record(room.contract).terms);
  const details = record(record(room.request).request_details);
  const first = (...values: unknown[]) => values.find((value) => value != null && value !== '');
  const amount = Number(
    first(pricing.amount, award.amount, terms.amount, details.amount, details.budget_amount) ?? NaN,
  );
  if (!Number.isFinite(amount)) return null;
  return {
    amount,
    currency: String(
      first(pricing.currency, award.currency, terms.currency, details.currency) ?? fallbackCurrency,
    ),
    basis: text(pricing.rate_basis),
  };
}

export type PaymentState = 'waiting' | 'done' | 'ready' | 'disputed' | 'manual' | 'paid' | 'reversed';

export const PAYMENT_TONES = {
  waiting: 'neutral',
  done: 'info',
  ready: 'warn',
  disputed: 'danger',
  manual: 'neutral',
  paid: 'good',
  reversed: 'neutral',
} as const satisfies Record<PaymentState, string>;

export const settlementOf = (work: Json): Json => record(record(work.metadata).settlement);
export const reversalOf = (work: Json): Json => record(record(work.metadata).settlement_reversal);

/** Where the payment for one work package stands. The server checks all of this again. */
export function paymentState(work: Json, contract: Json, disputes: Json[]): PaymentState {
  const status = text(work.status);
  if (status === 'settled') return 'paid';
  if (text(work.settlement_reversed_at) || text(reversalOf(work).reversed_at)) return 'reversed';
  if (status !== 'completed') return 'waiting';
  if (disputes.some(isOpenDispute)) return 'disputed';
  return text(contract.settlement_mode_key) === 'auto_recorded_internal' ? 'ready' : 'manual';
}

/** The amount already recorded for this work, or the agreed one while nothing is recorded. */
export function workAmount(
  work: Json,
  room: Json,
  fallbackCurrency = '',
): { amount: number; currency: string } | null {
  const settled = settlementOf(work);
  const amount = Number(settled.amount ?? NaN);
  return Number.isFinite(amount) && text(settled.currency)
    ? { amount, currency: text(settled.currency) }
    : agreedPrice(room, fallbackCurrency);
}

export type EntryKind = 'pay' | 'receive' | 'payReversed' | 'receiveReversed';

/** A ledger line belongs to one company: money out, money in, or either one taken back. */
export function entryKind(event: Json, contract: Json): EntryKind {
  const pays = event.organization_id === contract.requester_organization_id;
  if (pays) return text(event.direction) === 'credit' ? 'payReversed' : 'pay';
  return text(event.direction) === 'debit' ? 'receiveReversed' : 'receive';
}

export const isReversedBatch = (batch: Json): boolean =>
  text(record(batch.metadata).direction) === (text(batch.kind) === 'billing' ? 'credit' : 'debit');

/** The ledger lines a person may read here: their own company's, or both for platform staff outside the contract. */
export function ownEntries(
  source: Json,
  ownOrgId: string,
  seesBoth: boolean,
  workPackageId?: string,
): Json[] {
  return records(source.finance_events)
    .filter((event) => seesBoth || event.organization_id === ownOrgId)
    .filter((event) => !workPackageId || record(event.metadata).marketplace_work_package_id === workPackageId)
    .sort((a, b) => text(a.occurred_at).localeCompare(text(b.occurred_at)));
}

export interface Milestone {
  key: string;
  at: string;
  /** Names the work package when the contract has several. */
  work?: string;
}

/** The dated steps the contract has been through, oldest first. */
export function milestonesOf(room: Json, workName: (work: Json) => string): Milestone[] {
  const award = record(room.award);
  const contract = record(room.contract);
  const packages = records(room.work_packages);
  const steps = [
    { key: 'awarded', at: text(award.created_at) },
    { key: 'accepted', at: text(award.accepted_at) },
    { key: 'activated', at: text(contract.activated_at) },
    {
      key: text(contract.status) === 'terminated' ? 'ended' : 'cancelled',
      at: text(contract.cancelled_at),
    },
    ...packages.flatMap((entry) => {
      const work = packages.length > 1 ? workName(entry) : undefined;
      return [
        { key: 'ready', at: text(entry.materialized_at), work },
        { key: 'completed', at: text(entry.completed_at), work },
        { key: 'settled', at: text(settlementOf(entry).settled_at), work },
        { key: 'reversed', at: text(reversalOf(entry).reversed_at), work },
      ];
    }),
  ];
  return steps.filter((step) => step.at).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The step the contract waits for, or null when nothing more is expected. */
export function nextMilestone(room: Json): 'nextAccept' | 'nextFinish' | 'nextSettle' | null {
  const contract = record(room.contract);
  if (text(contract.status) === 'pending_acceptance') return 'nextAccept';
  if (text(contract.cancelled_at) || text(contract.status) === 'rejected') return null;
  const states = records(room.work_packages)
    .filter((work) => text(work.status) !== 'cancelled')
    .map((work) => paymentState(work, contract, records(room.disputes)));
  if (states.includes('waiting')) return 'nextFinish';
  return states.includes('ready') || states.includes('disputed') ? 'nextSettle' : null;
}
