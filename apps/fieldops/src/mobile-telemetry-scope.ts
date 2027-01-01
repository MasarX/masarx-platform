const prefix = "fieldops_telemetry_events_v1";
type Owner = { userId: string; organizationId: string; device_cohort: string; app_version?: string };

// A fresh snapshot invalidates outstanding callbacks even after logout and return to the same account.
function snapshot(owner: Owner | null) {
  return {
    key: owner ? `${prefix}.${owner.organizationId}.${owner.userId}` : prefix,
    identity: owner && { organization_id: owner.organizationId, user_id: owner.userId },
    dimensions: owner ? { device_cohort: owner.device_cohort, app_version: owner.app_version } : {},
  };
}
let current = snapshot(null);
export function bindMobileTelemetryScope(owner: Owner | null) { current = snapshot(owner); }
export function mobileTelemetryScope() { return current; }
