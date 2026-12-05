// #427: the V2 sign-in explains an invalid email and a paused Sign in, in English and Arabic, and never shows raw server text.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { getConsoleCatalog } from '@/lib/i18n-catalog';

const authMocks = vi.hoisted(() => ({
  signInConsoleWithPassword: vi.fn(async () => ({ access_token: 'tok' })),
  sendConsoleMagicLink: vi.fn(async () => {}),
}));

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    ...actual,
    getConsoleAuthClient: () => ({}),
    signInConsoleWithPassword: authMocks.signInConsoleWithPassword,
    sendConsoleMagicLink: authMocks.sendConsoleMagicLink,
  };
});

import { LoginModule } from './LoginModule';

const KEYS = [
  'sectionLabel', 'title', 'intro', 'email', 'password', 'submit', 'submitting', 'sendLink', 'sendingLink', 'linkSent',
  'emailInvalid', 'reasonEmail', 'reasonPassword', 'invalidCredentials', 'rateLimited', 'network', 'signInFailed',
  'linkFailed', 'notReadyTitle', 'notReadyHint',
] as const;
type Copy = Record<(typeof KEYS)[number], string>;

// The setup file preloads both catalogs; a missing key fails here rather than matching the key path on screen.
function loginCopy(locale: 'en' | 'ar'): Copy {
  const login = (getConsoleCatalog(locale)?.login ?? {}) as Record<string, unknown>;
  for (const key of KEYS) expect(typeof login[key], `${locale} login.${key}`).toBe('string');
  return login as Copy;
}

function renderLogin(locale: 'en' | 'ar') {
  return renderWithProviders(<LoginModule />, {
    locale,
    identity: { authStatus: 'unauthenticated', capabilities: [] },
  });
}

function describedText(element: HTMLElement) {
  const ids = (element.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
}

describe.each(['en', 'ar'] as const)('LoginModule validation (%s)', (locale) => {
  let copy: Copy;

  beforeEach(() => {
    localStorage.clear();
    authMocks.signInConsoleWithPassword.mockReset().mockResolvedValue({ access_token: 'tok' });
    authMocks.sendConsoleMagicLink.mockReset().mockResolvedValue(undefined);
    copy = loginCopy(locale);
  });

  it('has its own copy for every sign-in string', () => {
    // English and Arabic are different text, so the Arabic page is not English.
    const english = loginCopy('en');
    const arabic = loginCopy('ar');
    for (const key of KEYS) expect(arabic[key], key).not.toBe(english[key]);
    renderLogin(locale);
    expect(screen.getByRole('heading', { name: copy.title })).toBeInTheDocument();
    expect(screen.getByText(copy.intro)).toBeInTheDocument();
  });

  it('marks an invalid email after the field is left and tells the user what to fix', async () => {
    const user = userEvent.setup();
    renderLogin(locale);
    const email = screen.getByLabelText(copy.email, { selector: 'input' });

    await user.type(email, 'not-an-email');
    expect(email).not.toHaveAttribute('aria-invalid');
    await user.tab();

    expect(email).toHaveAttribute('aria-invalid', 'true');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(copy.emailInvalid);
    expect(describedText(email)).toBe(copy.emailInvalid);
    expect(screen.getByTestId('login-form')).toHaveAttribute('novalidate');

    await user.clear(email);
    await user.type(email, 'ops@example.com');
    expect(email).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('explains why Sign in and Send email link are paused', async () => {
    const user = userEvent.setup();
    renderLogin(locale);
    const signIn = screen.getByRole('button', { name: copy.submit });
    const sendLink = screen.getByRole('button', { name: copy.sendLink });

    for (const button of [signIn, sendLink]) {
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(describedText(button)).toBe(copy.reasonEmail);
    }
    expect(screen.getByText(copy.reasonEmail)).toBeVisible();

    await user.type(screen.getByLabelText(copy.email, { selector: 'input' }), 'ops@example.com');
    expect(describedText(signIn)).toBe(copy.reasonPassword);
    expect(sendLink).not.toHaveAttribute('aria-disabled');
    expect(sendLink).not.toHaveAttribute('aria-describedby');

    await user.type(screen.getByLabelText(copy.password, { selector: 'input' }), 'secret');
    expect(signIn).not.toHaveAttribute('aria-disabled');
    expect(signIn).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(copy.reasonPassword)).toBeNull();
  });

  it('checks the email before either button reaches the server', async () => {
    const user = userEvent.setup();
    renderLogin(locale);
    const email = screen.getByLabelText(copy.email, { selector: 'input' });

    await user.type(email, 'not-an-email');
    await user.click(screen.getByRole('button', { name: copy.sendLink }));
    await user.type(screen.getByLabelText(copy.password, { selector: 'input' }), 'secret');
    await user.click(screen.getByRole('button', { name: copy.submit }));

    expect(authMocks.sendConsoleMagicLink).not.toHaveBeenCalled();
    expect(authMocks.signInConsoleWithPassword).not.toHaveBeenCalled();
    expect(email).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(copy.emailInvalid);
  });

  it('shows catalog copy instead of the server error text', async () => {
    authMocks.signInConsoleWithPassword.mockRejectedValueOnce(new Error('Raw backend detail token=synthetic'));
    authMocks.sendConsoleMagicLink.mockRejectedValueOnce(new Error('Raw backend link detail'));
    const user = userEvent.setup();
    renderLogin(locale);

    await user.type(screen.getByLabelText(copy.email, { selector: 'input' }), 'ops@example.com');
    await user.click(screen.getByRole('button', { name: copy.sendLink }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(copy.linkFailed));

    await user.type(screen.getByLabelText(copy.password, { selector: 'input' }), 'secret');
    await user.click(screen.getByRole('button', { name: copy.submit }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(copy.signInFailed));
    expect(screen.queryByText(/Raw backend/)).toBeNull();
  });

  // Only a wrong email or password asks the user to check them; a rate limit asks them to wait.
  it.each([
    ['password', 'invalidCredentials', { code: 'invalid_credentials', status: 400, message: 'Raw backend detail' }],
    ['password', 'rateLimited', { code: 'over_request_rate_limit', status: 429, message: 'Raw backend detail' }],
    ['password', 'network', { name: 'AuthRetryableFetchError', status: 0, message: 'Raw backend detail' }],
    ['password', 'signInFailed', { code: 'unexpected_failure', status: 500, message: 'Raw backend detail' }],
    ['link', 'rateLimited', { code: 'over_email_send_rate_limit', status: 429, message: 'Raw backend detail' }],
    ['link', 'network', { name: 'AuthRetryableFetchError', status: 0, message: 'Raw backend detail' }],
    ['link', 'linkFailed', { code: 'unexpected_failure', status: 500, message: 'Raw backend detail' }],
  ] as const)('a %s failure shows login.%s', async (action, key, error) => {
    const user = userEvent.setup();
    renderLogin(locale);
    await user.type(screen.getByLabelText(copy.email, { selector: 'input' }), 'ops@example.com');
    if (action === 'link') {
      authMocks.sendConsoleMagicLink.mockRejectedValueOnce(error);
      await user.click(screen.getByRole('button', { name: copy.sendLink }));
    } else {
      authMocks.signInConsoleWithPassword.mockRejectedValueOnce(error);
      await user.type(screen.getByLabelText(copy.password, { selector: 'input' }), 'secret');
      await user.click(screen.getByRole('button', { name: copy.submit }));
    }
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(copy[key]));
    expect(screen.queryByText(/Raw backend/)).toBeNull();
  });

  it('passes the email to the auth calls as typed; auth.ts trims it', async () => {
    const user = userEvent.setup();
    renderLogin(locale);
    await user.type(screen.getByLabelText(copy.email, { selector: 'input' }), ' ops@example.com ');
    await user.click(screen.getByRole('button', { name: copy.sendLink }));
    await user.type(screen.getByLabelText(copy.password, { selector: 'input' }), 'secret');
    await user.click(screen.getByRole('button', { name: copy.submit }));
    await waitFor(() => expect(authMocks.signInConsoleWithPassword).toHaveBeenCalled());
    expect(authMocks.sendConsoleMagicLink).toHaveBeenCalledWith(' ops@example.com ');
    expect(authMocks.signInConsoleWithPassword).toHaveBeenCalledWith({ email: ' ops@example.com ', password: 'secret' });
  });
});
