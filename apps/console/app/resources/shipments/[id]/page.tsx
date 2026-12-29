import { ShipmentResourcePage } from "@masarx/ui";
import { withConsoleConfig } from "../../../app-context";

type PageProps = { params: { id: string } };

export default withConsoleConfig<PageProps>(({ appKey, appBasePath }, { params }) => (
  <ShipmentResourcePage
    appKey={appKey}
    appBasePath={appBasePath}
    searchParams={{ id: params.id, detail_open: "1" }}
    testIdPrefix="console-shipment-detail"
  />
));
