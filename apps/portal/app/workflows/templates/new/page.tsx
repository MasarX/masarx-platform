import { portalPage } from "../../../_kit/portal-page";
import { TemplateCreate } from "../../_parts/template-create";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

export default portalPage<PageProps>((_context, { searchParams }) => (
  <TemplateCreate cloneId={typeof searchParams.clone === "string" ? searchParams.clone : ""} />
));
