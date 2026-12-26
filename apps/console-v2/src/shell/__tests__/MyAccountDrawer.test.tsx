// MyAccountDrawer.test.tsx: the person's own details and message choices.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as source from '@/lib/data-source/self-service';
import { MyAccountDrawer } from '@/shell/MyAccountDrawer';

const ACCOUNT: source.MyAccount = {
  email: 'mona@example.test',
  full_name: 'منى',
  phone_number: null,
  phone_confirmed: false,
  language: 'en',
  notices: {},
  events: ['task_assigned'],
  channels: ['email', 'sms'],
};
let save: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(source, 'readMyAccount').mockResolvedValue(ACCOUNT);
  save = vi.spyOn(source, 'saveMyAccount').mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

describe('my details', () => {
  it('needs no permission and saves the changed details', async () => {
    const user = userEvent.setup();
    renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, { capabilities: [] });
    expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
    await user.type(screen.getByLabelText('Mobile number'), '+966500000000');
    const task = within(screen.getByRole('group', { name: 'A task is given to you' }));
    // Was chosen together with a new number: a phone channel now waits until the number is confirmed.
    expect(task.getByLabelText('SMS')).toBeDisabled();
    expect(screen.getByText(/Save the number first/)).toBeInTheDocument();
    await user.click(task.getByLabelText('Email'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toEqual({
      full_name: 'منى',
      phone_number: '+966500000000',
      language: 'en',
      notices: { task_assigned: ['email'] },
    });
  });

  it('confirms the saved number with a code and then opens the phone channel', async () => {
    const saved = { ...ACCOUNT, phone_number: '+966500000000' };
    const read = vi.spyOn(source, 'readMyAccount').mockResolvedValue(saved);
    const send = vi.spyOn(source, 'sendPhoneCode').mockResolvedValue();
    const confirm = vi
      .spyOn(source, 'confirmPhoneCode')
      .mockRejectedValueOnce(new Error('my_account:code_wrong'))
      .mockResolvedValueOnce();
    const user = userEvent.setup();
    renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, { capabilities: [] });
    await user.type(await screen.findByLabelText('Name'), ' علي');
    await user.click(screen.getByRole('button', { name: 'Send code by SMS' }));
    expect(send.mock.calls[0]![0]).toBe('sms');
    await user.type(await screen.findByLabelText('Code'), '111111{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('This code is not right');
    read.mockResolvedValue({ ...saved, phone_confirmed: true });
    await user.clear(screen.getByLabelText('Code'));
    await user.type(screen.getByLabelText('Code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('This number is confirmed.')).toBeInTheDocument();
    expect(confirm.mock.calls.map(([code]) => code)).toEqual(['111111', '123456']);
    expect(screen.getByLabelText('SMS')).toBeEnabled();
    // Confirming neither saves nor drops the other edits.
    expect(screen.getByLabelText('Name')).toHaveValue('منى علي');
    expect(save).not.toHaveBeenCalled();
  });

  it('says why the server refused, in Arabic', async () => {
    vi.spyOn(source, 'readMyAccount').mockResolvedValue({ ...ACCOUNT, phone_number: '+966500000000' });
    save.mockRejectedValue(new Error('my_account:phone_required'));
    const user = userEvent.setup();
    renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, { capabilities: [], locale: 'ar' });
    await user.click(await screen.findByLabelText('البريد الإلكتروني'));
    await user.click(screen.getByRole('button', { name: 'حفظ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('أضف رقم جوال');
    expect(findUntranslated(document.body)).toEqual([]);
  });
});
