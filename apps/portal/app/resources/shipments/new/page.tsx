import { resolveSafeHref } from "@masarx/ui";
import { portalPage } from "../../../_kit/portal-page";
import { ShipmentCreate } from "./_parts/shipment-create";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>(({ appBasePath }, { searchParams }) => {
  const list = `${appBasePath}/resources/shipments`;
  const asked = [searchParams.return_to].flat()[0] ?? "";
  // Only back to the shipment list, with its search and filters.
  const back =
    asked.split(/[?#]/, 1)[0] === list ? resolveSafeHref("", asked) : null;
  return <ShipmentCreate back={back ?? list} />;
});
