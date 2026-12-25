import { portalPage } from "../../_kit/portal-page";
import { SetupPage } from "../../settings/_parts/setup-page";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>(({ me }, { searchParams }) => (
  <SetupPage me={me} searchParams={searchParams} />
));
