// marketplace-contracts.js: synthetic work packages, settlements and finance events behind the marketplace
// contract room. Shapes follow public.marketplace_work_packages, public.settlement_batches
// (scope_type = marketplace_contract) and public.finance_events.
import { lookups } from './lookups.js';
import { marketplace_awards, marketplace_contracts, marketplace_offers } from './network-marketplace.js';

const OWN_ORG = 'org_rashed';
const orgOf = (participantId) => `org_${participantId}`;

// The statuses the server moves a contract through once its work is done.
lookups.marketplace_contract_status.push(
  {
    value: 'executing',
    label: 'In progress',
    tone: 'info',
    rank: 25,
    metadata: { is_active_lifecycle: true },
  },
  {
    value: 'completed',
    label: 'Completed',
    tone: 'good',
    rank: 60,
    metadata: { is_active_lifecycle: false },
  },
  {
    value: 'settled',
    label: 'Settled',
    tone: 'good',
    rank: 70,
    metadata: { is_active_lifecycle: false },
  },
);
Object.assign(lookups, {
  marketplace_work_package_status: [
    { value: 'ready', label: 'Ready', tone: 'info', rank: 10, is_default: true },
    { value: 'in_execution', label: 'In execution', tone: 'info', rank: 20 },
    { value: 'completed', label: 'Completed', tone: 'good', rank: 30 },
    { value: 'settled', label: 'Settled', tone: 'good', rank: 40 },
    { value: 'cancelled', label: 'Cancelled', tone: 'danger', rank: 50 },
  ],
});

for (const contract of marketplace_contracts) {
  const award = marketplace_awards.find((row) => row.id === contract.award_id);
  const offer = marketplace_offers.find((row) => row.id === award?.offer_id);
  Object.assign(contract, {
    created_at: contract.activated_at,
    request_id: offer?.request_id ?? null,
    requester_organization_id: OWN_ORG,
    supplier_organization_id: orgOf(contract.supplier_participant_profile_id),
    settlement_mode_key: 'auto_recorded_internal',
    ownership_mode_key: 'origin_tenant',
  });
}

// The partner asked for another price while its pilot week runs.
const pilot = marketplace_contracts.find((row) => row.id === 'mctr_702');
Object.assign(pilot, {
  status: 'executing',
  pending_change: {
    id: 'mchg_702',
    amount: 10400,
    notes: null,
    reason: 'Two extra stops each day',
    proposed_by_organization_id: pilot.supplier_organization_id,
    proposed_at: '2026-04-25T10:00:00Z',
  },
});

export const marketplace_contract_amounts = {
  mctr_701: 126000,
  mctr_702: 9600,
  mctr_703: 13600,
  mctr_704: 7560,
  mctr_705: 1840,
};

function workPackage(id, contractId, title, status, completedAt, metadata = {}) {
  const contract = marketplace_contracts.find((row) => row.id === contractId);
  return {
    id,
    contract_id: contractId,
    award_id: contract.award_id,
    request_id: contract.request_id,
    requester_organization_id: contract.requester_organization_id,
    supplier_organization_id: contract.supplier_organization_id,
    supplier_participant_profile_id: contract.supplier_participant_profile_id,
    materializer_key: 'manual_bridge',
    materialization_state: 'materialized',
    status,
    summary: { title },
    execution_ref: {},
    metadata,
    materialized_at: contract.activated_at,
    completed_at: completedAt,
    cancelled_at: null,
    settlement_reversed_at: metadata.settlement_reversal?.reversed_at ?? null,
    created_at: contract.activated_at,
    updated_at: completedAt ?? contract.activated_at,
  };
}

export const marketplace_work_packages = [
  workPackage('mwp_601', 'mctr_701', 'RUH → DMM truckload', 'completed', '2026-04-25T15:00:00Z'),
  workPackage('mwp_602', 'mctr_702', 'RUH ↔ JED pilot week', 'in_execution', null),
  workPackage('mwp_603', 'mctr_703', 'DMM ↔ JUB hazmat haul', 'completed', '2026-04-25T17:00:00Z'),
  workPackage('mwp_604', 'mctr_704', 'MED → RUH overnight', 'settled', '2026-04-22T21:00:00Z', {
    settlement: { settled_at: '2026-04-23T08:00:00Z', amount: 7560, currency: 'SAR' },
  }),
  workPackage('mwp_605', 'mctr_705', 'JED → MED cold chain', 'completed', '2026-04-24T12:00:00Z', {
    settlement: { settled_at: '2026-04-24T14:00:00Z', amount: 1840, currency: 'SAR' },
    settlement_reversal: { reversed_at: '2026-04-25T09:00:00Z', reason: 'Billed twice for one haul' },
  }),
];

/** One company's half of a settlement: the event that holds the amount and the posted batch. */
export function settlementEntry({ work, side, reversed, at, amount, reason }) {
  const requester = side === 'requester';
  const direction = requester === reversed ? 'credit' : 'debit';
  const organizationId = requester ? work.requester_organization_id : work.supplier_organization_id;
  const suffix = `${work.id}_${side}${reversed ? '_reversal' : ''}`;
  const metadata = {
    marketplace_contract_id: work.contract_id,
    marketplace_work_package_id: work.id,
    ...(reason ? { reason } : {}),
  };
  return {
    event: {
      id: `mfe_${suffix}`,
      organization_id: organizationId,
      event_type: `marketplace_${requester ? 'payable' : 'receivable'}_${reversed ? 'reversal' : 'recorded'}`,
      direction,
      amount,
      currency: 'SAR',
      subject_type: 'marketplace_contract',
      subject_id: work.contract_id,
      occurred_at: at,
      metadata: { ...metadata, role: side },
    },
    batch: {
      id: `msb_${suffix}`,
      organization_id: organizationId,
      kind: requester ? 'billing' : 'payout',
      scope_type: 'marketplace_contract',
      subject_type: 'marketplace_contract',
      subject_id: work.contract_id,
      status: 'posted',
      status_reason: null,
      window_start_at: at,
      window_end_at: at,
      metadata: { ...metadata, direction },
      created_at: at,
      updated_at: at,
    },
  };
}

const past = [
  { id: 'mwp_604', reversed: false, at: '2026-04-23T08:00:00Z' },
  { id: 'mwp_605', reversed: false, at: '2026-04-24T14:00:00Z' },
  { id: 'mwp_605', reversed: true, at: '2026-04-25T09:00:00Z', reason: 'Billed twice for one haul' },
].flatMap(({ id, ...entry }) => {
  const work = marketplace_work_packages.find((row) => row.id === id);
  const amount = marketplace_contract_amounts[work.contract_id];
  return ['requester', 'supplier'].map((side) => settlementEntry({ work, side, amount, ...entry }));
});

export const marketplace_contract_finance_events = past.map((entry) => entry.event);
/** The list shows a company only its own half, as the row policy does. */
export const marketplace_settlement_batches = past
  .map((entry) => entry.batch)
  .filter((batch) => batch.organization_id === OWN_ORG);
