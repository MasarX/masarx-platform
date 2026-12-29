import { useEffect, useRef, useState } from 'react';
import { AUTH_PASSWORD_MAX_BYTES, AUTH_PASSWORD_MINIMUM_LENGTH } from '@masarx/config';
import { classifySignInError } from '@masarx/ui/auth-errors';
import { AuthMfa } from '@masarx/ui/auth-mfa';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { CONSOLE_LOGIN_PATH, getConsoleAuthClient, signOutConsole } from '@/lib/auth';
import { fill, fillNodes, useI18n } from '@/lib/i18n';

// The hosted Auth password length (supabase/config.toml) and the bcrypt byte limit.
const PORTAL_HREF = '/portal/';
const RULE_ID = 'set-password-rule';
const ERROR_ID = 'set-password-error';

// Users see catalog copy chosen by the auth error's code, never its text.
function failureKey(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  if (code === 'weak_password') return 'weak';
  if (code === 'same_password') return 'same';
  if (code === 'session_not_found' || code === 'session_expired' || name === 'AuthSessionMissingError')
    return 'expired';
  return classifySignInError(error) === 'network' ? 'network' : 'failed';
}

const inputStyle = {
  minHeight: 40,
  border: '1px solid var(--line)',
  borderRadius: 6,
  padding: '0 10px',
  background: 'var(--paper)',
  color: 'var(--ink)',
};

/** Where a password reset link ends. It serves Console, Portal and driver accounts, so it needs no Console access. */
export function SetPassword({ email }: { email: string }) {
  const { t, fmtNumber } = useI18n();
  const text = (key: string) => t(`consoleFinal.setPassword.${key}`);
  const [client] = useState(getConsoleAuthClient);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState<'checking' | 'mfa' | 'form' | 'done'>('checking');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // An account with a second factor must confirm it before Auth accepts a new password.
  useEffect(() => {
    let active = true;
    void client?.auth.mfa.getAuthenticatorAssuranceLevel().then(({ data }) => {
      if (active) setStep(data?.nextLevel === 'aal2' && data.currentLevel !== 'aal2' ? 'mfa' : 'form');
    });
    return () => {
      active = false;
    };
  }, [client]);

  useEffect(() => {
    if (step === 'form' || step === 'done') headingRef.current?.focus();
  }, [step]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client || saving) return;
    if (password.length < AUTH_PASSWORD_MINIMUM_LENGTH) return setError('rule');
    if (new TextEncoder().encode(password).length > AUTH_PASSWORD_MAX_BYTES) return setError('tooLong');
    if (password !== confirm) return setError('mismatch');
    setSaving(true);
    setError(null);
    try {
      const { error: updateError } = await client.auth.updateUser({ password });
      if (updateError) throw updateError;
      setPassword('');
      setConfirm('');
      setStep('done');
      // The link's session has done its job. The person signs in to their own app with the new password.
      await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
    } catch (e) {
      setError(failureKey(e));
    } finally {
      setSaving(false);
    }
  }

  if (step === 'checking') {
    return (
      <main className="page" data-testid="set-password" style={{ padding: 24 }}>
        <StateView kind="loading" />
      </main>
    );
  }

  if (step === 'mfa' && client) {
    return (
      <main className="page" data-testid="set-password" style={{ padding: 24 }}>
        <AuthMfa
          mfa={client.auth.mfa}
          onVerified={() => setStep('form')}
          onSignOut={async () => {
            await signOutConsole();
            window.location.assign(CONSOLE_LOGIN_PATH);
          }}
        />
      </main>
    );
  }

  const fields = [
    { key: 'newPassword', value: password, onChange: setPassword },
    { key: 'confirmPassword', value: confirm, onChange: setConfirm },
  ];

  return (
    <main
      className="page"
      data-testid="set-password"
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'var(--paper-2)',
      }}
    >
      <section
        style={{
          width: 'min(100%, 420px)',
          border: '1px solid var(--line)',
          borderRadius: 8,
          background: 'var(--paper-raise)',
          padding: 24,
          boxShadow: 'var(--shadow-soft)',
        }}
      >
        <h1
          ref={headingRef}
          tabIndex={-1}
          style={{ margin: 0, fontSize: 24, lineHeight: 1.2, outline: 'none' }}
        >
          {text(step === 'done' ? 'doneTitle' : 'title')}
        </h1>
        <p style={{ margin: '8px 0 20px', color: 'var(--ink-2)' }}>
          {step === 'done'
            ? text('doneHint')
            : email
              ? fillNodes(text('intro'), { email: <bdi>{email}</bdi> })
              : text('introNoEmail')}
        </p>
        {step === 'done' ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              label={text('openConsole')}
              kind="primary"
              onClick={() => window.location.assign(CONSOLE_LOGIN_PATH)}
            />
            <Button
              label={text('openPortal')}
              kind="ghost"
              onClick={() => window.location.assign(PORTAL_HREF)}
            />
          </div>
        ) : (
          <form noValidate onSubmit={handleSubmit}>
            {/* Tells password managers which account the new password belongs to. */}
            <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
            {fields.map((field) => (
              <label key={field.key} style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
                <span className="section-eyebrow">{text(field.key)}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? `${RULE_ID} ${ERROR_ID}` : RULE_ID}
                  value={field.value}
                  onChange={(event) => field.onChange(event.target.value)}
                  style={inputStyle}
                />
              </label>
            ))}
            <p id={RULE_ID} className="state__hint" style={{ margin: '0 0 12px' }}>
              {fill(text('rule'), { min: fmtNumber(AUTH_PASSWORD_MINIMUM_LENGTH) })}
            </p>
            {error ? (
              <p id={ERROR_ID} role="alert" style={{ margin: '0 0 12px', color: 'var(--danger-ink)' }}>
                {fill(text(error), { min: fmtNumber(AUTH_PASSWORD_MINIMUM_LENGTH) })}
              </p>
            ) : null}
            <Button label={text(saving ? 'saving' : 'save')} kind="primary" type="submit" disabled={saving} />
          </form>
        )}
      </section>
    </main>
  );
}
