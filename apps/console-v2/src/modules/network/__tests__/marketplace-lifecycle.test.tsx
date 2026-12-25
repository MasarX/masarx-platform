import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import ar from '@/lib/seed-raw/i18n/areas/ar/marketplace-lifecycle';
import * as adapter from '@/lib/data-source/marketplace-contracts';
import * as requests from '@/lib/data-source/marketplace-requests';
import { ContractRoom } from '../_marketplace-contracts/contract-room';
import { WithdrawAwardDialog } from '../_marketplace-contracts/contract-actions';
import { paymentState } from '../_marketplace-contracts/model';
import { ProviderTab } from '../_marketplace/provider-tab';
import { PriceHint } from '../_marketplace/request-workspace';

const CUSTOMER = 'org_rashed';
const PARTNER = 'org_partner';
const read = ['marketplace.read', 'marketplace_contracts.read'];
const write = [...read, 'marketplace_contracts.write', 'marketplace_awards.write'];

const tenantUser = { access_scope_type: 'tenant' } as never;

const room = (contract: adapter.Json = {}): adapter.Json => ({
  ok: true,
  organization_names: { [CUSTOMER]: 'Demo operator', [PARTNER]: 'Demo vans' },
  contract: {
    id: 'c1',
    status: 'active',
    requester_organization_id: CUSTOMER,
    supplier_organization_id: PARTNER,
    terms: { notes: 'Ring first' },
    ...contract,
  },
  offer: { pricing: { amount: 100, currency: 'SAR' } },
  work_packages: [{ id: 'w1', status: 'ready' }],
});
const change = (by: string) => ({
  id: 'change-1',
  amount: 120,
  notes: null,
  reason: 'Two more stops',
  proposed_by_organization_id: by,
});
const show = (contract: adapter.Json, capabilities = write, locale?: 'ar') => {
  vi.spyOn(adapter, 'marketplace_contract_room_v1').mockResolvedValue(room(contract));
  return renderWithProviders(<ContractRoom contractId="c1" />, {
    identity: { capabilities, user: tenantUser },
    locale,
  });
};

describe('marketplace contract lifecycle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/network/marketplace');
  });

  it('asks for another price with a reason and sends only what changed', async () => {
    const user = userEvent.setup();
    const propose = vi
      .spyOn(adapter, 'marketplace_contract_change_propose_v1')
      .mockResolvedValue({ ok: true });
    show({});
    await user.click(await screen.findByRole('button', { name: 'Ask for a change' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    expect(within(dialog).getByText('Change the price or the notes first.')).toBeInTheDocument();
    expect(within(dialog).getByText('Write a reason.')).toBeInTheDocument();
    const price = within(dialog).getByRole('textbox', { name: 'Price' });
    await user.clear(price);
    await user.type(price, '١٢٠');
    await user.type(within(dialog).getByRole('textbox', { name: /Reason/ }), 'Two more stops');
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(propose.mock.calls[0]?.[0]).toEqual({
        contract_id: 'c1',
        amount: 120,
        notes: null,
        reason: 'Two more stops',
      }),
    );
  });

  it('lets the other company agree, and names the change it read', async () => {
    const user = userEvent.setup();
    const respond = vi
      .spyOn(adapter, 'marketplace_contract_change_respond_v1')
      .mockRejectedValue(new adapter.MarketplaceRefusal('change_not_pending'));
    show({ pending_change: change(PARTNER) });
    expect(await screen.findByText(/Demo vans.* asks for a change/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take back' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask for a change' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Agree' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already answered or replaced');
    expect(respond.mock.calls[0]?.[0]).toEqual({
      contract_id: 'c1',
      change_id: 'change-1',
      decision: 'approve',
    });
  });

  it('lets the company that asked only take its change back', async () => {
    show({ pending_change: change(CUSTOMER) });
    expect(await screen.findByRole('button', { name: 'Take back' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agree' })).not.toBeInTheDocument();
  });

  it('keeps the actions away from readers, other companies and contracts that ended', async () => {
    const reader = show({}, read);
    await screen.findByRole('heading', { name: 'Terms' });
    expect(screen.queryByRole('button', { name: 'End contract' })).not.toBeInTheDocument();
    reader.unmount();
    const other = show({ requester_organization_id: 'org_other' });
    await screen.findByRole('heading', { name: 'Terms' });
    expect(screen.queryByRole('button', { name: 'End contract' })).not.toBeInTheDocument();
    other.unmount();
    show({
      status: 'terminated',
      cancelled_at: '2026-12-01T10:00:00Z',
      metadata: {
        termination: { at: '2026-12-01T10:00:00Z', by_organization_id: PARTNER, reason: 'No vans left' },
      },
    });
    expect(await screen.findByText('No vans left')).toBeInTheDocument();
    expect(screen.getByText('Contract ended early')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End contract' })).not.toBeInTheDocument();
  });

  it('does not end a contract in dispute, except for our staff who decide it', async () => {
    const spy = vi.spyOn(adapter, 'marketplace_contract_room_v1');
    spy.mockResolvedValue({ ...room(), disputes: [{ id: 'd1', status: 'open' }] });
    const party = renderWithProviders(<ContractRoom contractId="c1" />, {
      identity: { capabilities: write, user: tenantUser },
    });
    expect(await screen.findByRole('button', { name: 'End contract' })).toBeDisabled();
    party.unmount();
    spy.mockResolvedValue({
      ...room({ requester_organization_id: 'org_other' }),
      disputes: [{ id: 'd1', status: 'open' }],
    });
    renderWithProviders(<ContractRoom contractId="c1" />, {
      identity: { capabilities: write, user: { access_scope_type: 'platform' } as never },
    });
    expect(await screen.findByRole('button', { name: 'End contract' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Ask for a change' })).not.toBeInTheDocument();
  });

  it('takes an award back with a reason and keeps the window open when refused', async () => {
    const user = userEvent.setup();
    const withdraw = vi
      .spyOn(adapter, 'marketplace_award_withdraw_v1')
      .mockRejectedValue(new adapter.MarketplaceRefusal('award_not_pending'));
    renderWithProviders(<WithdrawAwardDialog awardId="a1" name="Demo vans" onClose={vi.fn()} />, {
      capabilities: write,
    });
    await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Wrong day');
    await user.click(screen.getByRole('button', { name: 'Take back award' }));
    expect(await screen.findByText(/already answered this award/)).toBeInTheDocument();
    expect(withdraw.mock.calls[0]?.[0]).toEqual({ award_id: 'a1', reason: 'Wrong day' });
  });

  it.each([
    ['pending', /application was sent/, false],
    ['rejected', /last application was declined/, true],
  ])('remembers a request to join after a reload (%s)', async (status, words, canAsk) => {
    vi.spyOn(requests, 'readWorkboard').mockResolvedValue({
      ok: true,
      participant_profile: null,
      join_request: { id: 'r1', status },
    });
    renderWithProviders(
      <ProviderTab organizationId={CUSTOMER} organizationName="Demo operator" onOpenRequest={vi.fn()} />,
      { capabilities: ['marketplace_offers.read', 'marketplace_participants.write'] },
    );
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Become a partner' })).toHaveLength(canAsk ? 1 : 0);
  });

  it('shows the average price in its own currency', async () => {
    vi.spyOn(requests, 'readPriceSuggestion').mockResolvedValue({
      ok: true,
      observations: { offer_count: 3, average_total_amount: 200, currency: 'USD', rate_basis: 'shipment' },
    });
    renderWithProviders(<PriceHint kindKey="capacity_block" />, { capabilities: read });
    expect(await screen.findByText(/(\$|USD)\s?200/)).toBeInTheDocument();
  });

  it('reads a reversed settlement from the list row alone', () => {
    const work = { status: 'completed', settlement_reversed_at: '2026-12-01T10:00:00Z' };
    expect(paymentState(work, {}, [])).toBe('reversed');
  });

  it('reads in Arabic', async () => {
    show({ pending_change: change(PARTNER) }, write, 'ar');
    expect(await screen.findByText(ar.marketplaceContracts.change.pending)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar.marketplaceContracts.change.approve })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar.marketplaceContracts.end.open })).toBeInTheDocument();
  });
});
