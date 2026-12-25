import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import * as source from '@/lib/data-source/driver-earnings';
import type { DriverEarnings as Earnings, EarningRow } from '@/lib/data-source/driver-earnings';
import ar from '@/lib/seed-raw/i18n/areas/ar/driver-earnings';
import en from '@/lib/seed-raw/i18n/areas/en/driver-earnings';
import { DriverEarnings, WalletBreakdown } from './driver-earnings';

const words = en.driverEarnings;
const both = { capabilities: ['finance.read', 'finance.write'] };
const row = (patch: Partial<EarningRow>): EarningRow => ({
  id: '1',
  kind: 'completed_stop',
  finished: true,
  state: 'credited',
  reason: null,
  occurred_at: '2026-12-01T09:00:00Z',
  amount: '2.125',
  currency: 'SAR',
  driver_name: 'Sample Driver',
  driver_code: null,
  tracking_number: 'TRK-1',
  run_date: null,
  ...patch,
});
const read = (patch: Partial<Earnings> = {}) =>
  vi.spyOn(source, 'readDriverEarnings').mockResolvedValue({
    organization_id: 'org_1',
    currency: 'SAR',
    policy: null,
    failed: 0,
    total: patch.items?.length ?? 0,
    items: [],
    ...patch,
  });
const amount = (dialog: HTMLElement, kind: keyof typeof words.kind) =>
  within(within(dialog).getByRole('group', { name: words.kind[kind] })).getByLabelText('Amount in SAR');

describe('DriverEarnings', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts off with no amount and asks again before it turns on', async () => {
    read();
    const save = vi.spyOn(source, 'saveDriverEarningsPolicy').mockResolvedValue();
    renderWithProviders(<DriverEarnings />, both);
    expect(await screen.findByText(words.offHint)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: words.setUp }));
    const dialog = await screen.findByRole('dialog');
    for (const kind of source.EARNING_KINDS) expect(amount(dialog, kind)).toHaveValue(null);
    await userEvent.click(within(dialog).getByLabelText(words.form.enabled));
    expect(within(dialog).getByRole('button', { name: words.form.next })).toBeDisabled();
    await userEvent.type(amount(dialog, 'delivered_shipment'), '4.5');
    await userEvent.click(within(dialog).getByRole('button', { name: words.form.next }));
    expect(save).not.toHaveBeenCalled();
    expect(await screen.findByText(words.confirm.body)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: words.confirm.action }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toEqual({
      organizationId: 'org_1',
      policy: { enabled: true, rules: [{ kind: 'delivered_shipment', amount: '4.5', currency: 'SAR' }] },
    });
  });

  it('turns off without a second question and keeps the rules', async () => {
    const rules = [{ kind: 'finished_run' as const, amount: '20', currency: 'SAR', starts_on: '2026-12-01' }];
    read({ policy: { enabled: true, rules } });
    const save = vi.spyOn(source, 'saveDriverEarningsPolicy').mockResolvedValue();
    renderWithProviders(<DriverEarnings />, both);
    await userEvent.click(await screen.findByRole('button', { name: words.change }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByLabelText(words.form.enabled));
    await userEvent.click(within(dialog).getByRole('button', { name: words.form.save }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0].policy).toEqual({ enabled: false, rules });
  });

  it('refuses a bad amount before it reaches the server', async () => {
    read();
    renderWithProviders(<DriverEarnings />, both);
    await userEvent.click(await screen.findByRole('button', { name: words.setUp }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(amount(dialog, 'completed_stop'), '-3');
    expect(within(dialog).getByText(words.errors.driver_earnings_invalid_amount)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: words.form.save })).toBeDisabled();
  });

  it('asks for the amounts again when the organization currency changed', async () => {
    read({
      currency: 'AED',
      policy: { enabled: true, rules: [{ kind: 'completed_stop', amount: '3', currency: 'SAR' }] },
    });
    vi.spyOn(source, 'saveDriverEarningsPolicy').mockResolvedValue();
    renderWithProviders(<DriverEarnings />, both);
    expect(await screen.findByRole('alert')).toHaveTextContent('AED');
    await userEvent.click(screen.getByRole('button', { name: words.change }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByLabelText('Amount in AED')[0]).toHaveValue(null);
  });

  it('shows a server refusal in plain words', async () => {
    read({
      policy: { enabled: true, rules: [{ kind: 'completed_stop', amount: '3', currency: 'SAR' }] },
    });
    vi.spyOn(source, 'saveDriverEarningsPolicy').mockRejectedValue(
      new Error('ui_apply_settings_value_v1 requires capability finance.write'),
    );
    renderWithProviders(<DriverEarnings />, both);
    await userEvent.click(await screen.findByRole('button', { name: words.change }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: words.form.save }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words.errors.forbidden);
  });

  it('lists what was paid and lets finance try failures again', async () => {
    read({
      failed: 1,
      items: [
        row({ id: '2', state: 'failed', amount: null, driver_name: 'Second Driver' }),
        row({ id: '1' }),
        row({ id: '3', state: 'not_paid', reason: 'before_start', amount: null }),
      ],
    });
    const retry = vi.spyOn(source, 'retryDriverEarnings').mockResolvedValue({ still_failed: 0 });
    renderWithProviders(<DriverEarnings />, both);
    expect(await screen.findByText(/2\.125/)).toBeInTheDocument();
    expect(screen.getByText(words.reasonText.before_start)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: words.retry }));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it('gives a reader no way to change or retry', async () => {
    read({ failed: 1, items: [row({ state: 'failed' })] });
    renderWithProviders(<DriverEarnings />, { capabilities: ['finance.read'] });
    await screen.findByText('Sample Driver');
    expect(screen.queryByRole('button', { name: words.retry })).toBeNull();
    const change = screen.queryByRole('button', { name: words.setUp });
    if (change) expect(change).toBeDisabled();
  });

  it('stays closed without finance.read', () => {
    const load = read();
    renderWithProviders(<DriverEarnings />, { capabilities: [] });
    expect(screen.getByText(words.denied)).toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });

  it('breaks a wallet down in words', async () => {
    vi.spyOn(source, 'readWalletBreakdown').mockResolvedValue([
      { key: 'earning_completed_stop', count: 4, amount: '9' },
      { key: 'earning_taken_back', count: 1, amount: '-2.25' },
      { key: 'something_new', count: 1, amount: '1' },
    ]);
    renderWithProviders(<WalletBreakdown driverUserId="usr_1" currency="SAR" />, both);
    expect(await screen.findByText('Completed stops (4)')).toBeInTheDocument();
    expect(screen.getByText('Taken back for undone work (1)')).toBeInTheDocument();
    expect(screen.getByText('Other entries (1)')).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    read({
      policy: { enabled: true, rules: [{ kind: 'completed_stop', amount: '3', currency: 'SAR' }] },
      items: [row({ driver_name: null, tracking_number: null })],
    });
    renderWithProviders(<DriverEarnings />, { ...both, locale: 'ar' });
    expect(await screen.findByText(ar.driverEarnings.onHint)).toBeInTheDocument();
    expect(findUntranslated(document.querySelector('.page-header__actions')!)).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: ar.driverEarnings.change }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(ar.driverEarnings.form.intro)).toBeInTheDocument();
  });
});
