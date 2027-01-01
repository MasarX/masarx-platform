import { hasConsoleLiveBackend, isScreenHidden } from './api';
import { CAP } from './capabilities';
import { useIdentity } from './identity';

export const billingPath = '/platform/subscription';

// Billing RPCs act on current_user_org_id(). A picker selection never changes it.
export function useBillingAccess() {
  const { user, supportSession, currentTenantId, hasCapability } = useIdentity();
  const organizationId = currentTenantId();
  const live = hasConsoleLiveBackend();
  const own =
    organizationId === user.organization_id &&
    (!supportSession || supportSession.organization_id === organizationId);
  const canRead = hasCapability(CAP.SAAS_BILLING_READ) && (!live || (own && !isScreenHidden(billingPath)));
  return {
    canRead,
    canWrite:
      canRead && hasCapability(CAP.SAAS_BILLING_WRITE) && (!supportSession || supportSession.allow_changes),
    scope: [user.id, supportSession?.id, organizationId],
    expectedOrg: live ? organizationId : null,
  };
}
