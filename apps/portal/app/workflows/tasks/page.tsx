import { redirect } from "next/navigation";
import { portalPage } from "../../_kit/portal-page";
import { ReviewList } from "../_parts/review-list";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

export default portalPage<PageProps>(({ appBasePath, me }, { searchParams }) => {
  if (typeof searchParams.id === "string") redirect(`${appBasePath}/workflows/queue/${encodeURIComponent(searchParams.id)}`);
  return <ReviewList userId={me?.user?.id ?? null} mineFirst />;
});
