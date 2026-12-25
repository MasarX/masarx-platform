import { portalPage } from "../../../_kit/portal-page";
import { ReviewView } from "../../_parts/review-view";

type PageProps = { params: { task_id: string } };

export default portalPage<PageProps>(({ me }, { params }) => <ReviewView taskId={params.task_id} userId={me?.user?.id ?? null} />);
