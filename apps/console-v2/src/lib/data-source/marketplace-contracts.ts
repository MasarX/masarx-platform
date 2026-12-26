// Contract room, settlement and dispute workspace of the marketplace. These RPCs take named parameters,
// answer a refusal with `{ ok: false, error: { code } }` and raise only when the person may not act.
import { asNonEmptyString } from './shared';
import { liveRpc, seed, sleep } from '../data-source';

export type Json = Record<string, unknown>;

/** A refusal the server explained; screens turn the code into words. */
export class MarketplaceRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'MarketplaceRefusal';
  }
}

const NOT_ALLOWED = /capability|access denied|permission denied|authenticated_/i;

async function call(rpcName: string, args: Json, inMemory: () => Json): Promise<Json> {
  const live = await liveRpc<Json>(rpcName, args).catch((error: unknown) => {
    if (NOT_ALLOWED.test(error instanceof Error ? error.message : ''))
      throw new MarketplaceRefusal('not_allowed');
    throw error;
  });
  if (!live) await sleep(20);
  const result = live ? live.data : inMemory();
  if (!result || typeof result !== 'object') throw new Error(`${rpcName} returned no result`);
  if (result.ok !== true) {
    throw new MarketplaceRefusal(asNonEmptyString((result.error as Json | undefined)?.code) ?? 'unknown');
  }
  return result;
}

const refused = (code: string): Json => ({ ok: false, error: { code } });
const rows = (key: string): Json[] => (seed[key] as Json[] | undefined) ?? [];
const seedRow = (key: string, id: unknown) => rows(key).find((row) => row.id === id) ?? null;

function seedContract(contractId: unknown): Json | null {
  const contract = seedRow('marketplace_contracts', contractId);
  if (!contract) return null;
  return {
    ...contract,
    terms: {
      ...(typeof contract.terms === 'string' ? { notes: contract.terms } : {}),
      amount: (seed.marketplace_contract_amounts as Json)[String(contractId)],
      currency: 'SAR',
    },
  };
}

function seedNames(ids: readonly unknown[]): Record<string, string> {
  const tenant = (seed.current_scope as { tenant?: { id: string; label: string } } | undefined)?.tenant;
  return Object.fromEntries(
    ids.flatMap((id) => {
      const name =
        id === tenant?.id
          ? tenant?.label
          : rows('marketplace_participants').find((row) => `org_${row.id}` === id)?.display_name;
      return name ? [[String(id), String(name)]] : [];
    }),
  );
}

const seedLedger = (contractId: unknown) => ({
  settlements: rows('marketplace_settlement_batches').filter((row) => row.subject_id === contractId),
  finance_events: rows('marketplace_contract_finance_events').filter((row) => row.subject_id === contractId),
});

export function marketplace_contract_room_v1(contractId: string): Promise<Json> {
  return call('marketplace_contract_room_v1', { p_contract_id: contractId }, () => {
    const contract = seedContract(contractId);
    if (!contract) return refused('contract_not_found');
    const award = seedRow('marketplace_awards', contract.award_id);
    return {
      ok: true,
      organization_names: seedNames([contract.requester_organization_id, contract.supplier_organization_id]),
      contract,
      request: seedRow('marketplace_requests', contract.request_id),
      award,
      offer: seedRow('marketplace_offers', award?.offer_id),
      work_packages: rows('marketplace_work_packages').filter((row) => row.contract_id === contractId),
      disputes: rows('marketplace_disputes').filter((row) => row.contract_id === contractId),
      ...seedLedger(contractId),
    };
  });
}

export function marketplace_settlement_workspace_v1(args: {
  contract_id: string | null;
  work_package_id: string | null;
}): Promise<Json> {
  return call(
    'marketplace_settlement_workspace_v1',
    { p_contract_id: args.contract_id, p_work_package_id: args.work_package_id },
    () => {
      const work = seedRow('marketplace_work_packages', args.work_package_id);
      const contract = seedContract(work?.contract_id ?? args.contract_id);
      if (!contract) return refused('contract_not_found');
      return { ok: true, contract, work_package: work, ...seedLedger(contract.id) };
    },
  );
}

export function marketplace_dispute_workspace_v1(disputeId: string): Promise<Json> {
  return call('marketplace_dispute_workspace_v1', { p_dispute_id: disputeId }, () => {
    const dispute = seedRow('marketplace_disputes', disputeId);
    if (!dispute) return refused('dispute_not_found');
    const contract = seedContract(dispute.contract_id);
    return {
      ok: true,
      dispute,
      contract,
      work_package:
        rows('marketplace_work_packages').find((row) => row.contract_id === dispute.contract_id) ?? null,
      request: seedRow('marketplace_requests', contract?.request_id),
    };
  });
}

/** Names of the companies this person already works with, by organization. */
export async function marketplace_organization_names_v1(ids: string[]): Promise<Record<string, string>> {
  const live = await liveRpc<Record<string, string>>('marketplace_organization_names_v1', {
    p_organization_ids: ids,
  });
  return live ? (live.data ?? {}) : seedNames(ids);
}

const SOURCE = { source: 'console-v2/network/marketplace' };
/** The server changes or ends a contract only from one of these. */
export const RUNNING_CONTRACT = ['active', 'materialized', 'executing'];

/** The requester takes an award back while the partner has not answered. */
export function marketplace_award_withdraw_v1(args: { award_id: string; reason: string }): Promise<Json> {
  return call(
    'marketplace_award_withdraw_v1',
    { p_award_id: args.award_id, p_reason: args.reason, p_metadata: SOURCE },
    () => {
      const award = seedRow('marketplace_awards', args.award_id);
      if (!award) return refused('award_not_found');
      if (award.status !== 'pending_acceptance') return refused('award_not_pending');
      const at = new Date().toISOString();
      Object.assign(award, {
        status: 'revoked',
        metadata: { withdraw_reason: args.reason, withdrawn_at: at },
      });
      Object.assign(seedRow('marketplace_offers', award.offer_id) ?? {}, { status: 'submitted' });
      Object.assign(seedRow('marketplace_requests', award.request_id) ?? {}, {
        status: 'negotiation',
        awarded_offer_id: null,
      });
      return { ok: true, id: award.id, status: 'revoked' };
    },
  );
}

/** Either company ends a contract whose work is not finished. */
export function marketplace_contract_terminate_v1(args: {
  contract_id: string;
  reason: string;
}): Promise<Json> {
  return call(
    'marketplace_contract_terminate_v1',
    { p_contract_id: args.contract_id, p_reason: args.reason, p_metadata: SOURCE },
    () => {
      const contract = seedRow('marketplace_contracts', args.contract_id);
      if (!contract) return refused('contract_not_found');
      const work = rows('marketplace_work_packages').filter((row) => row.contract_id === contract.id);
      if (
        !RUNNING_CONTRACT.includes(String(contract.status)) ||
        work.some((row) => ['completed', 'settled'].includes(String(row.status)))
      )
        return refused('contract_not_active');
      if (
        rows('marketplace_disputes').some(
          (row) => row.contract_id === contract.id && ['open', 'under_review'].includes(String(row.status)),
        )
      )
        return refused('open_dispute_exists');
      const at = new Date().toISOString();
      for (const row of work) Object.assign(row, { status: 'cancelled', cancelled_at: at });
      Object.assign(contract, {
        status: 'terminated',
        cancelled_at: at,
        pending_change: null,
        metadata: {
          ...(contract.metadata as Json),
          termination: { at, reason: args.reason, by_organization_id: contract.requester_organization_id },
        },
      });
      return { ok: true, id: contract.id, status: 'terminated' };
    },
  );
}

/** Asks the other company for another price or other notes. Nothing changes until it agrees. */
export function marketplace_contract_change_propose_v1(args: {
  contract_id: string;
  amount: number | null;
  notes: string | null;
  reason: string;
}): Promise<Json> {
  return call(
    'marketplace_contract_change_propose_v1',
    { p_contract_id: args.contract_id, p_amount: args.amount, p_notes: args.notes, p_reason: args.reason },
    () => {
      const contract = seedRow('marketplace_contracts', args.contract_id);
      if (!contract) return refused('contract_not_found');
      if (!RUNNING_CONTRACT.includes(String(contract.status))) return refused('contract_not_active');
      if (contract.pending_change) return refused('change_already_pending');
      contract.pending_change = {
        id: `change_${Date.now()}`,
        amount: args.amount,
        notes: args.notes,
        reason: args.reason,
        proposed_by_organization_id: contract.requester_organization_id,
        proposed_at: new Date().toISOString(),
      };
      return { ok: true, id: contract.id, pending_change: contract.pending_change };
    },
  );
}

/** The other company agrees or declines; the one that asked can only take it back. */
export function marketplace_contract_change_respond_v1(args: {
  contract_id: string;
  change_id: string;
  decision: 'approve' | 'reject' | 'withdraw';
}): Promise<Json> {
  return call(
    'marketplace_contract_change_respond_v1',
    { p_contract_id: args.contract_id, p_change_id: args.change_id, p_decision: args.decision },
    () => {
      const contract = seedRow('marketplace_contracts', args.contract_id);
      const change = contract?.pending_change as Json | null | undefined;
      if (!contract || change?.id !== args.change_id) return refused('change_not_pending');
      if (args.decision === 'approve') {
        if (change.amount != null) {
          (seed.marketplace_contract_amounts as Json)[String(contract.id)] = change.amount;
        }
        if (change.notes) contract.terms = change.notes;
      }
      contract.pending_change = null;
      return { ok: true, id: contract.id, change_id: args.change_id };
    },
  );
}

function applyInMemory(work: Json, reversed: boolean, reason?: string): void {
  const at = new Date().toISOString();
  const amount = (seed.marketplace_contract_amounts as Json)[String(work.contract_id)];
  const entry = seed.settlementEntry as (input: Json) => { event: Json; batch: Json };
  for (const side of ['requester', 'supplier']) {
    const { event, batch } = entry({ work, side, reversed, at, amount, reason });
    rows('marketplace_contract_finance_events').push(event);
    if (batch.organization_id === work.requester_organization_id)
      rows('marketplace_settlement_batches').unshift(batch);
  }
  const status = reversed ? 'completed' : 'settled';
  Object.assign(work, {
    status,
    ...(reversed ? { settlement_reversed_at: at } : {}),
    metadata: {
      ...(work.metadata as Json),
      ...(reversed
        ? { settlement_reversal: { reversed_at: at, reason } }
        : { settlement: { settled_at: at, amount, currency: 'SAR' } }),
    },
  });
  const contract = seedRow('marketplace_contracts', work.contract_id);
  if (contract) contract.status = status;
}

/** A settlement counts as saved only when reading it again shows the new status. */
async function confirmed(workPackageId: string, status: string, result: Json): Promise<Json> {
  const saved = await marketplace_settlement_workspace_v1({
    contract_id: null,
    work_package_id: workPackageId,
  });
  if ((saved.work_package as Json | null)?.status !== status) throw new Error('settlement not confirmed');
  return result;
}

export async function marketplace_settlement_finalize_v1(args: {
  contract_id: string;
  work_package_id: string;
}): Promise<Json> {
  const result = await call(
    'marketplace_settlement_finalize_v1',
    {
      p_work_package_id: args.work_package_id,
      p_contract_id: args.contract_id,
      p_metadata: { source: 'console-v2/network/marketplace' },
    },
    () => {
      const work = seedRow('marketplace_work_packages', args.work_package_id);
      if (!work) return refused('work_package_not_found');
      if ((work.metadata as Json).settlement_reversal) return refused('settlement_already_reversed');
      if (work.status === 'settled')
        return { ok: true, id: work.id, status: 'settled', already_settled: true };
      if (work.status !== 'completed') return refused('work_package_not_ready_for_settlement');
      if (
        rows('marketplace_disputes').some(
          (row) =>
            row.contract_id === work.contract_id && ['open', 'under_review'].includes(String(row.status)),
        )
      ) {
        return refused('open_dispute_exists');
      }
      applyInMemory(work, false);
      return { ok: true, id: work.id, status: 'settled' };
    },
  );
  return confirmed(args.work_package_id, 'settled', result);
}

export async function marketplace_settlement_reverse_v1(args: {
  work_package_id: string;
  reason: string;
}): Promise<Json> {
  const result = await call(
    'marketplace_settlement_reverse_v1',
    {
      p_work_package_id: args.work_package_id,
      p_reason: args.reason,
      p_metadata: { source: 'console-v2/network/marketplace' },
    },
    () => {
      const work = seedRow('marketplace_work_packages', args.work_package_id);
      if (work?.status !== 'settled') return refused('work_package_not_settled');
      applyInMemory(work, true, args.reason);
      return { ok: true, id: work.id, status: 'completed' };
    },
  );
  return confirmed(args.work_package_id, 'completed', result);
}
