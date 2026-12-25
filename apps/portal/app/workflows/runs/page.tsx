import { redirect } from "next/navigation";
import { portalPage } from "../../_kit/portal-page";
import { RunList } from "../_parts/run-list";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

export default portalPage<PageProps>(({ appBasePath }, { searchParams }) => {
  if (typeof searchParams.id === "string") redirect(`${appBasePath}/workflows/runs/${encodeURIComponent(searchParams.id)}`);
  return <RunList />;
});
