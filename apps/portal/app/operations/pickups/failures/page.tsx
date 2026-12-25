import { portalPage } from "../../../_kit/portal-page";
import type { SearchParams } from "../../../resources/_parts/resource-spec";
import { PickupsScreen } from "../_parts/pickups-screen";

export default portalPage<{ searchParams: SearchParams }>((_context, { searchParams }) => (
  <PickupsScreen kind="failures" status={[searchParams.status].flat()[0]?.trim() || null} />
));
