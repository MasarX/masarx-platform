import { CAP } from './capabilities';
import type { ComponentHealthRegistryList, ComponentHealthRow } from './data-source';
import { useIdentity } from './identity';

export function useHealthAccess() {
  const identity = useIdentity();
  const { user, supportSession: visit, hasCapability } = identity;
  const tenant = identity.currentTenantId();
  const platform = identity.isPlatformUser() && !visit;
  // The RPC requires either platform staff or the tenant's own user, never a support visit.
  const read = Boolean(
    identity.isAuthenticated &&
    user.id &&
    tenant &&
    !visit &&
    hasCapability(CAP.OBSERVABILITY_READ) &&
    (platform || (identity.isTenantUser() && tenant === user.organization_id)),
  );
  const write = read && hasCapability(CAP.SYSTEM_WRITE);
  const key = JSON.stringify([
    user.id,
    user.access_scope_type,
    user.access_scope_id,
    user.organization_id,
    tenant,
    visit?.id,
    visit?.expires_at,
    read,
    write,
  ]);
  return { read, write, key, tenant, platform };
}

export function isPublicComponent(row: ComponentHealthRow) {
  return row.organization_id === null && row.is_public === true;
}

// Keep other tenants and their events out of this cache entry even for platform staff.
export function scopedHealth(data: ComponentHealthRegistryList, access: ReturnType<typeof useHealthAccess>) {
  const components = data.components.filter(
    (row) =>
      row.organization_id === access.tenant ||
      (row.organization_id === null && (access.platform || isPublicComponent(row))),
  );
  const ids = new Set(components.map((row) => row.id));
  return {
    components,
    incidents: data.incidents?.filter((row) => ids.has(row.component_id)) ?? [],
    maintenance: data.maintenance?.filter((row) => ids.has(row.component_id)) ?? [],
  };
}
