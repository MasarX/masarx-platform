import { portalPage } from "../../_kit/portal-page";
import { AccessUnavailable } from "../../access/_parts/access-unavailable";
import { loadPolicy } from "../../access/_parts/load-policy";
import { PolicyRequest } from "../../access/_parts/policy-request";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";

export default portalPage(async ({ me }) => {
  const loaded = await loadPolicy(me);
  const mayRequest = hasCapability(
    resolveCapabilitySet(me?.capabilities ?? []),
    "access_policy.request",
  );
  if (loaded.state !== "ready" || !mayRequest) {
    const denied = loaded.state !== "failed";
    return (
      <AccessUnavailable
        current="request"
        denied={denied}
        detail={loaded.state === "ready" ? null : loaded.detail}
        testId={
          denied
            ? "portal-access-policy-request-blocked"
            : "portal-access-policy-request-error"
        }
      />
    );
  }
  const { scopeType = null, scopeId = null } = loaded.scope;
  const lockScope = Boolean(scopeType && scopeType !== "global");
  return (
    <PolicyRequest
      policy={loaded.result.policy}
      info={loaded.info}
      scopeType={lockScope ? scopeType : (loaded.result.scope_type ?? null)}
      scopeId={lockScope ? scopeId : (loaded.result.scope_id ?? null)}
      lockScope={lockScope}
    />
  );
});
