import { PortalShipmentListPage } from "@masarx/ui";
import { withPortalConfig } from "../../app-context";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default withPortalConfig<PageProps>(({ appBasePath, appKey }, { searchParams }) => (
  <PortalShipmentListPage
    appBasePath={appBasePath}
    appKey={appKey}
    searchParams={searchParams}
    testIdPrefix="portal-resource"
  />
));
