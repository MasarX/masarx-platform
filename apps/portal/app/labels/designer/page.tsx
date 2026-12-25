import { portalPage } from "../../_kit/portal-page";
import { LabelDesignerPage } from "./_parts/label-designer-page";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>((_context, { searchParams }) => (
  <LabelDesignerPage
    searchParams={searchParams}
    testIdPrefix="portal-label-designer"
  />
));
