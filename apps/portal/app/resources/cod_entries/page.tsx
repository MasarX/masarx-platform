import { portalPage } from "../../_kit/portal-page";
import { listOptions } from "../_parts/areas";
import { ResourceScreen } from "../_parts/resource-screen";
import type { SearchParams } from "../_parts/resource-spec";
import { CashList } from "./_parts/cash-list";

/** The list, or one record when the address names one. */
export default portalPage<{ searchParams: SearchParams }>(
  (context, { searchParams }) =>
    [searchParams.id].flat()[0]?.trim() &&
    [searchParams.detail_open].flat()[0] !== "0" ? (
      <ResourceScreen
        context={context}
        resourceKey="cod_entries"
        searchParams={searchParams}
        options={listOptions(context, "cod_entries")}
      />
    ) : (
      <CashList />
    ),
);
