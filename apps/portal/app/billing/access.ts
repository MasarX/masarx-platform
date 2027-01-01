import { cache } from "react";
import { hasCapability, resolveCapabilitySet, type EntitlementState } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import type { AppViewContextWithConfig } from "../../../shared/app-layout";

export type BillingAccess = {
  state: EntitlementState | null;
  canRead: boolean;
  canManage: boolean;
};

const unavailable: BillingAccess = { state: null, canRead: false, canManage: false };

// Deduplicate layout and page reads only within this authenticated server request.
const readSummary = cache((organization: string) => createUiServerClient().entitlementSummary(organization));

export async function billingAccess({ me, hasSession, sessionUserId, contextError }: AppViewContextWithConfig): Promise<BillingAccess> {
  const organization = me?.org?.id;
  if (!hasSession || contextError || !organization || !sessionUserId || me.user?.id !== sessionUserId) return unavailable;
  try {
    const summary = await readSummary(organization);
    if (summary.organization_id !== organization) return unavailable;
    const scope = me.access_scope?.scope_type;
    const allowed = resolveCapabilitySet(me.capabilities);
    const canRead = (scope === "tenant" || scope === "platform") && hasCapability(allowed, "saas_billing.read");
    return { state: summary.state, canRead, canManage: canRead && hasCapability(allowed, "saas_billing.write") };
  } catch {
    return unavailable;
  }
}
