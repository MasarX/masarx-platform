import { portalPage } from "../../../_kit/portal-page";
import { TemplateView } from "../../_parts/template-view";

type PageProps = { params: { template_id: string } };

export default portalPage<PageProps>((_context, { params }) => <TemplateView templateId={params.template_id} />);
