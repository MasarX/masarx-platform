import { portalPage } from "../../../_kit/portal-page";
import { RequestScreen } from "../../_parts/request-screen";

type PageProps = {
  params: { id: string };
};

export default portalPage<PageProps>((_context, { params }) => (
  <RequestScreen key={params.id} id={params.id} />
));
