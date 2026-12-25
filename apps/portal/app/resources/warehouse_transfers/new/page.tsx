import { resolveUiTimeZone } from "../../../../../../packages/ui/src/i18n";
import { portalPage } from "../../../_kit/portal-page";
import type { SearchParams } from "../../_parts/resource-spec";
import { NewTransfer } from "./_parts/new-transfer";
import { suggestCode } from "./_parts/suggest-code";

export default portalPage<{ searchParams: SearchParams }>(({ me }, { searchParams }) => (
  <NewTransfer returnTo={[searchParams.return_to].flat()[0]?.trim() || null} code={suggestCode(new Date(), resolveUiTimeZone(me))} />
));
