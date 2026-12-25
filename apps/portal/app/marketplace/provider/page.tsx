import { portalPage } from "../../_kit/portal-page";
import { menuLabel } from "../../resources/_parts/resource-screen";
import { ProviderWork } from "./_parts/provider-work";

export default portalPage((context) => <ProviderWork title={menuLabel(context, "/marketplace/provider") ?? context.t("portal.provider.title")} />);
