import { createUiServerClient } from "@masarx/api/server";
import type { UiMe, UiOnboardingReadiness } from "@masarx/api";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import {
  formatUiError,
  getCapabilityDenial,
} from "../../../../../packages/ui/src/utils";
import { SetupChecklist, SetupUnavailable } from "./setup-checklist";
import { readSetup } from "./setup-model";

const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim() || null;

/** Setup, at /settings/readiness and /onboarding/readiness. */
export async function SetupPage({
  me,
  searchParams,
}: {
  me: UiMe | null;
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  if (!me) return <SetupUnavailable reason="failed" />;
  const capabilities = resolveCapabilitySet(me.capabilities ?? []);
  if (
    !["settings.read", "workflow_runs.read", "integration_plugins.read"].some(
      (need) => hasCapability(capabilities, need),
    )
  ) {
    return <SetupUnavailable reason="denied" />;
  }
  const scopeType =
    first(searchParams?.scope_type) ?? me.access_scope?.scope_type ?? null;
  const scopeId =
    first(searchParams?.scope_id) ?? me.access_scope?.scope_id ?? null;
  // Setup belongs to one organization; an account for the whole platform has none to check.
  if (!scopeType || scopeType === "platform" || scopeType === "global")
    return <SetupUnavailable reason="platform" />;
  let readiness: UiOnboardingReadiness | null;
  try {
    readiness = await createUiServerClient().onboardingReadiness(
      scopeType,
      scopeId,
    );
  } catch (error) {
    return (
      <SetupUnavailable
        reason={getCapabilityDenial(error) ? "denied" : "failed"}
        detail={formatUiError(error, "").trim() || null}
      />
    );
  }
  if (!readiness) return <SetupUnavailable reason="empty" />;
  return (
    <SetupChecklist
      setup={readSetup(readiness)}
      scopeType={scopeType}
      scopeId={scopeId}
      scopeLabel={
        me.access_scope?.scope_id === scopeId
          ? (me.access_scope?.scope_label ?? null)
          : null
      }
    />
  );
}
