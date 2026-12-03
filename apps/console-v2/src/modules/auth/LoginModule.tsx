import { useEffect, useMemo, useRef, useState } from 'react';
import { AuthMfa } from '@masarx/ui/auth-mfa';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import {
  CONSOLE_LOGIN_PATH,
  consumeConsoleAuthRedirect,
  getConsoleAuthClient,
  rememberConsoleAuthRedirect,
  sendConsoleMagicLink,
  signInConsoleWithPassword,
  signOutConsole,
} from '@/lib/auth';
import { useT } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { reportEvent } from '@/lib/telemetry';

// Same rule as the input's `pattern`, checked in code so the translated message replaces the browser's bubble.
const EMAIL_PATTERN = '[^@\\s]+@[^@\\s]+\\.[^@\\s]+';
const EMAIL_RE = new RegExp(`^${EMAIL_PATTERN}$`);
const EMAIL_ERROR_ID = 'login-email-error';
const SUBMIT_REASON_ID = 'login-submit-reason';

// Users see catalog copy; telemetry gets only the auth error's code and status, never its text.
function reportSignInError(context: string, error: unknown) {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  reportEvent({
    kind: 'ui.auth.signin.error',
    payload: { context, code: typeof code === 'string' ? code : null, status: typeof status === 'number' ? status : null },
  });
}

function redirectToStoredTarget() {
  if (typeof window === 'undefined') return;
  const target = consumeConsoleAuthRedirect();
  try {
    window.history.replaceState(null, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  } catch {
    window.location.assign(target);
  }
}

export function LoginModule() {
  const t = useT();
  const identity = useIdentity();
  const authConfigured = useMemo(() => Boolean(getConsoleAuthClient()), []);
  const emailRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailInvalid, setEmailInvalid] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkSubmitting, setLinkSubmitting] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const redirectTo = params.get('redirect_to');
    if (redirectTo) rememberConsoleAuthRedirect(redirectTo);
  }, []);

  useEffect(() => {
    if (identity.isAuthenticated && authConfigured) {
      redirectToStoredTarget();
    }
  }, [authConfigured, identity.isAuthenticated]);

  const hasEmail = email.trim().length > 0;
  const hasPassword = password.length > 0;
  // A missing field pauses the buttons (focusable, aria-disabled) and the visible reason says which field.
  const submitReason = !hasEmail ? t('login.reasonEmail') : !hasPassword ? t('login.reasonPassword') : null;

  function validateEmail() {
    const valid = EMAIL_RE.test(email.trim());
    setEmailInvalid(!valid);
    if (!valid) emailRef.current?.focus();
    return valid;
  }

  async function handlePasswordSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hasEmail || !hasPassword || submitting || !validateEmail()) return;
    setSubmitting(true);
    setMessage(null);
    try {
      await signInConsoleWithPassword({ email: email.trim(), password });
      await identity.refreshSession();
      redirectToStoredTarget();
    } catch (error) {
      reportSignInError('password', error);
      setMessage(t('login.signInFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMagicLink() {
    if (!hasEmail || linkSubmitting || !validateEmail()) return;
    setLinkSubmitting(true);
    setMessage(null);
    try {
      await sendConsoleMagicLink(email.trim());
      setMessage(t('login.linkSent'));
    } catch (error) {
      reportSignInError('magic_link', error);
      setMessage(t('login.linkFailed'));
    } finally {
      setLinkSubmitting(false);
    }
  }

  if (!authConfigured) {
    return (
      <main className="page" data-testid="login-module" style={{ padding: 24 }}>
        <StateView kind="error" title={t('login.notReadyTitle')} hint={t('login.notReadyHint')} />
      </main>
    );
  }

  const authClient = identity.authStatus === 'mfa_required' ? getConsoleAuthClient() : null;
  if (authClient) {
    return (
      <main className="page" data-testid="login-module" style={{ padding: 24 }}>
        <AuthMfa
          mfa={authClient.auth.mfa}
          onVerified={identity.refreshSession}
          onSignOut={signOutConsole}
        />
      </main>
    );
  }

  const inputStyle = (invalid: boolean) => ({
    minHeight: 40,
    border: `1px solid ${invalid ? 'var(--danger)' : 'var(--line)'}`,
    borderRadius: 6,
    padding: '0 10px',
    background: 'var(--bg)',
    color: 'var(--ink)',
  });

  return (
    <main
      className="page"
      data-testid="login-module"
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'var(--bg)',
      }}
    >
      <section
        aria-label={t('login.sectionLabel')}
        style={{
          width: 'min(100%, 420px)',
          border: '1px solid var(--line)',
          borderRadius: 8,
          background: 'var(--panel)',
          padding: 24,
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div style={{ marginBottom: 20 }}>
          <h1 style={{ margin: 0, fontSize: 24, lineHeight: 1.2 }}>{t('login.title')}</h1>
          <p style={{ margin: '8px 0 0', color: 'var(--ink-2)' }}>{t('login.intro')}</p>
        </div>

        <form data-testid="login-form" noValidate onSubmit={handlePasswordSubmit}>
          <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
            <label style={{ display: 'grid', gap: 6 }}>
              <span className="section-eyebrow">{t('login.email')}</span>
              <input
                ref={emailRef}
                aria-label={t('login.email')}
                aria-invalid={emailInvalid || undefined}
                aria-describedby={emailInvalid ? EMAIL_ERROR_ID : undefined}
                autoComplete="email"
                inputMode="email"
                type="text"
                value={email}
                pattern={EMAIL_PATTERN}
                onChange={(event) => {
                  setEmail(event.target.value);
                  // Once shown, the message clears as soon as the address is valid or the field is empty.
                  const next = event.target.value.trim();
                  if (emailInvalid) setEmailInvalid(next.length > 0 && !EMAIL_RE.test(next));
                }}
                onBlur={() => {
                  if (hasEmail) setEmailInvalid(!EMAIL_RE.test(email.trim()));
                }}
                style={inputStyle(emailInvalid)}
              />
            </label>
            {emailInvalid ? (
              <p id={EMAIL_ERROR_ID} role="alert" style={{ margin: 0, fontSize: 12.5, color: 'var(--danger-ink)' }}>
                {t('login.emailInvalid')}
              </p>
            ) : null}
          </div>

          <label style={{ display: 'grid', gap: 6, marginBottom: 16 }}>
            <span className="section-eyebrow">{t('login.password')}</span>
            <input
              aria-label={t('login.password')}
              autoComplete="current-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              style={inputStyle(false)}
            />
          </label>

          {message ? (
            <p role="status" style={{ margin: '0 0 12px', color: 'var(--ink-2)' }}>
              {message}
            </p>
          ) : null}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              label={submitting ? t('login.submitting') : t('login.submit')}
              iconName="right"
              kind="primary"
              type="submit"
              disabled={submitting}
              pausedReasonId={submitReason ? SUBMIT_REASON_ID : undefined}
            />
            <Button
              label={linkSubmitting ? t('login.sendingLink') : t('login.sendLink')}
              iconName="inbox"
              kind="ghost"
              disabled={linkSubmitting}
              pausedReasonId={hasEmail ? undefined : SUBMIT_REASON_ID}
              onClick={handleMagicLink}
            />
          </div>
          {submitReason ? (
            <p id={SUBMIT_REASON_ID} className="write-off" style={{ margin: '8px 0 0' }}>
              {submitReason}
            </p>
          ) : null}
        </form>
      </section>
      <span aria-hidden="true" data-login-path={CONSOLE_LOGIN_PATH} />
    </main>
  );
}
