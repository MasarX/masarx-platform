import type { ComponentProps } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { AuthMfa } from '@masarx/ui/auth-mfa';
import * as auth from '@/lib/auth';
import { MyAccountDrawer } from '@/shell/MyAccountDrawer';
import { renderWithProviders, type RenderWithProvidersOptions } from '@/test/render';

const code = String(1200 * 132 + 90);
const factorId = 'test-factor';

const policy = {
  required_aal: 2,
  require_phishing_resistant: false,
  recovery_codes_enabled: true,
  webauthn_ready: true,
};
const resistant = { ...policy, require_phishing_resistant: true };
const registrationOff = { ...policy, webauthn_ready: false, recovery_codes_enabled: false };
const success = () => vi.fn().mockResolvedValue({ data: { access_token: factorId }, error: null });

function renderMfa(hasFactor: boolean, locale = 'en', data = policy, hasKey = hasFactor) {
  const rpc = vi.fn().mockResolvedValue({ data });
  const recoveryCodes = { verify: success() };
  const webauthn = { authenticate: success(), register: success() };
  const totp = hasFactor ? [{ id: factorId }] : [];
  const listFactors = vi.fn().mockResolvedValue({
    data: { totp, webauthn: hasKey ? [{ id: 'key' }] : [], recovery_code: [{ id: 'codes' }], all: [] },
    error: null,
  });
  const enroll = vi.fn().mockResolvedValue({
    data: { id: factorId, totp: { qr_code: 'data:image/svg+xml,%3Csvg%2F%3E', secret: 'sample-setup-key' } },
    error: null,
  });
  const challengeAndVerify = vi.fn().mockResolvedValue({ data: {}, error: null });
  const onVerified = vi.fn();
  const mfa = { listFactors, enroll, challengeAndVerify, webauthn, recoveryCodes };
  const client = { auth: { mfa }, rpc } as unknown as ComponentProps<typeof AuthMfa>['client'];
  const { unmount } = render(
    <NextIntlClientProvider locale={locale}>
      <AuthMfa client={client} onVerified={onVerified} onSignOut={vi.fn()} />
    </NextIntlClientProvider>,
  );
  return { unmount, enroll, challengeAndVerify, onVerified, ...recoveryCodes, ...webauthn, rpc };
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
  ])('issues, verifies and rotates codes in %s', async (locale, next, method, label, submit) => {
    const user = userEvent.setup();
    let valid = new Set<string>();
    const issue = (...codes: string[]) => {
      valid = new Set(codes);
      return { data: { codes } };
    };
    const exists = { error: { code: 'mfa_verified_factor_exists' } };
    const generate = () => (valid.size ? exists : issue('first', 'unused'));
    const regenerate = vi.fn(() => issue('new'));
    const rpc = async () => ({ data: policy });
    const client = { rpc, auth: { mfa: { recoveryCodes: { generate, regenerate } } } };
    const spy = vi
      .spyOn(auth, 'getConsoleAuthClient')
      .mockReturnValue(client as unknown as ReturnType<typeof auth.getConsoleAuthClient>);
    async function manage(expected: string) {
      const ar = locale === 'ar';
      const options: RenderWithProvidersOptions = { capabilities: [], locale: ar ? 'ar' : 'en' };
      const drawer = renderWithProviders(<MyAccountDrawer open onClose={vi.fn()} />, options);
      await user.click(await screen.findByText(ar ? 'الحصول على رموز الاسترداد' : 'Get recovery codes'));
      if (expected === 'new') {
        expect(regenerate).not.toHaveBeenCalled();
        const replace = ar ? 'استبدال جميع الرموز الحالية' : 'Replace all existing codes';
        await user.click(await screen.findByText(replace));
      }
      const codes = await screen.findByText(new RegExp(expected), { selector: 'pre' });
      expect(codes).toHaveAttribute('dir', 'ltr');
      drawer.unmount();
    }
    async function recover(rejected: string, accepted: string) {
      const { verify, rpc, onVerified, unmount } = renderMfa(true, locale);
      verify.mockImplementation(({ code }) => ({ error: valid.delete(code) ? null : new Error() }));
      await user.click(screen.getByRole('button', { name: next }));
      expect(rpc).toHaveBeenCalledWith('mfa_policy_for_user_v1');
      await user.click(await screen.findByRole('button', { name: method }));
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute('dir', 'ltr');
      for (const [index, value] of [rejected, accepted, accepted].entries()) {
        await user.type(input, value);
        await user.click(screen.getByRole('button', { name: submit }));
        expect(verify).toHaveBeenNthCalledWith(index + 1, { code: value });
        expect(input).toHaveValue('');
        expect(onVerified).toHaveBeenCalledTimes(index === 0 ? 0 : 1);
      }
      expect(screen.getByRole('alert')).toBeVisible();
      unmount();
    }
    await manage('first');
    await recover('invalid', 'first');
    await manage('new');
    await recover('unused', 'new');
    spy.mockRestore();
  });

  it.each([
    ['phishing-resistant challenge', true, resistant],
    ['passkey-only admin with registration off', false, registrationOff],
    ['resistant visit with registration off', true, { ...resistant, webauthn_ready: false }],
  ] as const)('only authenticates an existing passkey for a %s', async (_, totp, requirement) => {
    const { authenticate, register, enroll, onVerified } = renderMfa(totp, 'en', requirement, true);
    authenticate.mockResolvedValueOnce({ error: new Error('Unavailable') });
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const useKey = await screen.findByRole('button', { name: 'Use a passkey' });
    await userEvent.click(useKey);
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(onVerified).not.toHaveBeenCalled();
    await userEvent.click(useKey);
    expect(register).not.toHaveBeenCalled();
    expect(enroll).not.toHaveBeenCalled();
    expect(authenticate).toHaveBeenCalledWith({ factorId: 'key' });
    expect(onVerified).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Recovery code')).toBeNull();
  });

  it('offers a self-only exit even when the visit requires an unavailable passkey', async () => {
    const { rpc, onVerified, register, enroll } = renderMfa(false);
    const visit = { ...resistant, webauthn_ready: false, support_session_id: 'visit' };
    rpc.mockResolvedValueOnce({ data: visit });
    await userEvent.click(screen.getByText('Continue'));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByText('Set up a passkey')).toBeNull();
    expect(enroll).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByText('End support visit'));
    expect(rpc).toHaveBeenLastCalledWith('support_access_end_v1', { p_session_id: 'visit' });
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('hides disabled recovery even with an enrolled recovery factor', async () => {
    renderMfa(true, 'en', { ...policy, recovery_codes_enabled: false });
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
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
    const { register, enroll, onVerified, challengeAndVerify } = renderMfa(totp, 'en', resistant, false);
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
