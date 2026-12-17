import { PortalShipmentListPage } from "@masarx/ui";
import { ResourcePage } from "../../_components/resource-page";
import { withPortalConfig } from "../../app-context";

type PageProps = {
  params: { resource: string };
  searchParams: Record<string, string | string[] | undefined>;
};

export default withPortalConfig<PageProps>(({ appKey, appBasePath }, { params, searchParams }) =>
  params.resource === "shipments" ? (
    <PortalShipmentListPage
      appBasePath={appBasePath}
      appKey={appKey}
      searchParams={searchParams}
      testIdPrefix="portal-resource"
    />
  ) : (
    <ResourcePage
      appKey={appKey}
      resourceKey={params.resource}
      searchParams={searchParams}
      appBasePath={appBasePath}
      testIdPrefix="portal-resource"
    />
  )
);
