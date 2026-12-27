// Every marketplace write sends the parameters its database function declares, and a refusal is never a success.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => ({ schema: () => ({ rpc }) }),
  rpc: vi.fn(),
}));

import * as market from '../marketplace-requests';
import { awardOffer, counterOffer, createRequest, type NewRequest } from '@/lib/marketplace-queries';

const answer = (byName: Record<string, unknown>) =>
  rpc.mockImplementation(async (name: string) => ({ data: byName[name] ?? { ok: true }, error: null }));
const sent = (name: string) => rpc.mock.calls.find(([called]) => called === name)?.[1];

beforeEach(() => {
  rpc.mockReset();
  answer({});
});

describe('marketplace writes', () => {
  const terms = { proof_requirements: ['photo'] };
  const pricing = { amount: 40, currency: 'SAR' };
  const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
    [
      'marketplace_request_publish_v1',
      () => market.publishRequest('r1', 'curated_network'),
      { p_request_id: 'r1', p_release_state: 'curated_network' },
    ],
    [
      'marketplace_request_release_v1',
      () => market.releaseRequest('r1', 'public'),
      { p_request_id: 'r1', p_release_state: 'public' },
    ],
    [
      'marketplace_private_pool_upsert_v1',
      () => market.savePrivatePool('r1', ['o1', 'o2'], 'v1'),
      { p_request_id: 'r1', p_private_pool: ['o1', 'o2'], p_expected_updated_at: 'v1' },
    ],
    [
      'marketplace_request_cancel_v1',
      () => market.cancelRequest('r1', 'No longer needed'),
      { p_request_id: 'r1', p_reason: 'No longer needed' },
    ],
    ['marketplace_request_reopen_v1', () => market.reopenRequest('r1'), { p_request_id: 'r1' }],
    [
      'marketplace_request_expire_v1',
      () => market.expireRequest('r1', null),
      { p_request_id: 'r1', p_reason: null },
    ],
    [
      'marketplace_offer_submit_v1',
      () => market.submitOffer({ requestId: 'r1', message: 'Hi', terms, pricing, expiresAt: null }),
      { p_request_id: 'r1', p_message: 'Hi', p_terms: terms, p_pricing: pricing, p_expires_at: null },
    ],
    [
      'marketplace_offer_withdraw_v1',
      () => market.withdrawOffer('f1', null),
      { p_offer_id: 'f1', p_reason: null },
    ],
    [
      'marketplace_award_respond_v1',
      () => market.answerAward({ id: 'a1', award_version: 2 }, { updated_at: 'v7' }, 'reject'),
      {
        p_award_id: 'a1',
        p_decision: 'reject',
        p_expected_version: 2,
        p_expected_offer_updated_at: 'v7',
      },
    ],
    [
      'marketplace_provider_opt_in_v1',
      () => market.joinAsPartner('Demo Fleet'),
      { p_display_name: 'Demo Fleet', p_profile: {}, p_capabilities: [] },
    ],
    [
      'marketplace_availability_upsert_v1',
      () =>
        market.saveAvailability({
          id: 'w1',
          startsAt: 's',
          endsAt: 'e',
          status: 'available',
          capacity: { vehicles: 2 },
          metadata: {},
        }),
      {
        p_availability_id: 'w1',
        p_starts_at: 's',
        p_ends_at: 'e',
        p_availability_status: 'available',
        p_capacity: { vehicles: 2 },
      },
    ],
    [
      'marketplace_work_package_complete_v1',
      () => market.completeWork('p1', { proof_quality: 5 }),
      { p_work_package_id: 'p1', p_proof: { proof_quality: 5 } },
    ],
  ];
  it.each(cases)('%s', async (name, run, payload) => {
    await run();
    expect(sent(name)).toMatchObject(payload);
    answer({ [name]: { ok: false, error: { code: 'request_not_open' } } });
    await expect(run()).rejects.toMatchObject({ code: 'request_not_open' });
    answer({ [name]: {} });
    await expect(run()).rejects.toMatchObject({ code: 'failed' });
  });

  it('names a missing permission', async () => {
    rpc.mockResolvedValue({
      data: null,
      error: { message: 'marketplace_requests.read capability required' },
    });
    await expect(market.readRequestWorkspace('r1')).rejects.toMatchObject({ code: 'not_allowed' });
  });
});

describe('awards and counter offers', () => {
  const offer = {
    id: 'f1',
    updated_at: 'v1',
    expires_at: '2027-01-01T00:00:00Z',
    terms: { service_level: 'express' },
  };
  const workspace = (updated_at: string) => ({
    marketplace_request_workspace_v1: { ok: true, offers: [{ ...offer, updated_at }] },
    marketplace_award_offer_v1: { ok: true, id: 'a1', status: 'pending_acceptance' },
  });

  it('awards with the terms the partner offered', async () => {
    answer(workspace('v1'));
    await awardOffer({ requestId: 'r1', offer, terms: offer.terms, reason: 'Best price' });
    expect(sent('marketplace_award_offer_v1')).toMatchObject({
      p_offer_id: 'f1',
      p_award_reason: 'Best price',
      p_award_terms: { service_level: 'express' },
      p_expected_updated_at: 'v1',
    });
  });

  it('keeps the closing time of a countered offer', async () => {
    answer(workspace('v1'));
    await counterOffer({ requestId: 'r1', offer, terms: offer.terms, pricing: { amount: 9 }, message: null });
    expect(sent('marketplace_offer_counter_v1')).toMatchObject({
      p_offer_id: 'f1',
      p_pricing: { amount: 9 },
      p_expires_at: offer.expires_at,
    });
  });

  it('does not award an offer that changed since it was shown', async () => {
    answer(workspace('v2'));
    await expect(awardOffer({ requestId: 'r1', offer, terms: {}, reason: null })).rejects.toMatchObject({
      code: 'offer_changed',
    });
    expect(sent('marketplace_award_offer_v1')).toBeUndefined();
  });
});

describe('a new request', () => {
  const input: NewRequest = {
    kindKey: 'capacity_block',
    title: 'Riyadh vans',
    summary: null,
    details: { city: 'Riyadh' },
    pool: ['o1'],
    expiresAt: null,
    visibility: 'private_pool',
  };

  it('is saved, then posted', async () => {
    answer({ marketplace_request_create_v1: { ok: true, id: 'r9', status: 'draft' } });
    await expect(createRequest(input)).resolves.toEqual({ id: 'r9', posted: true });
    expect(sent('marketplace_request_create_v1')).toMatchObject({
      p_request_kind_key: 'capacity_block',
      p_title: 'Riyadh vans',
      p_request_details: { city: 'Riyadh' },
      p_private_pool: ['o1'],
    });
    expect(sent('marketplace_request_publish_v1')).toEqual({
      p_request_id: 'r9',
      p_release_state: 'private_pool',
    });
  });

  it('stays a draft when posting is refused, and says so', async () => {
    answer({
      marketplace_request_create_v1: { ok: true, id: 'r9', status: 'draft' },
      marketplace_request_publish_v1: { ok: false, error: { code: 'public_release_blocked' } },
    });
    await expect(createRequest({ ...input, visibility: 'public' })).resolves.toMatchObject({
      id: 'r9',
      posted: false,
      error: { code: 'public_release_blocked' },
    });
  });

  it('is only shared more widely when the organization posts it on its own', async () => {
    answer({ marketplace_request_create_v1: { ok: true, id: 'r9', status: 'published' } });
    await createRequest({ ...input, visibility: 'curated_network' });
    expect(sent('marketplace_request_publish_v1')).toBeUndefined();
    expect(sent('marketplace_request_release_v1')).toMatchObject({ p_release_state: 'curated_network' });
  });
});
