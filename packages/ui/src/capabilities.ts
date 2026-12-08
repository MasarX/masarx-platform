import { WILDCARD_CAPABILITY, hasCapability, resolveCapabilitySet, type UiMe, type UiReadResource } from "@masarx/api";
import { isAccessRefusalUiError } from "./utils";

export { WILDCARD_CAPABILITY, hasCapability, resolveCapabilitySet };

/**
 * A ui_me read (#2158). "loaded" is the only state that may deny: its capability set is
 * authoritative, and a server refusal loads as no identity. "failed" is a load failure
 * (network, timeout, server error): never treat it as "no capabilities".
 */
export type LoadedCapabilityRead = { status: "loaded"; me: UiMe | null; capabilities: Set<string> };
export type CapabilityRead = LoadedCapabilityRead | { status: "failed"; error: unknown };

export function settleCapabilityRead(result: PromiseSettledResult<UiMe | null | undefined>): CapabilityRead {
  if (result.status === "rejected") {
    return isAccessRefusalUiError(result.reason)
      ? { status: "loaded", me: null, capabilities: resolveCapabilitySet(null) }
      : { status: "failed", error: result.reason };
  }
  const me = result.value ?? null;
  return { status: "loaded", me, capabilities: resolveCapabilitySet(me?.capabilities) };
}

export async function readCapabilities(ui: { me: () => Promise<UiMe> }): Promise<CapabilityRead> {
  const [result] = await Promise.allSettled([Promise.resolve().then(() => ui.me())]);
  return settleCapabilityRead(result);
}

/**
 * For pages without their own retry state: a failed read throws to the route error boundary,
 * whose shared ErrorState "Try again" re-reads ui_me (a refresh, never a resubmit).
 */
export function requireCapabilityRead(read: CapabilityRead): LoadedCapabilityRead {
  if (read.status === "failed") throw read.error;
  return read;
}

export function canCreateResource(
  capabilities: Set<string>,
  organizationId?: string | null,
  writeCapability?: string | null,
): boolean {
  return Boolean(organizationId && writeCapability) && hasCapability(capabilities, writeCapability);
}

/** ui_me identity uses null for tenant; policy reads bind to authenticated org. */
export function resolveResourceReadScopeId(scopeType?: string | null, scopeId?: string | null, organizationId?: string | null) {
  if (scopeType === "tenant") return organizationId?.trim() || null;
  return scopeId?.trim() || null;
}

/** Mirrors ui_assert_resource_read_scope_v1; capabilities never override scope. */
export function isResourceReadScopeAllowed(
  resource: UiReadResource | null | undefined,
  scopeType?: string | null,
  scopeId?: string | null,
  organizationId?: string | null,
): boolean {
  if (!resource) return false;
  if (!Object.prototype.hasOwnProperty.call(resource, "read_scope_types")) return true;
  const scopes = resource.read_scope_types;
  if (!Array.isArray(scopes) || scopes.length === 0 ||
      new Set(scopes).size !== scopes.length ||
      scopes.some((scope) => !["tenant", "client", "sender", "platform", "global"].includes(scope))) return false;
  if (!scopeType || !scopes.includes(scopeType)) return false;
  if (["tenant", "client", "sender"].includes(scopeType)) {
    const column = resource.scope_columns?.[scopeType];
    return Boolean(resolveResourceReadScopeId(scopeType, scopeId, organizationId)) && typeof column === "string" && Boolean(column.trim());
  }
  return true;
}
