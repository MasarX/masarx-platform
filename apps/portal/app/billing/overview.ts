import { z } from "zod";
import { createUiServerClient } from "@masarx/api/server";
import { isAccessRefusalUiError } from "../../../../packages/ui/src/utils";
import { billingAccess } from "./access";
import type { BillingAccess } from "./decision";

const label = z.object({ name_en: z.string().trim().min(1), name_ar: z.string().trim().nullish() });
const count = z.number().nonnegative().nullable();
const overview = z.object({
  organization_id: z.string(),
  subscription: z.object({ plan: label }).nullable(),
  usage: z.array(label.extend({
    key: z.string().min(1),
    kind: z.enum(["gauge", "meter", "feature"]),
    used: count,
    limit: count,
  })),
});

export type BillingView = {
  state: BillingAccess["state"];
  outcome: "denied" | "failed" | "ready";
  scope?: string | null;
  plan?: string;
  usage?: { key: string; name: string; used: number | null; limit: number | null }[];
  manageUrl?: string | null;
};

function subscriptionUrl() {
  const origin = process.env.CONSOLE_V2_ORIGIN?.trim() || process.env.CONSOLE_BASE_URL?.trim();
  if (!origin || !/^https:\/\/[^\s/?#@\\]+\/?$/i.test(origin)) return null;
  try {
    return new URL("/platform/subscription", origin).href;
  } catch {
    return null;
  }
}

export async function loadBilling(context: Parameters<typeof billingAccess>[0]): Promise<BillingView> {
  const { state, canRead, canManage, scope } = await billingAccess(context);
  if (!state) return { state, outcome: "failed" };
  if (!canRead) return { state, outcome: "denied" };

  // Only the projection below crosses the server boundary. Never forward invoices,
  // contacts, payment methods, profile or events from the billing RPC.
  try {
    const result = overview.parse(await createUiServerClient().rpc("saas_billing_overview_v1"));
    if (result.organization_id !== context.me?.org?.id) return { state, outcome: "failed" };
    const name = (item: z.infer<typeof label>) => (context.isRtl && item.name_ar) || item.name_en;
    return {
      state, scope,
      outcome: "ready",
      plan: result.subscription ? name(result.subscription.plan) : undefined,
      usage: result.usage.filter(item => item.kind !== "feature").map(item => ({
        key: item.key, name: name(item), used: item.used, limit: item.limit,
      })),
      manageUrl: canManage ? subscriptionUrl() : undefined,
    };
  } catch (error) {
    return { state, outcome: isAccessRefusalUiError(error) ? "denied" : "failed" };
  }
}
