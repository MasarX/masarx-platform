import { portalPage } from "../_kit/portal-page";
import { AccessUnavailable } from "../access/_parts/access-unavailable";
import { loadPolicy } from "../access/_parts/load-policy";
import { PolicyView, RequestChange } from "../access/_parts/policy-view";

export default portalPage(async ({ me }) => {
  const loaded = await loadPolicy(me);
  return loaded.state === "ready" ? (
    <PolicyView policy={loaded.result.policy} info={loaded.info} />
  ) : (
    <AccessUnavailable
      current="roles"
      denied={loaded.state === "denied"}
      detail={loaded.detail}
      actions={<RequestChange />}
      testId={
        loaded.state === "denied"
          ? "portal-access-policy-blocked"
          : "portal-access-policy-error"
      }
    />
  );
});
