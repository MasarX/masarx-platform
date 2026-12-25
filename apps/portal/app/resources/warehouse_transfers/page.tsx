import { portalPage } from "../../_kit/portal-page";
import { listOptions } from "../_parts/areas";
import { ResourceScreen } from "../_parts/resource-screen";
import type { SearchParams } from "../_parts/resource-spec";

export default portalPage<{ searchParams: SearchParams }>((context, { searchParams }) => (
  <ResourceScreen context={context} resourceKey="warehouse_transfers" searchParams={searchParams} options={listOptions(context, "warehouse_transfers")} />
));
