import "server-only";
import { createUiServerClient } from "@masarx/api/server";
import { normalizeUiScope, type UiAccessPolicy, type UiMe } from "@masarx/api";
import {
  formatUiError,
  getCapabilityDenial,
} from "../../../../../packages/ui/src/utils";
import { formatReferenceValue } from "../../../../../packages/ui/src/resource-utils";
import type { PolicyInfo } from "./policy-view";

type Loaded =
  | {
      state: "ready";
      result: UiAccessPolicy;
      scope: { scopeType?: string | null; scopeId?: string | null };
      info: PolicyInfo;
    }
  | { state: "denied" | "failed"; detail: string | null };

/** The policy that decides access where this person works. A refusal and a failed read stay apart. */
export async function loadPolicy(me: UiMe | null): Promise<Loaded> {
  if (!me) return { state: "denied", detail: null };
  const scope = normalizeUiScope({
    scopeType: me.access_scope?.scope_type ?? null,
    scopeId: me.access_scope?.scope_id ?? null,
  });
  try {
    const result = await createUiServerClient().accessPolicy(
      scope.scopeType,
      scope.scopeId,
    );
    if (
      !result?.policy ||
      typeof result.policy !== "object" ||
      Array.isArray(result.policy)
    )
      return { state: "failed", detail: null };
    const labelled = (result as { scope_label?: unknown }).scope_label;
    const label =
      (typeof labelled === "string" && labelled.trim()) ||
      (result.scope_type === "tenant" ? me.org?.name?.trim() : "") ||
      (result.scope_type === me.access_scope?.scope_type &&
      result.scope_id === me.access_scope?.scope_id
        ? me.access_scope?.scope_label?.trim()
        : "") ||
      null;
    return {
      state: "ready",
      result,
      scope,
      info: {
        scopeType: result.scope_type ?? null,
        scopeLabel: label,
        scopeReference: result.scope_id
          ? formatReferenceValue(result.scope_id)
          : null,
        settingsReference: result.settings_resolution_id
          ? formatReferenceValue(result.settings_resolution_id)
          : null,
      },
    };
  } catch (error) {
    return {
      state: getCapabilityDenial(error) ? "denied" : "failed",
      detail: formatUiError(error, "").trim() || null,
    };
  }
}
