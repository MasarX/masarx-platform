import { cache } from "react";
import { decideBilling, unavailable, type BillingAccess } from "./decision";
import { createUiServerClient } from "@masarx/api/server";
import type { AppViewContextWithConfig } from "../../../shared/app-layout";

// Deduplicate layout and page reads only within this authenticated server request.
const readSummary = cache((organization: string) => createUiServerClient().entitlementSummary(organization));

export async function billingAccess({ me, hasSession, sessionUserId, contextError }: AppViewContextWithConfig): Promise<BillingAccess> {
  const organization = me?.org?.id;
  if (!hasSession || contextError || !organization || !sessionUserId || me.user?.id !== sessionUserId) return unavailable;
  try {
    return decideBilling(me, await readSummary(organization));
  } catch {
    return unavailable;
  }
}
