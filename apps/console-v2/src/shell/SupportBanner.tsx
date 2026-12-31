// SupportBanner.tsx: shows staff that they are inside one organization, until when, and lets them leave.
import { useEffect } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { HOUR_MINUTE, fillNodes, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useSupportAccessEnd } from '@/lib/tenant-queries';
import { useScopeRefresh } from '@/lib/useScopeRefresh';
import * as tenants from '@/lib/data-source/tenants';

const RETRY_MS = 30_000;

export function SupportBanner() {
  const { user, supportSession, currentTenantId, isTenantUser } = useIdentity();
  const { t, fmtTime } = useI18n();
  const end = useSupportAccessEnd();
  const refreshScope = useScopeRefresh();
  const expiresAt = supportSession?.expires_at;
  const tenantId = !supportSession && isTenantUser() ? currentTenantId() : '';
  const { data: tenantAlert } = useQuery({
    queryKey: ['tenant_admin', 'support-alert', user.id, tenantId],
    queryFn: tenants.ui_tenant_support_alert_v1,
    enabled: Boolean(tenantId),
    refetchInterval: RETRY_MS,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => tenants.support_access_revoke_v1(id),
    onSuccess: refreshScope,
    onError: () => pushToast(t('platformTenants.endFailed'), 'danger'),
  });

  useEffect(() => {
    if (!expiresAt) return undefined;
    // The floor keeps a browser clock that runs ahead of the server from reloading without pause.
    const wait = Math.max(Date.parse(expiresAt) - Date.now() + 1_000, RETRY_MS);
    const timer = window.setTimeout(() => void refreshScope(), wait);
    return () => window.clearTimeout(timer);
  }, [expiresAt, refreshScope]);

  if (!supportSession) {
    if (!tenantId || !tenantAlert?.active) return null;
    return (
      <div className="support-banner" role="alert" data-testid="support-access-tenant-alert">
        <span className="support-banner__text">
          {fillNodes(t('supportBanner.tenantText'), {
            name: <bdi>{tenantAlert.staff_name?.trim() || t('supportBanner.supportTeam')}</bdi>,
          })}
        </span>
        <Button
          label={t('supportBanner.revoke')}
          size="sm"
          disabled={revoke.isPending}
          onClick={() => revoke.mutate(tenantId)}
        />
      </div>
    );
  }

  const leave = async () => {
    try {
      await end.mutateAsync(supportSession.id);
    } catch {
      pushToast(t('platformTenants.endFailed'), 'danger');
      return;
    }
    await refreshScope();
  };

  return (
    <div
      className="support-banner"
      role="region"
      aria-label={t('supportBanner.label')}
      data-testid="support-banner"
    >
      <span className="support-banner__text">
        {fillNodes(t('supportBanner.text'), {
          name: <bdi key="name">{supportSession.organization_name}</bdi>,
          time: <bdi key="time">{fmtTime(supportSession.expires_at, HOUR_MINUTE)}</bdi>,
        })}
        {' · '}
        {t(`platformTenants.access.${supportSession.allow_changes ? 'changes' : 'view'}`)}
      </span>
      <Button
        label={t('supportBanner.end')}
        size="sm"
        disabled={end.isPending}
        onClick={() => void leave()}
      />
    </div>
  );
}
