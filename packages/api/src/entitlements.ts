const states = [
  "healthy",
  "trial",
  "soft_limit",
  "hard_limit",
  "past_due",
  "suspended",
  "unknown",
] as const;

export type EntitlementState = (typeof states)[number];
export type EntitlementSummary = {
  organization_id: string;
  state: EntitlementState;
};

export function canWriteOperations(state: EntitlementState | null | undefined) {
  return state === "healthy" || state === "trial" || state === "soft_limit";
}

const organizationPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const unavailable = () => new Error("tenant_entitlement_unavailable");

/** Only the server resolves plan state. Never pass billing fields or URLs to operational views. */
export function parseEntitlementSummary(
  value: unknown,
  organizationId: string,
): EntitlementSummary {
  if (
    typeof organizationId !== "string" ||
    !organizationPattern.test(organizationId) ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("organization_id" in value) ||
    value.organization_id !== organizationId ||
    !("state" in value)
  )
    throw unavailable();
  const state = states.find((candidate) => candidate === value.state);
  if (!state) throw unavailable();
  return { organization_id: organizationId, state };
}

export const ENTITLEMENT_SUMMARY_RPC = "ui_entitlement_summary_v1";

export function entitlementSummaryReader(
  rpc: (
    fn: string,
    args: Record<string, unknown>,
    options: { timeoutMs: number },
  ) => Promise<unknown>,
) {
  return async (organizationId: string): Promise<EntitlementSummary> => {
    if (
      typeof organizationId !== "string" ||
      !organizationPattern.test(organizationId)
    ) {
      throw unavailable();
    }
    try {
      const data = await rpc(
        ENTITLEMENT_SUMMARY_RPC,
        { p_organization_id: organizationId },
        { timeoutMs: 15_000 },
      );
      return parseEntitlementSummary(data, organizationId);
    } catch {
      // PostgREST errors can include arguments, tenant details and database diagnostics.
      throw unavailable();
    }
  };
}
