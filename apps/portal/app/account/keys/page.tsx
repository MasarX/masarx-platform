import { portalPage } from "../../_kit/portal-page";
import { keySessionId } from "../_parts/api-key-session";
import { ApiKeys } from "../_parts/api-keys";

export default portalPage(({ accessToken, sessionUserId }) => (
  <ApiKeys sessionId={keySessionId(accessToken, sessionUserId)} />
));
