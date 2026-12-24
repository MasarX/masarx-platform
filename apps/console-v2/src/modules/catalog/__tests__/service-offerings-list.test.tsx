// service-offerings-list.test.tsx: the list compares services side by side, in English and Arabic.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as apiMod from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import ar from '@/lib/seed-raw/i18n/areas/ar/catalog-views';
import { ServiceOfferingsModule } from '@/modules/catalog/service-offerings';

const WRITE = ['service_offerings.read', 'service_offerings.write'];
const rowOf = async (name: string) => (await screen.findByText(name)).closest('tr') as HTMLElement;

describe('Service offerings list', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.pushState(null, '', '/catalog/service-offerings');
  });
  afterEach(() => vi.restoreAllMocks());

  it('opens as a list with price, promise and weight per service, and no "(missing)" text', async () => {
    renderWithProviders(<ServiceOfferingsModule />, { capabilities: WRITE });
    const row = await rowOf('Kingdom Economy');
    await waitFor(() => expect(row).toHaveTextContent('4 days'));
    expect(row).toHaveTextContent('Economy');
    expect(row).toHaveTextContent(/14/);
    expect(within(row).getByText('10')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('(missing)');
    expect(screen.queryByRole('button', { name: /Toggle availability/ })).toBeNull();
  });

  it('filters with counted views, and remembers the chosen layout', async () => {
    const user = userEvent.setup();
    const view = renderWithProviders(<ServiceOfferingsModule />, { capabilities: WRITE });
    await rowOf('Kingdom Economy');
    const views = within(screen.getByRole('group', { name: 'Service views' }));
    await user.click(views.getByRole('button', { name: /^Archived \d+$/ }));
    await waitFor(() => expect(screen.queryByText('Kingdom Economy')).toBeNull());
    await user.click(views.getByRole('button', { name: /^All \d+$/ }));

    await user.click(screen.getByRole('button', { name: 'Cards' }));
    expect(await screen.findByTestId('offering-card-sof_eco_kingdom')).toBeInTheDocument();
    view.unmount();
    renderWithProviders(<ServiceOfferingsModule />, { capabilities: WRITE });
    expect(await screen.findByTestId('offering-card-sof_eco_kingdom')).toBeInTheDocument();
  });

  it('turns off only the service whose row was used', async () => {
    const user = userEvent.setup();
    const toggle = vi
      .spyOn(apiMod, 'service_offering_toggle_v1')
      .mockResolvedValue({ ok: true, service_offering_id: 'sof_eco_kingdom', is_active: false } as never);
    renderWithProviders(<ServiceOfferingsModule />, { capabilities: WRITE });
    await user.click(within(await rowOf('Kingdom Economy')).getByRole('button', { name: /Row actions/ }));
    await user.click(await screen.findByRole('option', { name: /Turn off/ }));
    await waitFor(() => expect(toggle).toHaveBeenCalledTimes(1));
    expect(toggle.mock.calls[0]?.[0]).toMatchObject({
      service_offering_id: 'sof_eco_kingdom',
      is_active: false,
    });
  });

  it('shows columns, views and layout switch in Arabic', async () => {
    const copy = ar.catalogViews.offerings;
    renderWithProviders(<ServiceOfferingsModule />, { locale: 'ar', capabilities: WRITE });
    await rowOf('Kingdom Economy');
    for (const label of [copy.price, copy.promise, copy.maxKg]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole('button', { name: copy.cards })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: copy.viewsLabel })).toBeInTheDocument();
  });
});
