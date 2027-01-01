import { useLayoutEffect, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import {
  canWriteOperations,
  entitlementSummaryReader,
  ENTITLEMENT_SUMMARY_RPC,
} from '@masarx/api/entitlements';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { hasConsoleLiveBackend } from '@/lib/api';
import { billingPath, useBillingAccess } from '@/lib/useBillingAccess';
import { bindConsoleAccess } from '@/lib/entitlement-policy';
import { useIdentity } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { getSupabaseClient } from '@/lib/supabase';

// Inert covers native events. React portal actions also bubble through their parent here.
function blockAction(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

interface GateProps {
  pathname: string;
  children: ReactNode;
}

export function EntitlementGate({ pathname, children }: GateProps) {
  const { user, supportSession, currentTenantId } = useIdentity();
  const organizationId = currentTenantId();
  const key = JSON.stringify([user.id, user.organization_id, supportSession?.id, organizationId]);
  if (!hasConsoleLiveBackend()) return <div className="main__inner">{children}</div>;
  return (
    <LiveGate key={key} pathname={pathname} organizationId={organizationId}>
      {children}
    </LiveGate>
  );
}

function LiveGate({ pathname, organizationId, children }: GateProps & { organizationId: string }) {
  const identity = useIdentity();
  const { user, supportSession } = identity;
  const { canRead, canWrite } = useBillingAccess();
  const { t } = useI18n();
  const router = useRouter();
  const own = organizationId === user.organization_id;
  const platform = identity.isPlatformUser() && !supportSession;
  const platformHome = platform && own;
  const valid = Boolean(
    user.id &&
    organizationId &&
    identity.isAuthenticated &&
    (platform || (own && (!supportSession || supportSession.organization_id === organizationId))),
  );
  const query = useQuery({
    queryKey: [ENTITLEMENT_SUMMARY_RPC, user.id, user.organization_id, supportSession?.id, organizationId],
    enabled: valid && !platformHome,
    queryFn: ({ signal }) =>
      entitlementSummaryReader(async (rpc, args, options) => {
        const client = getSupabaseClient();
        if (!client) throw new Error('missing_backend');
        const result = await client
          .rpc(rpc, args)
          .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]));
        if (result.error) throw result.error;
        return result.data;
      })(organizationId),
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    retry: false,
  });

  const loading = valid && !platformHome && (query.isPending || query.fetchStatus !== 'idle');
  const summary = !loading && query.isSuccess && query.isFetchedAfterMount ? query.data : null;
  const verified = valid && (platformHome || summary?.organization_id === organizationId);
  const state = summary?.state ?? 'unknown';
  const operations =
    verified && canWriteOperations(state) && (!supportSession || supportSession.allow_changes);
  const billingRead = verified && canRead;
  const billingWrite = verified && canWrite;
  const billingPage = pathname === billingPath;
  const readOnly = loading || (!platformHome && !billingPage && !canWriteOperations(state));
  const supportExpiry = supportSession ? Date.parse(supportSession.expires_at) : undefined;

  useLayoutEffect(
    () =>
      bindConsoleAccess({
        organizationId,
        platformHome: valid && platformHome,
        operations,
        billingRead,
        billingWrite,
        supportExpiry,
      }),
    [organizationId, valid, platformHome, operations, billingRead, billingWrite, supportExpiry],
  );

  // On refocus keep unfinished forms mounted but inert until the fresh answer arrives.
  if (loading && !query.isFetchedAfterMount) {
    return <StateView kind="loading" title={t('saasBilling.access.loading')} />;
  }
  if (!loading && !verified) {
    return (
      <StateView
        kind="error"
        title={t('saasBilling.access.unavailable')}
        hint={t('saasBilling.access.contact')}
        onRetry={valid ? () => void query.refetch() : undefined}
      />
    );
  }
  if (billingPage && !canRead) {
    return <StateView kind="denied" hint={t('saasBilling.access.contact')} />;
  }

  return (
    <>
      {loading ? (
        <div className="support-banner" role="status">
          {t('saasBilling.access.loading')}
        </div>
      ) : !platformHome && state !== 'healthy' ? (
        <div className="support-banner" role="status">
          <span className="support-banner__text">
            {t(`saasBilling.access.${state}`)}
            {!billingWrite ? ` ${t('saasBilling.access.contact')}` : null}
          </span>
          {billingRead && !billingPage ? (
            <Button
              size="sm"
              label={t('saasBilling.access.review')}
              onClick={() => void router.navigate({ to: billingPath })}
            />
          ) : null}
          {state === 'unknown' ? (
            <Button size="sm" label={t('common.retry')} onClick={() => void query.refetch()} />
          ) : null}
        </div>
      ) : null}
      <div
        className="main__inner"
        inert={readOnly}
        onClickCapture={readOnly ? blockAction : undefined}
        onSubmitCapture={readOnly ? blockAction : undefined}
      >
        {children}
      </div>
    </>
  );
}
