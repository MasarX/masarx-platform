import { redirect } from "next/navigation";
import { portalPage } from "../../../_kit/portal-page";
import { ChangeDetail } from "./change-detail";
import { ChangeList, type ChangeView } from "./change-list";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

/** Links from before this screen name the result, not the view. */
const VIEW_BY_OUTCOME: Record<string, ChangeView> = { pending_review: "review", applied: "applied", rejected: "rejected", all: "all" };

/** Both addresses show the same list; each opens on its own view. */
export function changesPage(path: string, defaultView: ChangeView, testIdPrefix: string) {
  return portalPage<PageProps>(({ safeBasePath }, { searchParams }) => {
    const first = (key: string) => {
      const value = searchParams[key];
      return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
    };
    if (first("id")) return <ChangeDetail id={first("id")} path={path} testIdPrefix={testIdPrefix} />;
    const outcome = VIEW_BY_OUTCOME[first("request_outcome")];
    if (outcome) redirect(`${safeBasePath ?? ""}${path}?view=${outcome}`);
    return <ChangeList defaultView={defaultView} path={path} testIdPrefix={testIdPrefix} />;
  });
}
