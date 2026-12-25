import { portalPage } from "../_kit/portal-page";
import { LabelList, type LabelShow } from "./_parts/label-list";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export default portalPage<PageProps>((_context, { searchParams }) => {
  const show: LabelShow = searchParams.show === "making" || searchParams.show === "failed" ? searchParams.show : "ready";
  return <LabelList key={show} show={show} />;
});
