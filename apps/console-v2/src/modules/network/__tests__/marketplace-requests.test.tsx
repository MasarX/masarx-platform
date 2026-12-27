// The request workspace, private pools, partners and partner work inside the marketplace page, on demo data.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as market from '@/lib/data-source/marketplace-requests';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { AwardFromList, RequestWorkspace } from '../_marketplace/request-workspace';
import { PartnersTab } from '../_marketplace/partners-tab';
import { PoolsTab } from '../_marketplace/pools-tab';
import { ProviderTab } from '../_marketplace/provider-tab';
import { RequestCreateDialog } from '../_marketplace/request-create';

const OWN = 'org_rashed';
const READ = [
  'marketplace.read',
  'marketplace_requests.read',
  'marketplace_offers.read',
  'marketplace_participants.read',
];
const ALL = [
  ...READ,
  'marketplace_requests.write',
  'marketplace_offers.write',
  'marketplace_awards.write',
  'marketplace_participants.write',
  'marketplace_work_packages.write',
];
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const workspace = (requestId: string, capabilities = ALL, locale: 'en' | 'ar' = 'en') =>
  renderWithProviders(<RequestWorkspace requestId={requestId} organizationId={OWN} />, {
    capabilities,
    locale,
  });

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('request workspace', () => {
  it('sends a counter offer with the new price and shows it on the offer', async () => {
    const user = userEvent.setup();
    const counter = vi.spyOn(market, 'counterOffer');
    workspace('mreq_2402');
    await user.click(await button('Counter offer to Exampledepot'));
    const dialog = await screen.findByRole('dialog');
    const price = within(dialog).getByLabelText('Price');
    await user.clear(price);
    await user.click(within(dialog).getByRole('button', { name: 'Send counter offer' }));
    expect(within(dialog).getByText('Enter a price above zero.')).toBeInTheDocument();
    expect(counter).not.toHaveBeenCalled();
    await user.type(price, '1500');
    await user.click(within(dialog).getByRole('button', { name: 'Send counter offer' }));
    expect(await screen.findByText('New terms offered')).toBeInTheDocument();
    expect(counter.mock.calls[0]?.[0]).toMatchObject({ offerId: 'mof_1004', pricing: { amount: 1500 } });
  });

  it('keeps the dialog open and says why when the server refuses', async () => {
    const user = userEvent.setup();
    vi.spyOn(market, 'cancelRequest').mockRejectedValue(
      new market.MarketplaceError('request_not_cancellable'),
    );
    workspace('mreq_2404');
    await user.click(await button('Close request'));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Close request' }));
    expect(
      await within(dialog).findByText('This request was already awarded or closed.'),
    ).toBeInTheDocument();
  });

  it('closes a request with a reason, then reopens it', async () => {
    const user = userEvent.setup();
    const cancel = vi.spyOn(market, 'cancelRequest');
    workspace('mreq_2404');
    await user.click(await button('Close request'));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason (optional)'), 'Plans changed');
    await user.click(within(dialog).getByRole('button', { name: 'Close request' }));
    await user.click(await button('Reopen request'));
    expect(cancel).toHaveBeenCalledWith('mreq_2404', 'Plans changed');
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reopen request' }),
    );
    expect(await button('Close request')).toBeInTheDocument();
  });

  it('changes the private pool against the version on screen', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(market, 'savePrivatePool');
    workspace('mreq_2405');
    await user.click(await screen.findByRole('tab', { name: /Partners/ }));
    await user.click(await button('Change'));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Exampledepot' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    const [requestId, pool, version] = save.mock.calls[0]!;
    expect(requestId).toBe('mreq_2405');
    expect(pool).toContain('org_exampledepot');
    expect(version).toBeTruthy();
  });

  it('locks the actions without the write permission', async () => {
    workspace('mreq_2401', READ);
    expect(await button(/Close request/)).toBeDisabled();
    expect(await button(/Award to Exampledepot/)).toBeDisabled();
  });

  it('gives no actions on a request of another company', async () => {
    renderWithProviders(<RequestWorkspace requestId="mreq_2401" organizationId="org_other" />, {
      capabilities: ALL,
    });
    expect(await screen.findByText('Requested by')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Award|Close request/ })).not.toBeInTheDocument();
  });

  it('says when the request is gone', async () => {
    workspace('mreq_missing');
    expect(await screen.findByText(/no longer shared with you/)).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    const user = userEvent.setup();
    workspace('mreq_2401', ALL, 'ar');
    await button('إغلاق الطلب');
    const names = ['Exampledepot', 'Examplecourier', 'EXAMPLEFLEET Express', 'FleetCo Riyadh'];
    expect(findUntranslated(document.body, names)).toEqual([]);
    for (const tab of [/الشركاء/, /العقد والعمل/, /السجل/]) {
      await user.click(screen.getByRole('tab', { name: tab }));
      expect(findUntranslated(document.body, names)).toEqual([]);
    }
  });
});

describe('award from the offers list', () => {
  it('does not offer to confirm an offer that no longer exists', async () => {
    renderWithProviders(<AwardFromList requestId="mreq_2401" offerId="gone" onClose={() => undefined} />, {
      capabilities: ALL,
    });
    expect(await screen.findByText('This offer no longer exists.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm award' })).not.toBeInTheDocument();
  });
});

describe('new request', () => {
  it('asks for the fields of the type, then posts to the chosen partners', async () => {
    const user = userEvent.setup();
    const publish = vi.spyOn(market, 'publishRequest');
    const created = vi.fn();
    renderWithProviders(
      <RequestCreateDialog organizationId={OWN} onClose={() => undefined} onCreated={created} />,
      {
        capabilities: ALL,
      },
    );
    await user.type(await screen.findByLabelText('Title'), 'Friday vans');
    await user.click(await button('Post request'));
    expect(screen.getAllByText('Fill this in.').length).toBeGreaterThan(0);
    expect(screen.getByText(/Choose at least one partner/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Route'), 'RUH');
    await user.type(screen.getByLabelText('Service day'), '2027-01-05');
    await user.click(await screen.findByRole('checkbox', { name: 'Exampledepot' }));
    await user.click(await button('Post request'));
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(publish).toHaveBeenCalledWith(created.mock.calls[0]![0], 'private_pool');
  });
});

describe('pools and partners', () => {
  it('lists one row for each request and opens it', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    renderWithProviders(<PoolsTab organizationId={OWN} onOpenRequest={open} />, { capabilities: ALL });
    await user.click((await screen.findAllByText('JED → MED'))[0]!);
    expect(open).toHaveBeenCalledWith('mreq_2402', 'JED → MED');
  });

  it('shows compliance and starts a request for the partner', async () => {
    const user = userEvent.setup();
    const ask = vi.fn();
    renderWithProviders(<PartnersTab organizationId={OWN} onRequest={ask} />, { capabilities: ALL });
    await user.click((await screen.findAllByText('Exampledepot'))[0]!);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Compliance')).toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: 'New request for this partner' }));
    expect(ask).toHaveBeenCalledWith('org_exampledepot');
  });

  it('refuses both without the read permission', () => {
    renderWithProviders(
      <>
        <PoolsTab organizationId={OWN} onOpenRequest={() => undefined} />
        <PartnersTab organizationId={OWN} onRequest={() => undefined} />
      </>,
      { capabilities: ['marketplace.read'] },
    );
    expect(document.querySelectorAll('.state--denied')).toHaveLength(2);
  });
});

describe('our work as a partner', () => {
  it('joins, answers an award and finishes the work', async () => {
    const user = userEvent.setup();
    const answer = vi.spyOn(market, 'answerAward');
    const finish = vi.spyOn(market, 'completeWork');
    const act = async (option: string, confirm: string) => {
      await user.click((await screen.findAllByRole('button', { name: /Row actions/ }))[0]!);
      await user.click(await screen.findByRole('option', { name: new RegExp(option) }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: confirm }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    };
    renderWithProviders(
      <ProviderTab organizationId={OWN} organizationName="Demo operator" onOpenRequest={() => undefined} />,
      { capabilities: ALL },
    );
    await user.click(await button('Become a partner'));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Become a partner' }),
    );
    await screen.findAllByText('DMM Coast');
    await act('Accept', 'Accept');
    expect(answer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'mawd_demo_1' }),
      expect.objectContaining({ id: 'mof_demo_1', updated_at: expect.any(String) }),
      'approve',
    );
    await user.click(screen.getByRole('tab', { name: /^Work/ }));
    await act('Finish work', 'Finish work');
    expect(finish.mock.calls[0]?.[1]).toEqual({});
    expect((await screen.findAllByText('Done')).length).toBeGreaterThan(0);
  });

  it('checks the times before saving availability', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(market, 'saveAvailability');
    renderWithProviders(
      <ProviderTab organizationId={OWN} organizationName="Demo operator" onOpenRequest={() => undefined} />,
      { capabilities: ALL },
    );
    await user.click(await screen.findByRole('tab', { name: /Availability/ }));
    await user.click(await button('Add availability'));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Starts'), '2027-01-05T10:00');
    await user.type(within(dialog).getByLabelText('Ends'), '2027-01-05T09:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(within(dialog).getByText('This must be after the start.')).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
