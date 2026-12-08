import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import {
  CONSOLE_LOGIN_PATH,
  completeConsoleAuthCallback,
  consumeConsoleAuthRedirect,
  navigateToConsoleAuthTarget,
} from '@/lib/auth';
import { useT } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';

type CallbackErrorState = { message?: string } | null;

export function AuthCallbackModule() {
  const t = useT();
  const { refreshSession } = useIdentity();
  const [error, setError] = useState<CallbackErrorState>(null);

  useEffect(() => {
    let active = true;
    async function complete() {
      try {
        await completeConsoleAuthCallback();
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
  }, [refreshSession]);

  const fallbackError = t('consoleFinal.authCallback.unableToComplete');
  const errorHint = error ? error.message || fallbackError : null;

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
