import { redirect } from "next/navigation";
import { portalPage } from "../../_kit/portal-page";
import { RequestList } from "../_parts/request-list";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>(({ appBasePath }, { searchParams }) => {
  // Older links open a request with ?id=.
  if (typeof searchParams.id === "string")
    redirect(
      `${appBasePath}/marketplace/requests/${encodeURIComponent(searchParams.id)}`,
    );
  return <RequestList />;
});
