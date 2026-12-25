import { portalPage } from "../../../_kit/portal-page";
import { TraceView } from "../../../workflows/_parts/trace-view";

type PageProps = { params: { correlation_id: string } };

export default portalPage<PageProps>((_context, { params }) => <TraceView correlationId={params.correlation_id} />);
