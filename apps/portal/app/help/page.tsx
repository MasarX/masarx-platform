import { portalPage } from "../_kit/portal-page";
import { Support } from "./_parts/support";

export default portalPage(({ me }) => <Support signedIn={Boolean(me?.user?.id)} />, { authMode: "optional" });
