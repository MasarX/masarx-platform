// Marketplace requests, private pools and partner work over the `api.marketplace_*` functions.
// Every call answers with the server's record, or throws a MarketplaceError that names the refusal.
import { liveRpc, liveRpcTarget, sleep } from '../data-source';
import { addDemoAward, addDemoRequest, marketplaceDemo } from './marketplace-requests-demo';
import { rec, recs, str, type Rec } from './marketplace-values';

export { rec, recs, str, type Rec };

/** The server refused, and `code` says why. `not_allowed` stands for every missing permission. */
export class MarketplaceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** A raised error carries either a refusal code or a sentence about the missing permission. */
export function toMarketplaceError(error: unknown): Error {
  if (error instanceof MarketplaceError) return error;
  const message = error instanceof Error ? error.message.trim() : '';
  if (/capability|permission|access_denied|not_authorized|forbidden/i.test(message)) {
    return new MarketplaceError('not_allowed');
  }
  if (/^[a-z]+(_[a-z0-9]+)+$/.test(message)) return new MarketplaceError(message);
  return error instanceof Error ? error : new Error('failed');
}

type DemoCall = keyof typeof marketplaceDemo;

async function call(name: DemoCall, args: Rec, wrote: boolean): Promise<Rec> {
  let result: Rec;
  try {
    const live = await liveRpc<Rec>(name, args);
    if (live) result = rec(live.data);
    else {
      await sleep(40);
      result = marketplaceDemo[name](args);
    }
  } catch (error) {
    throw toMarketplaceError(error);
  }
  // A read may answer without `ok`; a write that does not say `ok: true` is not a success.
  if (result.ok === false || (wrote && result.ok !== true)) {
    throw new MarketplaceError(str(rec(result.error).code) || 'failed');
  }
  return result;
}
const read = (name: DemoCall, args: Rec = {}) => call(name, args, false);
const write = (name: DemoCall, args: Rec) => call(name, args, true);

const source = (action: string) => ({ source: `console_v2.marketplace.${action}` });

// ---------- Reads ----------
export const readRequestWorkspace = (requestId: string) =>
  read('marketplace_request_workspace_v1', { p_request_id: requestId });
export const readRequestKinds = () =>
  read('marketplace_request_kind_catalog_v1', { p_context: {}, p_include_inactive: false });
export const readVisibilityPolicy = (organizationId: string, kindKey: string) =>
  read('marketplace_visibility_policy_v1', {
    p_context: { organization_id: organizationId, request_kind_key: kindKey },
  });
export const readMatches = (requestId: string) =>
  read('marketplace_matching_suggestions_v1', { p_request_id: requestId, p_limit: 10 });
export const readPriceSuggestion = (kindKey: string, details: Rec) =>
  read('marketplace_pricing_suggestion_v1', {
    p_request_kind_key: kindKey,
    p_request_details: details,
    p_terms: {},
  });
/** Without a requester the server uses the signed-in organization. */
export const readPrivatePools = () =>
  read('marketplace_private_pools_workspace_v1', { p_requester_organization_id: null });
export const readWorkboard = () => read('marketplace_provider_workboard_v1', { p_include_closed: false });
export const readOrganizationNames = (organizationIds: string[]) =>
  read('marketplace_organization_names_v1', { p_organization_ids: organizationIds });

// ---------- Requests ----------
export const publishRequest = (requestId: string, releaseState: string) =>
  write('marketplace_request_publish_v1', { p_request_id: requestId, p_release_state: releaseState });
export const releaseRequest = (requestId: string, releaseState: string) =>
  write('marketplace_request_release_v1', {
    p_request_id: requestId,
    p_release_state: releaseState,
    p_metadata: source('release'),
  });
/** `updatedAt` is the version on screen: the server refuses the change when somebody else saved first. */
export const savePrivatePool = (requestId: string, organizationIds: string[], updatedAt: string | null) =>
  write('marketplace_private_pool_upsert_v1', {
    p_request_id: requestId,
    p_private_pool: organizationIds,
    p_metadata: source('private_pool'),
    p_expected_updated_at: updatedAt,
  });
export const cancelRequest = (requestId: string, reason: string | null) =>
  write('marketplace_request_cancel_v1', { p_request_id: requestId, p_reason: reason });
export const reopenRequest = (requestId: string) =>
  write('marketplace_request_reopen_v1', { p_request_id: requestId, p_metadata: source('reopen') });
export const expireRequest = (requestId: string, reason: string | null) =>
  write('marketplace_request_expire_v1', {
    p_request_id: requestId,
    p_reason: reason,
    p_metadata: source('expire'),
  });
export const counterOffer = (input: {
  offerId: string;
  message: string | null;
  terms: Rec;
  pricing: Rec;
  expiresAt: string | null;
}) =>
  write('marketplace_offer_counter_v1', {
    p_offer_id: input.offerId,
    p_message: input.message,
    p_terms: input.terms,
    p_pricing: input.pricing,
    p_expires_at: input.expiresAt,
    p_metadata: source('counter'),
  });

// ---------- Partner work ----------
export const joinAsPartner = (displayName: string) =>
  write('marketplace_provider_opt_in_v1', {
    p_display_name: displayName,
    p_profile: {},
    p_capabilities: [],
  });
export const submitOffer = (input: {
  requestId: string;
  message: string | null;
  terms: Rec;
  pricing: Rec;
  expiresAt: string | null;
}) =>
  write('marketplace_offer_submit_v1', {
    p_request_id: input.requestId,
    p_message: input.message,
    p_terms: input.terms,
    p_pricing: input.pricing,
    p_expires_at: input.expiresAt,
    p_metadata: source('offer'),
  });
export const withdrawOffer = (offerId: string, reason: string | null) =>
  write('marketplace_offer_withdraw_v1', { p_offer_id: offerId, p_reason: reason });
/** `award` and `offer` as they were on screen: the server refuses the answer when either one changed since. */
export const answerAward = (award: Rec, offer: Rec | undefined, decision: 'approve' | 'reject') =>
  write('marketplace_award_respond_v1', {
    p_award_id: str(award.id),
    p_decision: decision,
    p_metadata: source('award_answer'),
    ...(award.award_version
      ? {
          p_expected_version: award.award_version,
          p_expected_offer_updated_at: str(offer?.updated_at) || null,
        }
      : {}),
  });
export const saveAvailability = (input: {
  id: string;
  startsAt: string;
  endsAt: string;
  status: string;
  capacity: Rec;
  metadata: Rec;
}) =>
  write('marketplace_availability_upsert_v1', {
    p_availability_id: input.id,
    p_starts_at: input.startsAt,
    p_ends_at: input.endsAt,
    p_availability_status: input.status,
    p_capacity: input.capacity,
    p_metadata: input.metadata,
  });
export const completeWork = (workPackageId: string, proof: Rec) =>
  write('marketplace_work_package_complete_v1', {
    p_work_package_id: workPackageId,
    p_proof: proof,
    p_metadata: source('work_complete'),
  });

// ---------- Demo ----------
/** The shared create and award calls keep nothing in demo mode, so the demo workspace records them here. */
export function keepDemoRequest(requestId: string, input: Rec): void {
  if (!liveRpcTarget()) addDemoRequest(requestId, input);
}
export function keepDemoAward(offerId: string, terms: Rec, reason: string | null): void {
  if (!liveRpcTarget()) addDemoAward(offerId, terms, reason);
}
