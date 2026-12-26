import { portalPage } from "../../_kit/portal-page";
import { RequestList } from "./_parts/request-list";
import { RequestPage } from "./_parts/request-view";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>((_context, { searchParams }) => {
  const id = [searchParams.id].flat()[0]?.trim();
  return id ? <RequestPage key={id} id={id} /> : <RequestList />;
});
