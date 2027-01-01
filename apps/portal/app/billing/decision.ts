import { hasCapability, resolveCapabilitySet, type EntitlementSummary, type UiMe } from "@masarx/api";

export type BillingAccess = {
  state: EntitlementSummary["state"] | null;
  scope: string | null;
  canRead: boolean;
  canManage: boolean;
};

export const unavailable: BillingAccess = { state: null, scope: null, canRead: false, canManage: false };
export const billingScope = (user: string | null, org: string | null, type?: string | null, id?: string | null) =>
  JSON.stringify([user, org, type, id]);

export function decideBilling(me: UiMe, summary: EntitlementSummary): BillingAccess {
  if (!me.user?.id || !me.org?.id || summary.organization_id !== me.org.id) return unavailable;
  const type = me.access_scope?.scope_type;
  const scope = billingScope(me.user.id, me.org.id, type, me.access_scope?.scope_id);
  const allowed = resolveCapabilitySet(me.capabilities);
  const canRead = (type === "tenant" || type === "platform") && hasCapability(allowed, "saas_billing.read");
  return { state: summary.state, scope, canRead, canManage: canRead && hasCapability(allowed, "saas_billing.write") };
}
