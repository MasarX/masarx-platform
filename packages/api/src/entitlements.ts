export type EntitlementState =
  "healthy" | "soft_limit" | "hard_limit" | "trial" | "past_due" | "suspended";

export type EntitlementUsage = {
  key: string;
  kind: "meter" | "gauge" | "feature";
  name_en?: string;
  name_ar?: string;
  used: number | null;
  limit: number | null;
  within_plan: boolean;
  enforced: boolean;
  reason: string;
};

export type EntitlementSummary = {
  organization_id: string;
  state: EntitlementState;
  recovery_href: string;
  subscription_status: string | null;
  plan_key: string | null;
  plan_name_en?: string | null;
  plan_name_ar?: string | null;
  current_period_end?: string | null;
  usage: EntitlementUsage[];
};

export function resolveEntitlementState(input: {
  subscription_status?: string | null;
  billing_status?: string | null;
  usage?: Array<Pick<EntitlementUsage, "within_plan" | "enforced">> | null;
}): EntitlementState {
  const subscription = String(input.subscription_status ?? "").toLowerCase();
  const billing = String(input.billing_status ?? "").toLowerCase();
  if (subscription === "suspended" || billing === "suspended")
    return "suspended";
  if (subscription === "past_due") return "past_due";
  if (subscription === "trialing" || billing === "trial") return "trial";
  const usage = input.usage ?? [];
  if (usage.some((item) => !item.within_plan && item.enforced))
    return "hard_limit";
  if (usage.some((item) => !item.within_plan)) return "soft_limit";
  return "healthy";
}
