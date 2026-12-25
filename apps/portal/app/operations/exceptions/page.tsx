import { portalPage } from "../../_kit/portal-page";
import { exceptionOptions, firstExceptionList } from "../../resources/_parts/areas";
import { ResourceScreen } from "../../resources/_parts/resource-screen";
import type { SearchParams } from "../../resources/_parts/resource-spec";

export default portalPage<{ searchParams: SearchParams }>((context, { searchParams }) => {
  const key = firstExceptionList(context, searchParams.lane);
  return <ResourceScreen context={context} resourceKey={key} searchParams={searchParams} options={exceptionOptions(context, key, "/operations/exceptions")} />;
});
