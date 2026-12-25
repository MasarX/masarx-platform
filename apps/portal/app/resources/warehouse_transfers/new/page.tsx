import { portalPage } from "../../../_kit/portal-page";
import type { SearchParams } from "../../_parts/spec";
import { NewTransfer } from "./_parts/new-transfer";

export default portalPage<{ searchParams: SearchParams }>((_context, { searchParams }) => (
  <NewTransfer returnTo={[searchParams.return_to].flat()[0]?.trim() || null} />
));
