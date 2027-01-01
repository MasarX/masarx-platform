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

  it('distinguishes actual and projected quantities in the tenant cache', async () => {
    vi.spyOn(billing, 'saas_usage_projection_v1').mockResolvedValue({
      period_start: '2026-12-01T00:00:00Z',
      period_end: '2027-01-01T00:00:00Z',
      as_of: '2026-12-16T12:00:00Z',
      rows: [
        { metric_key: 'tasks.completed', unit: 'count', quantity: 12, projected_quantity: 24, events: 3 },
      ],
    });
    const { queryClient } = renderWithProviders(<SubscriptionModule />, {
      identity: { capabilities: OWN, user: { id: 'reader', organization_id: 'org-a' }, scope: {} },
    });
    const forecast = within(await screen.findByRole('region', { name: /Usage forecast/ }));
    expect(await forecast.findByText('24')).toBeInTheDocument();
    expect(forecast.getByText('12')).toBeInTheDocument();
    expect(queryClient.getQueryData(['saas_billing', 'usage-projection', 'reader', 'org-a'])).toBeDefined();
  });

  it.each([
    ['en', 'History', 'Older events', 'Newer events'],
    ['ar', 'السجل', 'أحداث أقدم', 'أحداث أحدث'],
  ] as const)(
    'follows the exact cursor and returns to the first page in %s',
    async (locale, tab, older, newer) => {
      const user = userEvent.setup();
      const cursor = { id: 'event-1', occurred_at: '2026-12-30T00:00:00Z' };
      const first = { ...cursor, metric_key: 'tasks.completed', quantity: 2, unit: 'count' };
      const history = vi.spyOn(billing, 'saas_usage_history_v1').mockImplementation(async (_, after) =>
        after
          ? {
              rows: [{ ...first, id: 'event-2', metric_key: 'api.requests' }],
              cursor: null,
              has_more: false,
            }
          : { rows: [first], cursor, has_more: true },
      );
      renderWithProviders(<SubscriptionModule />, { locale, capabilities: OWN });
      await user.click(await screen.findByRole('tab', { name: tab }));
      await screen.findByText('tasks.completed');
      await user.click(screen.getByRole('button', { name: older }));
      expect(await screen.findByText('api.requests')).toBeInTheDocument();
      expect(history).toHaveBeenLastCalledWith(25, cursor);
      expect(screen.getByRole('button', { name: older })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: newer }));
      expect(await screen.findByText('tasks.completed')).toBeInTheDocument();
      expect(history).toHaveBeenLastCalledWith(25, null);
    },
  );

  it('shows run outcomes, queues the displayed attempt and hides backend errors', async () => {
    const user = userEvent.setup();
    vi.spyOn(billing, 'saas_billing_operations_dashboard_v1').mockResolvedValue({
      next_renewal: null,
      renewals: [],
      metrics: { runs: 4, succeeded: 3, retry: 1, dead_letter: 0, p95_delay_seconds: 30 },
      dunning: [
        {
          invoice_id: 'invoice',
          invoice_number: 'INV-5',
          state: 'retrying',
          attempt_no: 2,
          next_attempt_at: '2026-12-21T00:00:00Z',
          grace_until: null,
          can_replay: true,
        },
      ],
    });
    const replay = vi
      .spyOn(billing, 'saas_billing_dunning_replay_v1')
      .mockRejectedValue(new Error('unsafe detail'));
    const reader = renderWithProviders(<SubscriptionModule />, { capabilities: ['saas_billing.read'] });
    expect(await screen.findByText('75%')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Queue retry/ })).not.toBeInTheDocument();
    reader.unmount();
    renderWithProviders(<SubscriptionModule />, { capabilities: OWN });
    await user.click(await screen.findByRole('button', { name: 'Queue retry for INV-5' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not queue');
    expect(replay).toHaveBeenCalledWith('invoice', 2);
    expect(screen.queryByText('unsafe detail')).not.toBeInTheDocument();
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
