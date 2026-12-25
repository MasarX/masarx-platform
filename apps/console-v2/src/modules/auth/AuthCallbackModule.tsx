import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import {
  CONSOLE_AUTH_CALLBACK_PATH,
  CONSOLE_LOGIN_PATH,
  completeConsoleAuthCallback,
  consumeConsoleAuthRedirect,
  navigateToConsoleAuthTarget,
  readConsoleAuthLink,
  type ConsoleAuthLink,
} from '@/lib/auth';
import { fillNodes, useT } from '@/lib/i18n';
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
  const [link, setLink] = useState<ConsoleAuthLink | null>(null);

  const complete = useCallback(
    async (isActive: () => boolean, confirmedLink?: ConsoleAuthLink) => {
      try {
        if (!confirmedLink) {
          const unconfirmed = await readConsoleAuthLink();
          if (!isActive()) return;
          if (unconfirmed) {
            setLink(unconfirmed);
            return;
          }
        }
        const session = await completeConsoleAuthCallback(confirmedLink);
        if (isRecovery) {
          // Drop the tokens from the address bar and history.
          window.history.replaceState(null, '', CONSOLE_AUTH_CALLBACK_PATH);
          if (isActive()) setRecoveryEmail(session?.user?.email ?? '');
          return;
        }
        await refreshSession();
        if (!isActive() || typeof window === 'undefined') return;
        navigateToConsoleAuthTarget(consumeConsoleAuthRedirect(), 'replace');
      } catch (e) {
        if (isActive()) {
          const message = (e as Error)?.message?.trim();
          setError(message ? { message } : {});
        }
      }
    },
    [isRecovery, refreshSession],
  );

  useEffect(() => {
    let active = true;
    void complete(() => active);
    return () => {
      active = false;
    };
  }, [complete]);

  if (recoveryEmail !== null) return <SetPassword email={recoveryEmail} />;

  const fallbackError = t('consoleFinal.authCallback.unableToComplete');
  const errorHint = error
    ? linkExpired
      ? t('consoleFinal.authCallback.linkExpired')
      : error.message || fallbackError
    : null;

  if (link && !error) {
    return (
      <main className="page" data-testid="auth-callback-module" style={{ padding: 24 }}>
        <StateView
          kind="empty"
          title={t('consoleFinal.authCallback.confirmTitle')}
          hint={fillNodes(t('consoleFinal.authCallback.confirmHint'), { email: <bdi>{link.email}</bdi> })}
          action={
            <div className="row">
              <Button
                label={t('consoleFinal.authCallback.confirmAction')}
                kind="primary"
                onClick={() => {
                  setLink(null);
                  void complete(() => true, link);
                }}
              />
              <Button
                label={t('consoleFinal.authCallback.confirmCancel')}
                kind="ghost"
                onClick={() => {
                  window.location.replace(CONSOLE_LOGIN_PATH);
                }}
              />
            </div>
          }
        />
      </main>
    );
  }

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
