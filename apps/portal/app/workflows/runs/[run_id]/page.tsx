import { portalPage } from "../../../_kit/portal-page";
import { RunView } from "../../_parts/run-view";

type PageProps = { params: { run_id: string } };

export default portalPage<PageProps>((_context, { params }) => <RunView runId={params.run_id} />);
