import { redirect } from "next/navigation";
import { portalPage } from "../../_kit/portal-page";
import { TemplateList } from "../_parts/template-list";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

export default portalPage<PageProps>(({ appBasePath }, { searchParams }) => {
  if (typeof searchParams.id === "string") redirect(`${appBasePath}/workflows/templates/${encodeURIComponent(searchParams.id)}`);
  return <TemplateList />;
});
