import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';

const auth = vi.hoisted(() => ({
  updateUser: vi.fn(),
  signOut: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn(), listFactors: vi.fn(), challengeAndVerify: vi.fn() },
}));

vi.mock('@/lib/auth', async () => ({
  ...(await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')),
  getConsoleAuthClient: () => ({ auth }),
}));

import { SetPassword } from './SetPassword';

// Generated, so no credential-shaped text lives in the file.
const newPassword = 'k9'.repeat(8);

function show(locale: 'en' | 'ar' = 'en') {
  renderWithProviders(<SetPassword email="sara@example.test" />, { identity: { capabilities: [] }, locale });
}

async function fillIn(first: string, second = first) {
  const user = userEvent.setup();
  const [password, confirm] = await waitFor(() => {
    const inputs = document.querySelectorAll<HTMLInputElement>('input[type="password"]');
    expect(inputs).toHaveLength(2);
    return inputs;
  });
  await user.type(password!, first);
  await user.type(confirm!, second);
  await user.click(screen.getByRole('button', { name: /Save password|حفظ كلمة المرور/ }));
}

describe('modules/auth/SetPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.updateUser.mockResolvedValue({ error: null });
    auth.signOut.mockResolvedValue({ error: null });
    auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({
      data: { currentLevel: 'aal1', nextLevel: 'aal1' },
      error: null,
    });
  });
  afterEach(() => localStorage.clear());

  it('saves the password, ends the link session and offers every app', async () => {
    show();
    await fillIn(newPassword);

    expect(await screen.findByRole('heading', { name: 'Your new password is saved' })).toHaveFocus();
    expect(auth.updateUser).toHaveBeenCalledWith({ password: newPassword });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(screen.getByRole('button', { name: 'Sign in to Console' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Portal' })).toBeInTheDocument();
  });

  it.each([
    ['too short', 'k9k9', 'k9k9', 'Use at least 12 characters.'],
    ['too long for the password store', 'k9'.repeat(40), 'k9'.repeat(40), /too long/],
    ['different', newPassword, `${newPassword}x`, 'The two passwords do not match.'],
  ])('refuses passwords that are %s without calling Auth', async (_label, first, second, message) => {
    show();
    await fillIn(first, second);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 'same_password' }, /not used here before/],
    [{ code: 'weak_password' }, /too easy to guess/],
    [{ code: 'session_not_found' }, /link has expired/],
    [{ code: 'unexpected_failure', message: 'raw text' }, 'Your password was not saved. Try again.'],
  ])('keeps the form and explains a refusal (%o)', async (error, message) => {
    auth.updateUser.mockResolvedValue({ error });
    show();
    await fillIn(newPassword);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save password' })).toBeEnabled();
  });

  it('asks for the second factor first when the account has one', async () => {
    auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({
      data: { currentLevel: 'aal1', nextLevel: 'aal2' },
      error: null,
    });
    show();
    expect(await screen.findByTestId('auth-mfa')).toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('works in Arabic with the address isolated from the text direction', async () => {
    show('ar');
    expect(await screen.findByRole('heading', { name: 'تعيين كلمة مرور جديدة' })).toBeInTheDocument();
    expect(screen.getByText('sara@example.test').tagName).toBe('BDI');
    await fillIn(newPassword);
    expect(await screen.findByRole('heading', { name: 'حُفظت كلمة المرور الجديدة' })).toBeInTheDocument();
  });
});
