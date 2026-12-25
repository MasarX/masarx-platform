import { portalPage } from "../../_kit/portal-page";
import { PortalMappingsPage } from "./mappings-page";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>((_context, { searchParams }) => (
  <PortalMappingsPage searchParams={searchParams} />
));
