import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { portalPage } from "../_kit/portal-page";
import { DeveloperHub, DeveloperDenied } from "./_parts/developer-hub";
import { hubCapabilities } from "./access";

export default portalPage(({ me }) => {
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  return hubCapabilities.some((key) => hasCapability(capabilities, key)) ? (
    <DeveloperHub />
  ) : (
    <DeveloperDenied />
  );
});
