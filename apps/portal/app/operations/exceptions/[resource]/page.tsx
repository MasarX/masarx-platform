import { portalPage } from "../../../_kit/portal-page";
import { exceptionOptions } from "../../../resources/_parts/areas";
import { ResourceScreen } from "../../../resources/_parts/resource-screen";
import type { SearchParams } from "../../../resources/_parts/resource-spec";

type PageProps = { searchParams: SearchParams; params: { resource: string } };

export default portalPage<PageProps>((context, { searchParams, params }) => (
  <ResourceScreen
    context={context}
    resourceKey={params.resource}
    searchParams={searchParams}
    options={exceptionOptions(context, params.resource, `/operations/exceptions/${encodeURIComponent(params.resource)}`)}
  />
));
