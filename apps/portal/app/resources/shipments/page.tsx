import { PortalShipmentListPage } from "@masarx/ui";
import { portalPage } from "../../_kit/portal-page";
import { ShipmentList } from "./_parts/shipment-list";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>(({ appBasePath }, { searchParams }) =>
  searchParams.id ? (
    <PortalShipmentListPage
      appBasePath={appBasePath}
      searchParams={searchParams}
      testIdPrefix="portal-resource"
    />
  ) : (
    <ShipmentList />
  )
);
