import { portalPage } from "../../_kit/portal-page";
import { listOptions } from "../../resources/_parts/areas";
import { ResourceScreen } from "../../resources/_parts/resource-screen";
import type { SearchParams } from "../../resources/_parts/resource-spec";

export default portalPage<{ searchParams: SearchParams }>((context, { searchParams }) => (
  <ResourceScreen context={context} resourceKey="routes" searchParams={searchParams} options={listOptions(context, "routes", "/operations/routes")} />
));
