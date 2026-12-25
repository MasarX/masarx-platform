import { portalPage } from "../../_kit/portal-page";
import { DuplicateList } from "../_parts/duplicates";

type PageProps = { searchParams: Record<string, string | string[] | undefined> };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

export default portalPage<PageProps>((_context, { searchParams }) => (
  <DuplicateList q={first(searchParams.name) || first(searchParams.steps_checksum)} />
));
