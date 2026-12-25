import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import * as source from '@/lib/data-source/driver-requests';
import type { DriverWithdrawal } from '@/lib/data-source/driver-requests';
import ar from '@/lib/seed-raw/i18n/areas/ar/driver-requests';
import en from '@/lib/seed-raw/i18n/areas/en/driver-requests';
import { DriverWithdrawals } from './driver-withdrawals';

const words = en.driverRequests.withdrawals;
const row = (patch: Partial<DriverWithdrawal>): DriverWithdrawal => ({
  id: 'wd_1',
  driver_user_id: 'usr_1',
  driver_name: 'Sample Driver',
  driver_code: null,
  amount: 120,
  currency: 'SAR',
  state: 'requested',
  requested_at: '2026-12-01T09:00:00Z',
  decided_at: null,
  reason: null,
  payment_reference: null,
  wallet_balance: 500,
  is_own: false,
  ...patch,
});
const list = (...items: DriverWithdrawal[]) =>
  vi.spyOn(source, 'listDriverWithdrawals').mockResolvedValue({ total: items.length, items });
const everything = { capabilities: ['finance.read', 'finance.write'] };

async function openRow() {
  await userEvent.click(await screen.findByText('Sample Driver'));
  return screen.findByRole('dialog');
}

describe('DriverWithdrawals', () => {
  afterEach(() => vi.restoreAllMocks());

  it('approves a request once', async () => {
    list(row({}));
    const decide = vi.spyOn(source, 'decideDriverWithdrawal').mockResolvedValue();
    renderWithProviders(<DriverWithdrawals />, everything);
    const drawer = await openRow();
    await userEvent.click(within(drawer).getByRole('button', { name: words.approve }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]![0]).toMatchObject({
      id: 'wd_1',
      decision: 'approve',
      idempotencyKey: expect.stringMatching(/:approve$/),
    });
  });

  it('needs a reason to refuse and shows a server refusal in plain words', async () => {
    list(row({}));
    const decide = vi
      .spyOn(source, 'decideDriverWithdrawal')
      .mockRejectedValue(new Error('driver_withdrawal_state_changed'));
    renderWithProviders(<DriverWithdrawals />, everything);
    const drawer = await openRow();
    await userEvent.click(within(drawer).getByRole('button', { name: words.refuse }));
    const send = within(drawer).getByRole('button', { name: words.refuseAction });
    expect(send).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText(en.driverRequests.reasonForDriver), 'Wrong amount');
    await userEvent.click(send);
    expect(await within(drawer).findByRole('alert')).toHaveTextContent(
      words.errors.driver_withdrawal_state_changed,
    );
    expect(decide.mock.calls[0]![0]).toMatchObject({ decision: 'refuse', reason: 'Wrong amount' });
  });

  it('records a payment only with its reference', async () => {
    list(row({ state: 'approved' }));
    const decide = vi.spyOn(source, 'decideDriverWithdrawal').mockResolvedValue();
    renderWithProviders(<DriverWithdrawals />, everything);
    const drawer = await openRow();
    await userEvent.click(within(drawer).getByRole('button', { name: words.markPaid }));
    expect(within(drawer).getByRole('button', { name: words.markPaid })).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText(words.paymentReference), 'REF-1');
    await userEvent.click(within(drawer).getByRole('button', { name: words.markPaid }));
    await waitFor(() => expect(decide).toHaveBeenCalled());
    expect(decide.mock.calls[0]![0]).toMatchObject({ decision: 'mark_paid', paymentReference: 'REF-1' });
  });

  it.each([
    ['a reader', row({}), ['finance.read']],
    ['the person who asked', row({ is_own: true }), everything.capabilities],
    ['anyone once it is paid', row({ state: 'paid' }), everything.capabilities],
  ])('gives no answer buttons to %s', async (_name, item, capabilities) => {
    list(item);
    renderWithProviders(<DriverWithdrawals />, { capabilities });
    const drawer = await openRow();
    expect(within(drawer).queryByRole('button', { name: words.approve })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: words.refuse })).toBeNull();
  });

  it('stays closed without finance.read', () => {
    const read = list(row({}));
    renderWithProviders(<DriverWithdrawals />, { capabilities: [] });
    expect(screen.getByText(words.denied)).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it('sends a balance change with the organization currency', async () => {
    list(row({}));
    const adjust = vi.spyOn(source, 'adjustDriverWallet').mockResolvedValue();
    renderWithProviders(<DriverWithdrawals />, { capabilities: ['all'] });
    await userEvent.click(await screen.findByRole('button', { name: words.adjust }));
    const dialog = await screen.findByRole('dialog');
    const driver = within(dialog).getByLabelText(en.driverRequests.driver) as HTMLSelectElement;
    await waitFor(() => expect(driver.options.length).toBeGreaterThan(1));
    await userEvent.selectOptions(driver, driver.options[1]!.value);
    await userEvent.type(within(dialog).getByLabelText(/^Amount \(SAR\)/), '75.5');
    await userEvent.type(within(dialog).getByLabelText(en.driverRequests.reason), 'Week 12 pay');
    await userEvent.click(within(dialog).getByRole('button', { name: words.save }));
    await waitFor(() => expect(adjust).toHaveBeenCalled());
    expect(adjust.mock.calls[0]![0]).toMatchObject({
      direction: 'in',
      amount: 75.5,
      currency: 'SAR',
      reason: 'Week 12 pay',
    });
  });

  it('reads in Arabic', async () => {
    list(row({}));
    renderWithProviders(<DriverWithdrawals />, { ...everything, locale: 'ar' });
    const drawer = await openRow();
    expect(
      within(drawer).getByRole('button', { name: ar.driverRequests.withdrawals.approve }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(ar.driverRequests.withdrawals.state.requested).length).toBeGreaterThan(0);
    expect(findUntranslated(document.querySelector('.page-header__actions')!)).toEqual([]);
  });
});
