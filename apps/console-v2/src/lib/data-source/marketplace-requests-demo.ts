// Demo answers for the marketplace functions, over the synthetic seed rows. Writes change those rows, so the
// lists and the workspace agree until the page reloads. Nothing here runs against a live backend.
import { nextResourceId, seed } from '../data-source';
import { rec, recs, str, type Rec } from './marketplace-values';

const OWN = 'org_rashed';
const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const now = () => new Date().toISOString();
const ok = (extra: Rec = {}): Rec => ({ ok: true, ...extra });
const refuse = (code: string): Rec => ({ ok: false, error: { code } });

/** The seed keeps older status names; the server's names are the ones the screens know. */
const REQUEST_STATUS: Record<string, string> = {
  open: 'published',
  in_review: 'negotiation',
  closed: 'expired',
};
const OFFER_STATUS: Record<string, string> = {
  pending: 'submitted',
  shortlisted: 'submitted',
  awarded: 'accepted',
};
const statusOf = (row: Rec, names: Record<string, string>) => names[str(row.status)] ?? str(row.status);
const OPEN = ['published', 'negotiation'];

const rows = (key: string): Rec[] => (seed[key] ??= []) as Rec[];
const profiles = () => rows('marketplace_participant_profiles');
const orgOf = (profileId: unknown) =>
  str(profiles().find((profile) => profile.id === profileId)?.organization_id) || str(profileId);

const NAMES: Rec = {
  [OWN]: 'Demo operator',
  org_demo_retail: 'Demo Retail',
  org_demo_pharmacy: 'Demo Pharmacy',
};
function namesOf(ids: string[]): Rec {
  return Object.fromEntries(
    ids.flatMap((id) => {
      const name =
        str(profiles().find((profile) => profile.organization_id === id)?.display_name) || NAMES[id];
      return name ? [[id, name]] : [];
    }),
  );
}

function requestView(row: Rec): Rec {
  const status = statusOf(row, REQUEST_STATUS);
  const details = rec(row.request_details);
  return {
    summary: null,
    release_state: 'private_pool',
    created_at: row.opened_at ?? row.published_at,
    updated_at: row.published_at ?? row.opened_at,
    ...row,
    status,
    title: str(row.title) || str(details.lane),
    request_details: details,
    private_pool: row.private_pool ?? [
      ...new Set(offersOf(str(row.id)).map((offer) => str(offer.supplier_organization_id))),
    ],
    expires_at: row.expires_at ?? (OPEN.includes(status) ? inHours(30) : null),
  };
}
function offerView(row: Rec): Rec {
  const pricing = rec(row.pricing);
  return {
    ...row,
    status: statusOf(row, OFFER_STATUS),
    supplier_organization_id: row.supplier_organization_id ?? orgOf(row.supplier_participant_profile_id),
    pricing: { ...pricing, amount: pricing.amount ?? pricing.price },
    terms: rec(row.terms),
    updated_at: row.updated_at ?? row.submitted_at,
  };
}
function offersOf(requestId: string): Rec[] {
  return rows('marketplace_offers')
    .filter((row) => row.request_id === requestId)
    .map(offerView);
}
const ownRequest = (id: unknown) => rows('marketplace_requests').find((row) => row.id === id);
const offerRow = (id: unknown) => rows('marketplace_offers').find((row) => row.id === id);
function change(row: Rec, next: Rec): Rec {
  Object.assign(row, next, { updated_at: now() });
  return ok({ id: row.id, status: row.status });
}
/** Changes the request when its status allows it, otherwise answers with the server's refusal. */
function changeRequest(id: unknown, from: string[], code: string, next: Rec | ((view: Rec) => Rec)): Rec {
  const row = ownRequest(id);
  if (!row) return refuse('request_not_found');
  const view = requestView(row);
  if (!from.includes(str(view.status))) return refuse(code);
  return change(row, typeof next === 'function' ? next(view) : next);
}

const KIND_SCHEMA = {
  type: 'object',
  required: ['lane', 'service_date'],
  properties: {
    lane: { type: 'string' },
    service_date: { type: 'string', format: 'date' },
    shipment_count: { type: 'integer', minimum: 1 },
    required_capabilities: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
};

// ---------- The demo organization as a partner ----------
interface Partner {
  profile: Rec | null;
  requests: Rec[];
  offers: Rec[];
  awards: Rec[];
  contracts: Rec[];
  work: Rec[];
  availability: Rec[];
}
const partner: Partner = {
  profile: null,
  requests: [],
  offers: [],
  awards: [],
  contracts: [],
  work: [],
  availability: [],
};
function join(displayName: string): void {
  const today = now().slice(0, 10);
  const request = (id: string, requester: string, title: string, status: string, details: Rec): Rec => ({
    id,
    title,
    status,
    summary: null,
    requester_organization_id: requester,
    request_kind_key: 'same_day_capacity',
    release_state: 'private_pool',
    private_pool: [OWN],
    request_details: { service_date: today, ...details },
    published_at: inHours(-5),
    created_at: inHours(-5),
    updated_at: inHours(-5),
    expires_at: inHours(20),
  });
  partner.profile = {
    id: 'mpp_demo_operator',
    organization_id: OWN,
    display_name: displayName,
    participant_type_key: 'provider_tenant',
    status: 'approved',
    compliance_state: 'approved',
    listing_status: 'private',
  };
  partner.requests = [
    request('mreq_demo_1', 'org_demo_retail', 'RUH North', 'published', { shipment_count: 40 }),
    request('mreq_demo_2', 'org_demo_pharmacy', 'JED Central', 'published', { shipment_count: 12 }),
    request('mreq_demo_3', 'org_demo_retail', 'DMM Coast', 'award_pending_acceptance', {
      shipment_count: 25,
    }),
  ];
  const deal = {
    request_id: 'mreq_demo_3',
    requester_organization_id: 'org_demo_retail',
    supplier_organization_id: OWN,
    created_at: inHours(-1),
  };
  partner.offers = [
    {
      ...deal,
      id: 'mof_demo_1',
      status: 'submitted',
      pricing: { amount: 450, currency: 'SAR' },
      terms: { proof_requirements: ['photo'] },
      submitted_at: inHours(-3),
      updated_at: inHours(-3),
    },
  ];
  partner.awards = [
    {
      ...deal,
      id: 'mawd_demo_1',
      offer_id: 'mof_demo_1',
      status: 'pending_acceptance',
      award_terms: { proof_requirements: ['photo'] },
      expires_at: inHours(12),
    },
  ];
}
const allOffers = () => [...rows('marketplace_offers'), ...partner.offers];

export function addDemoRequest(id: string, input: Rec): void {
  rows('marketplace_requests').unshift({
    id,
    organization_id: OWN,
    requester_organization_id: OWN,
    request_kind: input.request_kind_key,
    request_kind_key: input.request_kind_key,
    title: input.title,
    summary: input.summary ?? null,
    request_details: input.request_details,
    payload: input.request_details,
    private_pool: input.private_pool ?? [],
    expires_at: input.expires_at ?? inHours(24),
    release_state: 'private_pool',
    status: 'draft',
    created_at: now(),
    updated_at: now(),
  });
}
export function addDemoAward(offerId: string, terms: Rec, reason: string | null): void {
  const row = offerRow(offerId);
  const request = ownRequest(row?.request_id);
  if (!row || !request) return;
  const view = offerView(row);
  change(row, { status: 'accepted' });
  change(request, { status: 'award_pending_acceptance', awarded_offer_id: offerId });
  rows('marketplace_awards').push({
    id: nextResourceId('marketplace_award'),
    request_id: request.id,
    offer_id: offerId,
    supplier_participant_profile_id: row.supplier_participant_profile_id,
    supplier_organization_id: view.supplier_organization_id,
    requester_organization_id: OWN,
    award_reason: reason,
    award_terms: terms,
    status: 'pending_acceptance',
    created_at: now(),
  });
}

export const marketplaceDemo = {
  marketplace_request_workspace_v1({ p_request_id }: Rec): Rec {
    const row = ownRequest(p_request_id) ?? partner.requests.find((entry) => entry.id === p_request_id);
    if (!row) return refuse('request_not_found');
    const request = requestView(row);
    const id = str(row.id);
    const offers = [...offersOf(id), ...partner.offers.filter((offer) => offer.request_id === id)];
    const offerIds = offers.map((offer) => offer.id);
    const awards = [...rows('marketplace_awards'), ...partner.awards]
      .filter((award) => offerIds.includes(award.offer_id))
      .map((award) => ({
        ...award,
        supplier_organization_id:
          award.supplier_organization_id ?? orgOf(award.supplier_participant_profile_id),
      }));
    const awardIds = awards.map((award) => (award as Rec).id);
    const pool = (request.private_pool as string[]) ?? [];
    return ok({
      request,
      request_kind: { kind_key: request.request_kind_key },
      offers,
      awards,
      contracts: [...rows('marketplace_contracts'), ...partner.contracts].filter((contract) =>
        awardIds.includes(contract.award_id),
      ),
      work_packages: partner.work.filter((work) => work.request_id === id),
      disputes: [],
      organization_names: namesOf([
        str(request.requester_organization_id),
        ...pool,
        ...offers.map((offer) => str(offer.supplier_organization_id)),
      ]),
    });
  },
  marketplace_request_kind_catalog_v1(): Rec {
    return {
      request_kinds: rows('marketplace_request_kinds').map((kind) => ({
        kind_key: kind.kind_key,
        label: kind.label,
        payload_schema: KIND_SCHEMA,
      })),
      request_policy: { request_defaults: { expire_hours: 24 } },
    };
  },
  marketplace_visibility_policy_v1: (): Rec => ({
    allow_curated_network_release: true,
    allow_public_release: false,
  }),
  marketplace_matching_suggestions_v1({ p_request_id }: Rec): Rec {
    const pool = (requestView(ownRequest(p_request_id) ?? {}).private_pool as string[]) ?? [];
    return ok({
      matches: profiles()
        .filter((profile) => profile.status === 'approved')
        .map((profile) => ({
          participant_profile_id: profile.id,
          organization_id: profile.organization_id,
          display_name: profile.display_name,
          score: profile.rating_overall,
          private_pool_match: pool.includes(str(profile.organization_id)),
        })),
    });
  },
  marketplace_pricing_suggestion_v1({ p_request_kind_key }: Rec): Rec {
    const ids = rows('marketplace_requests')
      .filter((request) => request.request_kind_key === p_request_kind_key)
      .map((request) => request.id);
    const amounts = rows('marketplace_offers')
      .filter((offer) => ids.includes(offer.request_id))
      .map((offer) => Number(rec(offerView(offer).pricing).amount))
      .filter(Number.isFinite);
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    return ok({
      observations: {
        offer_count: amounts.length,
        average_total_amount: amounts.length ? total / amounts.length : null,
        currency: 'SAR',
        rate_basis: null,
      },
    });
  },
  marketplace_private_pools_workspace_v1(): Rec {
    const requests = rows('marketplace_requests').map(requestView);
    const pools = requests.flatMap((request) => {
      const members = (request.private_pool as string[]) ?? [];
      const names = namesOf(members);
      return members.map((id) => ({
        request_id: request.id,
        request_title: request.title,
        request_kind_key: request.request_kind_key,
        status: request.status,
        release_state: request.release_state,
        requester_organization_id: OWN,
        requester_organization_name: NAMES[OWN],
        supplier_organization_id: id,
        supplier_organization_name: names[id] ?? null,
        created_at: request.created_at,
        updated_at: request.updated_at,
      }));
    });
    return ok({
      summary: {
        request_count: new Set(pools.map((pool) => pool.request_id)).size,
        membership_count: pools.length,
      },
      private_pools: pools,
    });
  },
  marketplace_provider_workboard_v1: (): Rec =>
    ok({
      participant_profile: partner.profile,
      join_request: null,
      visible_requests: partner.requests,
      offers: partner.offers,
      awards: partner.awards,
      contracts: partner.contracts,
      work_packages: partner.work,
      availability_windows: partner.availability,
    }),
  marketplace_organization_names_v1: ({ p_organization_ids }: Rec): Rec =>
    namesOf((p_organization_ids as string[]) ?? []),

  marketplace_request_publish_v1: ({ p_request_id, p_release_state }: Rec): Rec =>
    changeRequest(p_request_id, ['draft'], 'request_not_open', {
      status: 'published',
      release_state: p_release_state ?? 'private_pool',
      published_at: now(),
    }),
  marketplace_request_release_v1: ({ p_request_id, p_release_state }: Rec): Rec =>
    changeRequest(p_request_id, OPEN, 'request_not_open', { release_state: p_release_state }),
  marketplace_private_pool_upsert_v1: ({ p_request_id, p_private_pool }: Rec): Rec =>
    changeRequest(p_request_id, ['draft', ...OPEN], 'request_not_mutable', { private_pool: p_private_pool }),
  marketplace_request_cancel_v1: ({ p_request_id, p_reason }: Rec): Rec =>
    changeRequest(p_request_id, ['draft', ...OPEN], 'request_not_cancellable', {
      status: 'cancelled',
      closed_at: now(),
      decision_metadata: { cancel_reason: p_reason },
    }),
  marketplace_request_reopen_v1: ({ p_request_id }: Rec): Rec =>
    changeRequest(p_request_id, ['cancelled', 'expired'], 'request_not_reopenable', {
      status: 'published',
      published_at: now(),
      closed_at: null,
      expires_at: inHours(24),
    }),
  marketplace_request_expire_v1: ({ p_request_id }: Rec): Rec => {
    const result = changeRequest(
      p_request_id,
      [...OPEN, 'award_pending_acceptance'],
      'request_not_expirable',
      {
        status: 'expired',
        closed_at: now(),
      },
    );
    if (result.ok) {
      for (const offer of rows('marketplace_offers')) {
        const waiting = ['submitted', 'countered'].includes(statusOf(offer, OFFER_STATUS));
        if (offer.request_id === p_request_id && waiting) change(offer, { status: 'expired' });
      }
    }
    return result;
  },
  marketplace_offer_counter_v1: ({ p_offer_id, p_message, p_terms, p_pricing }: Rec): Rec => {
    const row = offerRow(p_offer_id);
    if (!row) return refuse('offer_not_found');
    return change(row, {
      status: 'countered',
      message: p_message,
      terms: p_terms,
      pricing: { ...rec(p_pricing), price: rec(p_pricing).amount },
      responded_at: now(),
    });
  },

  marketplace_provider_opt_in_v1: ({ p_display_name }: Rec): Rec => {
    join(str(p_display_name));
    return ok({ status: 'approved', participant_profile_id: partner.profile?.id });
  },
  marketplace_offer_submit_v1: ({ p_request_id, p_message, p_terms, p_pricing }: Rec): Rec => {
    const request = partner.requests.find((entry) => entry.id === p_request_id);
    if (!request) return refuse('request_not_found');
    if (!OPEN.includes(str(request.status))) return refuse('request_not_open');
    const id = str(partner.offers.find((offer) => offer.request_id === p_request_id)?.id);
    const offer: Rec = {
      id: id || nextResourceId('marketplace_offer'),
      request_id: p_request_id,
      supplier_organization_id: OWN,
      status: 'submitted',
      message: p_message,
      terms: p_terms,
      pricing: p_pricing,
      submitted_at: now(),
      updated_at: now(),
    };
    partner.offers = [offer, ...partner.offers.filter((entry) => entry.request_id !== p_request_id)];
    change(request, { status: 'negotiation' });
    return ok({ id: offer.id, status: 'submitted' });
  },
  marketplace_offer_withdraw_v1: ({ p_offer_id }: Rec): Rec => {
    const offer = allOffers().find((entry) => entry.id === p_offer_id);
    return offer ? change(offer, { status: 'withdrawn', withdrawn_at: now() }) : refuse('offer_not_found');
  },
  marketplace_award_respond_v1: ({ p_award_id, p_decision }: Rec): Rec => {
    const award = partner.awards.find((entry) => entry.id === p_award_id);
    if (!award) return refuse('award_not_found');
    if (award.status !== 'pending_acceptance') return refuse('award_not_pending');
    const request = partner.requests.find((entry) => entry.id === award.request_id) ?? {};
    if (p_decision === 'reject') {
      change(request, { status: 'published' });
      return change(award, { status: 'rejected', rejected_at: now() });
    }
    const contract: Rec = {
      ...award,
      id: nextResourceId('marketplace_contract'),
      award_id: award.id,
      status: 'active',
      terms: award.award_terms,
      activated_at: now(),
    };
    partner.contracts = [contract, ...partner.contracts];
    partner.work = [
      {
        ...award,
        id: nextResourceId('marketplace_work_package'),
        award_id: award.id,
        contract_id: contract.id,
        status: 'ready',
        summary: { title: request.title, request_kind_key: request.request_kind_key },
        materialized_at: now(),
      },
      ...partner.work,
    ];
    change(request, { status: 'provider_accepted' });
    return change(award, { status: 'accepted', accepted_at: now() });
  },
  marketplace_availability_upsert_v1: (args: Rec): Rec => {
    if (!partner.profile) return refuse('participant_not_found');
    if (Date.parse(str(args.p_ends_at)) <= Date.parse(str(args.p_starts_at)))
      return refuse('invalid_time_window');
    const row: Rec = {
      id: args.p_availability_id,
      starts_at: args.p_starts_at,
      ends_at: args.p_ends_at,
      availability_status: args.p_availability_status,
      capacity: args.p_capacity,
      metadata: args.p_metadata,
    };
    partner.availability = [row, ...partner.availability.filter((entry) => entry.id !== row.id)];
    return ok(row);
  },
  marketplace_work_package_complete_v1: ({ p_work_package_id }: Rec): Rec => {
    const work = recs(partner.work).find((entry) => entry.id === p_work_package_id);
    return work
      ? change(work, { status: 'completed', completed_at: now() })
      : refuse('work_package_not_found');
  },
};
