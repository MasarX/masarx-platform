export type EntitlementState =
  | "healthy"
  | "soft_limit"
  | "hard_limit"
  | "trial"
  | "past_due"
  | "suspended"
  | "unknown";

export type EntitlementOperation = "read" | "write" | "billing" | "recovery";

const KNOWN_SUBSCRIPTION_STATUSES = new Set([
  "active",
  "trialing",
  "past_due",
  "suspended",
]);
const KNOWN_BILLING_STATUSES = new Set(["active", "trial", "suspended"]);

/**
 * Operational writes remain available while a tenant is healthy, in a trial,
 * or approaching a limit. Hard limits, delinquent billing, suspension, and
 * unresolved states are fail-closed until the tenant recovers. Billing and
 * recovery are always available so an operator can restore access.
 */
export function isEntitlementOperationAllowed(
  state: EntitlementState | string | null | undefined,
  operation: EntitlementOperation,
): boolean {
  if (
    operation === "read" ||
    operation === "billing" ||
    operation === "recovery"
  ) {
    return true;
  }
  return state === "healthy" || state === "soft_limit" || state === "trial";
}

export function assertEntitlementOperationAllowed(
  state: EntitlementState | string | null | undefined,
  operation: EntitlementOperation,
): void {
  if (isEntitlementOperationAllowed(state, operation)) return;
  const error = new Error(
    "Tenant operations are read-only until billing is restored.",
  );
  Object.assign(error, { code: "tenant_entitlement_read_only" });
  throw error;
}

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

export function resolveEntitlementState(
  input:
    | {
        subscription_status?: string | null;
        billing_status?: string | null;
        usage?: ReadonlyArray<
          Pick<EntitlementUsage, "within_plan" | "enforced">
        > | null;
      }
    | null
    | undefined,
): EntitlementState {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return "unknown";
  }
  const subscription = normalizeEntitlementStatus(input.subscription_status);
  const billing = normalizeEntitlementStatus(input.billing_status);
  if (
    input.subscription_status !== undefined &&
    input.subscription_status !== null &&
    subscription === null
  ) {
    return "unknown";
  }
  if (
    input.billing_status !== undefined &&
    input.billing_status !== null &&
    billing === null
  ) {
    return "unknown";
  }
  if (input.subscription_status === null || input.billing_status === null) {
    return "unknown";
  }

  if (
    (subscription !== null && !KNOWN_SUBSCRIPTION_STATUSES.has(subscription)) ||
    (billing !== null && !KNOWN_BILLING_STATUSES.has(billing))
  ) {
    return "unknown";
  }
  if (subscription === "suspended" || billing === "suspended")
    return "suspended";
  if (subscription === "past_due") return "past_due";
  if (subscription === "trialing" || billing === "trial") return "trial";
  if (
    input.usage !== undefined &&
    input.usage !== null &&
    !Array.isArray(input.usage)
  ) {
    return "unknown";
  }
  const usage = input.usage ?? [];
  if (
    usage.some(
      (item) =>
        typeof item !== "object" ||
        item === null ||
        typeof item.within_plan !== "boolean" ||
        typeof item.enforced !== "boolean",
    )
  ) {
    return "unknown";
  }
  if (usage.some((item) => !item.within_plan && item.enforced))
    return "hard_limit";
  if (usage.some((item) => !item.within_plan)) return "soft_limit";
  if (subscription === null) return "unknown";
  return "healthy";
}

function normalizeEntitlementStatus(
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}
