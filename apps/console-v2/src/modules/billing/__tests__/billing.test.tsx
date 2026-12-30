// billing.test.tsx: the two billing pages in English and Arabic, who can open them and what each action sends.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as billing from '@/lib/data-source/saas-billing';
import { SubscriptionModule } from '../subscription';
import { PlansModule } from '../plans';

const OWN = ['saas_billing.read', 'saas_billing.write'];
const STAFF = ['saas_plans.read', 'saas_plans.write'];
const staff = (capabilities = STAFF) => ({ capabilities, user: { access_scope_type: 'platform' as const } });
// Names people typed and codes are data, so they stay as they were entered.
const DATA = [
  'MasarX',
  'Demo',
  'Couriers',
  'Logistics',
  'Admin',
  'operating',
  'account',
  'Bank',
  'Example',
  'MX',
  'SA',
  'SAR',
];

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Plan and billing', () => {
  it('is closed without the permission', async () => {
    const load = vi.spyOn(billing, 'saas_billing_overview_v1');
    renderWithProviders(<SubscriptionModule />, { capabilities: [] });
    expect(await screen.findByRole('heading', { name: /plan and billing/i })).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });

  it('shows use against limits and changes the plan with the version that was quoted', async () => {
    const user = userEvent.setup();
    const change = vi.spyOn(billing, 'saas_change_plan_v1');
    renderWithProviders(<SubscriptionModule />, { capabilities: OWN });
    expect(await screen.findByRole('meter', { name: 'Shipments per month' })).toHaveAttribute(
      'aria-valuemax',
      '2000',
    );
    await user.click(screen.getByRole('button', { name: 'Choose Growth' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm change' }));
    const quote = await billing.saas_plan_change_quote_v1('plan-version-growth', 'month');
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith('plan-version-growth', 'month', quote.subscription_version),
    );
  });

  it('shows the usage projection summary', async () => {
    vi.spyOn(billing, 'saas_usage_projection_v1').mockResolvedValue({
      period_start: '2026-12-01T00:00:00Z',
      period_end: '2026-12-30T00:00:00Z',
      rows: [{ metric_key: 'shipments.created', unit: 'count', quantity: 12, events: 12 }],
    });
    renderWithProviders(<SubscriptionModule />, { capabilities: OWN });
    expect(await screen.findByRole('heading', { name: 'Usage projection' })).toBeInTheDocument();
    expect(await screen.findByText('shipments.created')).toBeInTheDocument();
  });

  it('shows tenant-scoped usage history with a continuation indicator', async () => {
    vi.spyOn(billing, 'saas_usage_history_v1').mockResolvedValue({
      rows: [
        {
          id: 'event-1',
          metric_key: 'shipments.created',
          quantity: 2,
          unit: 'count',
          occurred_at: '2026-12-30T00:00:00Z',
          subject_type: 'shipment',
        },
      ],
      has_more: true,
      cursor: { id: 'event-1', occurred_at: '2026-12-30T00:00:00Z' },
    });
    renderWithProviders(<SubscriptionModule />, { capabilities: OWN });
    expect(await screen.findByRole('heading', { name: 'Usage history' })).toBeInTheDocument();
    expect(await screen.findByText('shipments.created')).toBeInTheDocument();
    expect(screen.getByText('More usage events are available')).toBeInTheDocument();
  });

  it('lets a reader look but not change anything', async () => {
    renderWithProviders(<SubscriptionModule />, { capabilities: ['saas_billing.read'] });
    await screen.findByRole('meter', { name: 'Shipments per month' });
    expect(screen.queryByRole('button', { name: /^Choose/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel plan' })).not.toBeInTheDocument();
  });

  it('keeps the page up and says why when a change is refused', async () => {
    const user = userEvent.setup();
    vi.spyOn(billing, 'saas_plan_change_quote_v1').mockRejectedValue(new Error('Pay the open invoice first'));
    renderWithProviders(<SubscriptionModule />, { capabilities: OWN });
    await user.click(await screen.findByRole('button', { name: 'Choose Growth' }));
    expect(await screen.findByText('Pay the open invoice first')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm change' })).not.toBeInTheDocument();
  });

  it('renders every tab in Arabic', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<SubscriptionModule />, { locale: 'ar', capabilities: OWN });
    const tabs = await screen.findAllByRole('tab');
    expect(tabs).toHaveLength(4);
    for (const tab of tabs) {
      await user.click(tab);
      expect(findUntranslated(container.querySelector('.page')!, DATA)).toEqual([]);
    }
  });
});

describe('Plans and subscriptions', () => {
  it('is only for MasarX staff, whatever the role holds', async () => {
    const load = vi.spyOn(billing, 'saas_admin_overview_v1');
    renderWithProviders(<PlansModule />, {
      identity: { capabilities: STAFF, user: { access_scope_type: 'tenant' } },
    });
    expect(await screen.findByText('Only MasarX staff can open this page.')).toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });

  it('saves a plan as a draft, with an empty limit meaning no limit', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(billing, 'saas_save_plan_v1');
    const publish = vi.spyOn(billing, 'saas_set_plan_state_v1');
    renderWithProviders(<PlansModule />, { identity: staff() });
    await user.click(await screen.findByRole('tab', { name: /Plans/ }));
    await user.click(screen.getByRole('button', { name: 'New plan' }));
    await user.type(await screen.findByLabelText('Plan code'), 'pilot');
    await user.type(screen.getByLabelText('Name in English'), 'Pilot');
    await user.type(screen.getByLabelText('Name in Arabic'), 'تجربة');
    await user.type(screen.getByLabelText('Monthly price'), '100');
    await user.type(screen.getByLabelText('Drivers'), '5');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({
      plan_key: 'pilot',
      currency: 'SAR',
      price_month: 100,
      price_year: null,
      entitlements: { 'drivers.active': 5 },
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('needs a reason before an invoice is voided', async () => {
    const user = userEvent.setup();
    const review = vi.spyOn(billing, 'saas_review_invoice_v1');
    const { invoices } = await billing.saas_admin_overview_v1();
    const open = invoices.find((item) => item.status === 'open')!;
    renderWithProviders(<PlansModule />, { identity: staff() });
    await user.click(await screen.findByRole('tab', { name: /Invoices/ }));
    await user.click(await screen.findByText(open.invoice_number));
    await user.click(await screen.findByRole('button', { name: 'Void invoice' }));
    const reason = await screen.findByLabelText('Reason');
    const submit = within(reason.closest('form')!).getByRole('button', { name: 'Void invoice' });
    expect(submit).toBeDisabled();
    await user.type(reason, 'Issued twice');
    await user.click(submit);
    await waitFor(() => expect(review).toHaveBeenCalledWith(open.id, 'void', 'Issued twice'));
  });

  it('renders every tab in Arabic', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<PlansModule />, { locale: 'ar', identity: staff() });
    const tabs = await screen.findAllByRole('tab');
    expect(tabs).toHaveLength(4);
    for (const tab of tabs) {
      await user.click(tab);
      expect(findUntranslated(container.querySelector('.page')!, DATA)).toEqual([]);
    }
  });
});
