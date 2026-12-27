import { portalPage } from "../../../_kit/portal-page";
import { NewRequest } from "../_parts/request-new";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>((_context, { searchParams }) => (
  <NewRequest shipmentId={[searchParams.shipment].flat()[0]?.trim() || null} />
));
