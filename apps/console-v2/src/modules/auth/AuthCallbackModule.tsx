import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import {
  CONSOLE_AUTH_CALLBACK_PATH,
  CONSOLE_LOGIN_PATH,
  completeConsoleAuthCallback,
  consumeConsoleAuthRedirect,
  navigateToConsoleAuthTarget,
} from '@/lib/auth';
import { useT } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { SetPassword } from './SetPassword';

type CallbackErrorState = { message?: string } | null;

function callbackParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  return url.searchParams.get(name) ?? new URLSearchParams(url.hash.slice(1)).get(name);
}

export function AuthCallbackModule() {
  const t = useT();
  const { refreshSession } = useIdentity();
  const [error, setError] = useState<CallbackErrorState>(null);
  // Read before the link is used up: a recovery link ends on the set-password screen, not in Console.
  const [isRecovery] = useState(() => callbackParam('type') === 'recovery');
  const [linkExpired] = useState(() => callbackParam('error_code') === 'otp_expired');
  const [recoveryEmail, setRecoveryEmail] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function complete() {
      try {
        const session = await completeConsoleAuthCallback();
        if (isRecovery) {
          // Drop the tokens from the address bar and history.
          window.history.replaceState(null, '', CONSOLE_AUTH_CALLBACK_PATH);
          if (active) setRecoveryEmail(session?.user?.email ?? '');
          return;
        }
        await refreshSession();
        if (!active || typeof window === 'undefined') return;
        navigateToConsoleAuthTarget(consumeConsoleAuthRedirect(), 'replace');
      } catch (e) {
        if (active) {
          const message = (e as Error)?.message?.trim();
          setError(message ? { message } : {});
        }
      }
    }
    void complete();
    return () => {
      active = false;
    };
  }, [isRecovery, refreshSession]);

  if (recoveryEmail !== null) return <SetPassword email={recoveryEmail} />;

  const fallbackError = t('consoleFinal.authCallback.unableToComplete');
  const errorHint = error
    ? linkExpired
      ? t('consoleFinal.authCallback.linkExpired')
      : error.message || fallbackError
    : null;

  return (
    <main className="page" data-testid="auth-callback-module" style={{ padding: 24 }}>
      <StateView
        kind={error ? 'error' : 'loading'}
        title={
          error
            ? t('consoleFinal.authCallback.failedTitle')
            : t('consoleFinal.authCallback.loadingTitle')
        }
        hint={errorHint ?? t('consoleFinal.authCallback.loadingHint')}
        action={
          error ? (
            <Button
              label={t('consoleFinal.authCallback.backToSignIn')}
              iconName="arrowL"
              kind="primary"
              onClick={() => {
                window.location.assign(CONSOLE_LOGIN_PATH);
              }}
            />
          ) : null
        }
      />
    </main>
  );
}
