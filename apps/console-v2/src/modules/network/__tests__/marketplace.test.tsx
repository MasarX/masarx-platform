import { beforeEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import ar from '@/lib/seed-raw/i18n/areas/ar/network-labels';
import { MarketplaceModule } from '../marketplace';

const capabilities = ['marketplace.read', 'marketplace_awards.write', 'marketplace_disputes.write'];

describe('MarketplaceModule', () => {
  beforeEach(() => window.history.pushState(null, '', '/network/marketplace'));

  it('shows partner names, one date per cell and no stored codes in offers', async () => {
    renderWithProviders(<MarketplaceModule />, { capabilities });
    const table = await screen.findByRole('table');
    expect((await within(table).findAllByText('Exampledepot')).length).toBeGreaterThan(0);
    expect(table.textContent).not.toMatch(/mpp_|\(missing\)/);
    for (const cell of within(table).getAllByRole('cell')) {
      expect(cell.textContent?.match(/20\d\d/g)?.length ?? 0).toBeLessThanOrEqual(1);
    }
  });

  it('counts each tab and names events in words', async () => {
    const user = userEvent.setup();
    renderWithProviders(<MarketplaceModule />, { capabilities });
    const events = await screen.findByTestId('marketplace-tab-events');
    expect(events).toHaveTextContent(/Events \d+/);
    await user.click(events);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByText('Offer submitted').length).toBeGreaterThan(0);
    expect(table.textContent).not.toContain('offer_submitted');
  });

  it('opens the tab and row named in the address', async () => {
    window.history.pushState(null, '', '/network/marketplace?tab=contracts');
    const user = userEvent.setup();
    renderWithProviders(<MarketplaceModule />, { capabilities });
    expect(await screen.findByTestId('marketplace-tab-contracts')).toHaveAttribute('aria-selected', 'true');
    const table = await screen.findByRole('table');
    await user.click(await within(table).findByText('CTR-2026-Q2-SMS-007'));
    // An expired contract has nothing left to change or end.
    expect(await screen.findByRole('button', { name: 'Open dispute' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /End contract|Ask for a change/ })).not.toBeInTheDocument();
  });

  it.each([
    ['active', 'mawd_801', true],
    ['cancelled', 'mawd_804', false],
  ])('offers cancel on an award by its status (%s)', async (_status, id, offered) => {
    window.history.pushState(null, '', '/network/marketplace?tab=awards');
    const user = userEvent.setup();
    renderWithProviders(<MarketplaceModule />, { capabilities });
    const row = (await screen.findByText(id)).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: /Row actions/ }));
    expect(await screen.findAllByRole('option')).not.toHaveLength(0);
    expect(screen.queryAllByRole('option', { name: /Cancel award/ })).toHaveLength(offered ? 1 : 0);
  });

  it('opens the focused award in its drawer', async () => {
    window.history.pushState(null, '', '/network/marketplace?tab=awards&focus=mawd_803');
    renderWithProviders(<MarketplaceModule />, { capabilities });
    expect(await screen.findByRole('button', { name: 'View participant' })).toBeInTheDocument();
    expect(screen.getAllByText(/mawd_803/).length).toBeGreaterThan(0);
  });

  it('names event types in Arabic', async () => {
    const user = userEvent.setup();
    renderWithProviders(<MarketplaceModule />, { capabilities, locale: 'ar' });
    await user.click(await screen.findByTestId('marketplace-tab-events'));
    const table = await screen.findByRole('table');
    expect(
      within(table).getAllByText(ar.networkLabels.marketplace_event_type.offer_submitted).length,
    ).toBeGreaterThan(0);
  });
});
