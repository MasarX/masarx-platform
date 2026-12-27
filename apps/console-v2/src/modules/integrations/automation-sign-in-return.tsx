// automation-sign-in-return.tsx: where a provider sends the browser after a connection sign-in.
import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useLatestCallback } from '@/hooks/useLatestCallback';
import {
  finishSignIn,
  marketplaceError,
  MarketplaceError,
  type SignInResult,
} from '@/lib/data-source/automation-marketplace';
import { useI18n } from '@/lib/i18n';
import { takeProviderReturn } from '@/lib/integration-sign-in-return';

// The code works once, so one request serves every mount of this page.
let request: Promise<SignInResult> | null = null;

function finishOnce(): Promise<SignInResult> {
  const returned = takeProviderReturn();
  if (returned) request = finishSignIn(returned);
  return request ?? Promise.reject(new MarketplaceError('signInExpired'));
}

export function AutomationSignInReturn() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [failure, setFailure] = useState<string | null>(null);
  const open = (focus?: string) =>
    navigate({
      to: '/integrations/automation',
      search: { view: 'connections', ...(focus ? { focus } : {}) } as never,
      replace: true,
    });

  const connected = useLatestCallback((result: SignInResult) => {
    pushToast(
      t(
        result.connected
          ? 'automationMarketplace.connection.connected'
          : result.stillWorks
            ? 'automationMarketplace.connection.signInKept'
            : 'automationMarketplace.connection.signInAgain',
      ),
      result.connected ? 'good' : 'warn',
    );
    void open(result.connectionId);
  });
  const failed = useLatestCallback((error: unknown) =>
    setFailure(t(`automationMarketplace.errors.${marketplaceError(error).reason}`)),
  );

  useEffect(() => {
    let mounted = true;
    finishOnce().then(
      (result) => {
        if (mounted) connected(result);
      },
      (error: unknown) => {
        if (mounted) failed(error);
      },
    );
    return () => {
      mounted = false;
    };
  }, [connected, failed]);

  return (
    <div className="page">
      {failure ? (
        <StateView
          kind="error"
          title={t('automationMarketplace.connection.signInFailed')}
          hint={failure}
          action={
            <Button
              label={t('automationMarketplace.connection.backToConnections')}
              kind="primary"
              onClick={() => void open()}
            />
          }
        />
      ) : (
        <StateView kind="loading" title={t('automationMarketplace.connection.finishing')} />
      )}
    </div>
  );
}
