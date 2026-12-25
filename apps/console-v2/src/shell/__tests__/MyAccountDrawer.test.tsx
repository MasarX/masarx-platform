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
    await user.click(task.getByLabelText('SMS'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toEqual({
      full_name: 'منى',
      phone_number: '+966500000000',
      language: 'en',
      notices: { task_assigned: ['sms'] },
    });
  });

  it('says why the server refused, in Arabic', async () => {
    save.mockRejectedValue(new Error('my_account:phone_required'));
    const user = userEvent.setup();
    renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, { capabilities: [], locale: 'ar' });
    await user.click(await screen.findByLabelText('رسالة نصية'));
    await user.click(screen.getByRole('button', { name: 'حفظ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('أضف رقم جوال');
    expect(findUntranslated(document.body)).toEqual([]);
  });
});
