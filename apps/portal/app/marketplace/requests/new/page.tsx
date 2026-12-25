import { portalPage } from "../../../_kit/portal-page";
import { RequestForm } from "../../_parts/request-form";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const one = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

export default portalPage<PageProps>((_context, { searchParams }) => (
  <RequestForm
    partner={one(searchParams.partner)}
    kind={one(searchParams.kind)}
  />
));
