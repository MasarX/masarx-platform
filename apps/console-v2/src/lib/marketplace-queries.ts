// Hooks for the marketplace requests, private pools and partner work screens.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from './api';
import { seed } from './data-source';
import * as market from './data-source/marketplace-requests';
import { recs, str, toMarketplaceError, type Rec } from './data-source/marketplace-requests';

export { MarketplaceError } from './data-source/marketplace-requests';

const ROOT = 'marketplace_work';
/** Lists that show what these actions change. */
const LISTS = [
  'marketplace_requests',
  'marketplace_offers',
  'marketplace_awards',
  'marketplace_contracts',
  'marketplace_work_packages',
  'marketplace_participants',
  'marketplace_participant_profiles',
];

export const useRequestWorkspace = (requestId: string) =>
  useQuery({
    queryKey: [ROOT, 'request', requestId],
    queryFn: () => market.readRequestWorkspace(requestId),
    retry: false,
  });
export const useRequestKinds = () =>
  useQuery({ queryKey: [ROOT, 'kinds'], queryFn: market.readRequestKinds, retry: false });
export const useVisibilityPolicy = (organizationId: string | undefined, kindKey: string) =>
  useQuery({
    queryKey: [ROOT, 'visibility', organizationId, kindKey],
    queryFn: () => market.readVisibilityPolicy(organizationId!, kindKey),
    enabled: Boolean(organizationId && kindKey),
    retry: false,
  });
export const useMatches = (requestId: string) =>
  useQuery({
    queryKey: [ROOT, 'matches', requestId],
    queryFn: () => market.readMatches(requestId),
    retry: false,
  });
export const usePriceSuggestion = (kindKey: string, details: Rec) =>
  useQuery({
    queryKey: [ROOT, 'price', kindKey, details],
    queryFn: () => market.readPriceSuggestion(kindKey, details),
    enabled: Boolean(kindKey),
    retry: false,
  });
export const usePrivatePools = (enabled: boolean) =>
  useQuery({ queryKey: [ROOT, 'pools'], queryFn: market.readPrivatePools, enabled, retry: false });
export const useWorkboard = (enabled: boolean) =>
  useQuery({ queryKey: [ROOT, 'workboard'], queryFn: market.readWorkboard, enabled, retry: false });
export function useOrganizationNames(ids: string[]) {
  const wanted = [...new Set(ids.filter(Boolean))].sort();
  return useQuery({
    queryKey: [ROOT, 'names', wanted],
    queryFn: () => market.readOrganizationNames(wanted),
    enabled: wanted.length > 0,
    retry: false,
  });
}

export interface Partner extends Rec {
  id: string;
  organization_id: string;
  name: string;
  status: string;
}
/** The partner list. Demo rows keep the organization on a second table. */
export const usePartners = (enabled = true) =>
  useQuery({
    queryKey: [ROOT, 'partners'],
    queryFn: async (): Promise<Partner[]> => {
      const { rows } = await api.ui_list_resource_complete('marketplace_participants');
      return rows.map((row) => {
        const twin = recs(seed.marketplace_participant_profiles).find((profile) => profile.id === row.id);
        const full = { ...twin, ...row };
        return {
          ...full,
          id: str(full.id),
          organization_id: str(full.organization_id),
          name: str(full.display_name) || str(full.legal_name),
          status: str(full.status),
        };
      });
    },
    enabled,
    retry: false,
  });

/** Runs one marketplace write, then reads every view it can change again. */
export function useMarketplaceAction<Input, Result = unknown>(action: (input: Input) => Promise<Result>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: action,
    // Also after a refusal: it usually means the screen shows an older state than the server.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: [ROOT] }),
        ...LISTS.map((resource) => queryClient.invalidateQueries({ queryKey: ['list', resource] })),
      ]),
  });
}

/** Never answer terms the partner has changed since. An award also names the version, so the server checks it again. */
async function assertOfferUnchanged(requestId: string, offer: Rec): Promise<void> {
  const fresh = await market.readRequestWorkspace(requestId);
  const current = recs(fresh.offers).find((entry) => entry.id === offer.id);
  if (!current || current.updated_at !== offer.updated_at) throw new market.MarketplaceError('offer_changed');
}

export async function awardOffer(input: {
  requestId: string;
  offer: Rec;
  terms: Rec;
  reason: string | null;
}) {
  await assertOfferUnchanged(input.requestId, input.offer);
  const offerId = str(input.offer.id);
  try {
    await api.marketplace_award_offer_v1({
      offer_id: offerId,
      ...(input.reason ? { award_reason: input.reason } : {}),
      // The award terms become the contract, so the offer's own terms go with it.
      award_terms: input.terms,
      ...(str(input.offer.updated_at) ? { expected_updated_at: str(input.offer.updated_at) } : {}),
      metadata: { source: 'console_v2.marketplace.award' },
    });
  } catch (error) {
    throw toMarketplaceError(error);
  }
  market.keepDemoAward(offerId, input.terms, input.reason);
}

export async function counterOffer(input: {
  requestId: string;
  offer: Rec;
  terms: Rec;
  pricing: Rec;
  message: string | null;
}) {
  await assertOfferUnchanged(input.requestId, input.offer);
  await market.counterOffer({
    offerId: str(input.offer.id),
    message: input.message,
    terms: input.terms,
    pricing: input.pricing,
    expiresAt: str(input.offer.expires_at) || null,
  });
}

export interface NewRequest {
  kindKey: string;
  title: string;
  summary: string | null;
  details: Rec;
  pool: string[];
  expiresAt: string | null;
  /** Null keeps it as a draft. */
  visibility: string | null;
}
/** Saves the request, then posts it. A request that saved but did not post is a draft, never a failure to repeat. */
export async function createRequest(
  input: NewRequest,
): Promise<{ id: string; posted: boolean; error?: Error }> {
  const fields = {
    request_kind_key: input.kindKey,
    title: input.title,
    summary: input.summary ?? undefined,
    request_details: input.details,
    private_pool: input.pool,
    expires_at: input.expiresAt,
    metadata: { source: 'console_v2.marketplace.create' },
  };
  let created: Rec;
  try {
    created = await api.marketplace_request_create_v1(fields);
  } catch (error) {
    throw toMarketplaceError(error);
  }
  const id = str(created.id) || str(created.marketplace_request_id);
  market.keepDemoRequest(id, fields);
  if (!input.visibility) return { id, posted: created.status === 'published' };
  try {
    // An organization can be set to post every request on its own, to the private pool.
    if (created.status !== 'published') await market.publishRequest(id, input.visibility);
    else if (input.visibility !== 'private_pool') await market.releaseRequest(id, input.visibility);
    return { id, posted: true };
  } catch (error) {
    return { id, posted: created.status === 'published', error: toMarketplaceError(error) };
  }
}
