import { portalPage } from "../../_kit/portal-page";
import { listOptions } from "../_parts/areas";
import { ResourceScreen } from "../_parts/resource-screen";
import type { SearchParams } from "../_parts/resource-spec";

type PageProps = { params: { resource: string }; searchParams: SearchParams };

export default portalPage<PageProps>((context, { params, searchParams }) => (
  <ResourceScreen context={context} resourceKey={params.resource} searchParams={searchParams} options={listOptions(context, params.resource)} />
));
