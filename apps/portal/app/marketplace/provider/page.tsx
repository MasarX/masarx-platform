import { portalPage } from "../../_kit/portal-page";
import { ProviderWork } from "./_parts/provider-work";

export default portalPage((context) => (
  <ProviderWork title={context.t("portal.frame.titles.providerWork")} />
));
