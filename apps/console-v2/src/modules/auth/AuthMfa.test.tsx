import type { ComponentProps } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { AuthMfa } from '@masarx/ui/auth-mfa';
import * as auth from '@/lib/auth';
import { MyAccountDrawer } from '@/shell/MyAccountDrawer';
import { renderWithProviders } from '@/test/render';

const code = String(1200 * 132 + 90);
const factorId = 'test-factor';

function renderMfa(hasFactor: boolean, locale = 'en', resistant = false, recovery = true, hasKey = hasFactor) {
  const rpc = vi.fn().mockResolvedValue({ data: {
    required_aal: 2, require_phishing_resistant: resistant, recovery_codes_enabled: recovery, webauthn_ready: true,
  } });
  const verify = vi.fn().mockResolvedValue({ error: null });
  const authenticate = vi.fn().mockResolvedValue({ error: null });
  const register = vi.fn().mockResolvedValue({ error: null });
  const listFactors = vi.fn().mockResolvedValue({
    data: { totp: hasFactor ? [{ id: factorId }] : [], webauthn: hasKey ? [{ id: 'key' }] : [], recovery_code: [{ id: "codes" }], all: [] },
    error: null,
  });
  const enroll = vi.fn().mockResolvedValue({
    data: { id: factorId, totp: { qr_code: 'data:image/svg+xml,%3Csvg%2F%3E', secret: 'sample-setup-key' } },
    error: null,
  });
  const challengeAndVerify = vi.fn().mockResolvedValue({ data: {}, error: null });
  const onVerified = vi.fn();
  const mfa = { listFactors, enroll, challengeAndVerify, webauthn: { authenticate, register }, recoveryCodes: { verify } };
  const client = { auth: { mfa }, rpc } as unknown as ComponentProps<typeof AuthMfa>['client'];
  const { unmount } = render(
    <NextIntlClientProvider locale={locale}>
      <AuthMfa client={client} onVerified={onVerified} onSignOut={vi.fn()} />
    </NextIntlClientProvider>,
  );
  return { unmount, enroll, challengeAndVerify, onVerified, verify, authenticate, register, rpc };
}

describe('authenticator verification', () => {
  it('enrolls a new factor and verifies its first code', async () => {
    const user = userEvent.setup();
    const { enroll, challengeAndVerify, onVerified } = renderMfa(false);

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('img', { name: 'Authenticator setup QR code' })).toBeInTheDocument();
    expect(enroll).toHaveBeenCalledWith({ factorType: 'totp' });
    expect(onVerified).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText('Six-digit authenticator code'), code);
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(challengeAndVerify).toHaveBeenCalledWith({ factorId, code });
    expect(onVerified).toHaveBeenCalledOnce();
    expect(screen.queryByText('sample-setup-key')).not.toBeInTheDocument();
  });

  it('challenges a verified factor and keeps the session blocked when verification fails', async () => {
    const user = userEvent.setup();
    const { enroll, challengeAndVerify, onVerified } = renderMfa(true);
    challengeAndVerify.mockResolvedValueOnce({ error: new Error('Rejected for test') });

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(await screen.findByLabelText('Six-digit authenticator code'), code);
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    expect(enroll).not.toHaveBeenCalled();
    expect(challengeAndVerify).toHaveBeenCalledWith({ factorId, code });
    expect(await screen.findByRole('alert')).toHaveTextContent('Verification failed');
    expect(onVerified).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'Continue', 'Recovery code', 'Single-use recovery code', 'Use recovery code'],
    ['ar', 'متابعة', 'رمز الاسترداد', 'رمز استرداد يُستخدم مرة واحدة', 'استخدام رمز الاسترداد'],
  ])('requires Auth verification for recovery in %s', async (locale, next, method, label, submit) => {
    const user = userEvent.setup();
    const { verify, rpc, onVerified } = renderMfa(true, locale);
    await user.click(screen.getByRole('button', { name: next }));
    expect(rpc).toHaveBeenCalledWith('mfa_policy_for_user_v1');
    await user.click(await screen.findByRole('button', { name: method }));
    const input = screen.getByLabelText(label);
    expect(input).toHaveAttribute('dir', 'ltr');
    verify.mockResolvedValueOnce({ error: new Error('rejected') });
    await user.type(input, code);
    await user.click(screen.getByRole('button', { name: submit }));
    expect(onVerified).not.toHaveBeenCalled();
    expect(input).toHaveValue('');
    await user.type(input, code);
    await user.click(screen.getByRole('button', { name: submit }));
    expect(verify).toHaveBeenCalledWith({ code });
    expect(onVerified).toHaveBeenCalledOnce();
  });

  it('issues, consumes and replaces a single Auth recovery set', async () => {
    const user = userEvent.setup();
    const valid = new Set<string>();
    const issue = (...codes: string[]) => {
      valid.clear();
      codes.forEach(value => valid.add(value));
      return { data: { codes } };
    };
    const generate = vi.fn(() => valid.size ? { error: { code: 'mfa_verified_factor_exists' } } : issue('first', 'unused'));
    const regenerate = vi.fn(() => issue('new'));
    const rpc = vi.fn().mockResolvedValue({ data: { recovery_codes_enabled: true, require_phishing_resistant: false } });
    const client = { rpc, auth: { mfa: { recoveryCodes: { generate, regenerate } } } };
    const spy = vi.spyOn(auth, 'getConsoleAuthClient').mockReturnValue(client as unknown as ReturnType<typeof auth.getConsoleAuthClient>);
    async function manage(expected: string) {
      const drawer = renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, { capabilities: [] });
      await user.click(await screen.findByText('Get recovery codes'));
      if (expected === 'new') {
        expect(regenerate).not.toHaveBeenCalled();
        await user.click(await screen.findByText('Replace all existing codes'));
      }
      expect(await screen.findByText(new RegExp(expected), { selector: 'pre' })).toHaveAttribute('dir', 'ltr');
      drawer.unmount();
    }
    async function useCode(value: string, allowed: boolean) {
      const { verify, onVerified, unmount } = renderMfa(true);
      verify.mockImplementation(({ code }) => ({ error: valid.delete(code) ? null : new Error() }));
      await user.click(screen.getByText('Continue'));
      await user.click(await screen.findByText('Recovery code'));
      await user.type(screen.getByLabelText('Single-use recovery code'), value);
      await user.click(screen.getByText('Use recovery code'));
      expect(verify).toHaveBeenCalledWith({ code: value });
      expect(onVerified).toHaveBeenCalledTimes(Number(allowed));
      unmount();
    }
    await manage('first');
    await useCode('first', true);
    await useCode('first', false);
    await manage('new');
    await useCode('unused', false);
    await useCode('new', true);
    spy.mockRestore();
  });

  it('restricts a phishing-resistant challenge to WebAuthn', async () => {
    const user = userEvent.setup();
    const { authenticate, onVerified } = renderMfa(true, 'en', true);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: 'Use a passkey' }));
    expect(authenticate).toHaveBeenCalledWith({ factorId: 'key' });
    expect(onVerified).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Recovery code')).toBeNull();
  });

  it('offers a self-only exit even when the visit requires an unavailable passkey', async () => {
    const { rpc, onVerified } = renderMfa(false);
    rpc.mockResolvedValueOnce({ data: { required_aal: 2, require_phishing_resistant: true,
      recovery_codes_enabled: false, webauthn_ready: false, support_session_id: 'visit' } });
    await userEvent.click(screen.getByText('Continue'));
    await userEvent.click(await screen.findByText('End support visit'));
    expect(rpc).toHaveBeenLastCalledWith('support_access_end_v1', { p_session_id: 'visit' });
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('hides disabled recovery even with an enrolled recovery factor', async () => {
    const user = userEvent.setup();
    renderMfa(true, 'en', false, false);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByLabelText('Six-digit authenticator code')).toBeInTheDocument();
    expect(screen.queryByText('Recovery code')).toBeNull();
  });

  it('does not fall back to enrollment when the policy lookup fails', async () => {
    const { rpc, enroll, onVerified } = renderMfa(false);
    rpc.mockResolvedValueOnce({ data: null, error: new Error('Unavailable') });
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(enroll).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
    expect(screen.queryByText('Recovery code')).toBeNull();
  });

  it.each([false, true])('requires WebAuthn registration with existing TOTP = %s', async (totp) => {
    const user = userEvent.setup();
    const { register, enroll, onVerified, challengeAndVerify } = renderMfa(totp, 'en', true, true, false);
    register.mockResolvedValueOnce({ error: new Error('Cancelled') });
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    if (totp) {
      await user.type(await screen.findByLabelText('Six-digit authenticator code'), code);
      expect(screen.queryByText('Set up a passkey')).toBeNull();
      expect(screen.queryByText('Recovery code')).toBeNull();
      await user.click(screen.getByText('Verify'));
      expect(challengeAndVerify).toHaveBeenCalledWith({ factorId, code });
      expect(onVerified).not.toHaveBeenCalled();
    }
    const setup = await screen.findByRole('button', { name: 'Set up a passkey' });
    await user.click(setup);
    expect(enroll).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
    await user.click(setup);
    expect(register).toHaveBeenCalledWith({ friendlyName: 'Passkey' });
    expect(onVerified).toHaveBeenCalledOnce();
  });
});
