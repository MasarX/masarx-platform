import { redirect } from "next/navigation";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { portalPage } from "../../_kit/portal-page";
import { moneyViews } from "../../money/_parts/access";
import { listOptions } from "../_parts/areas";
import { ResourceScreen } from "../_parts/resource-screen";
import type { SearchParams } from "../_parts/resource-spec";
import { CashList } from "./_parts/cash-list";

/** The list, or one record when the address names one. */
export default portalPage<{ searchParams: SearchParams }>(
  (context, { searchParams }) => {
    const held = resolveCapabilitySet(context.me?.capabilities ?? []);
    // Clients and senders see their own cash, with corrections and payouts, on the money page.
    if (
      moneyViews(context.me?.access_scope?.scope_type, (key) =>
        hasCapability(held, key),
      ).includes("cash")
    ) {
      redirect(`${context.safeBasePath ?? ""}/money/cash`);
    }
    return [searchParams.id].flat()[0]?.trim() &&
      [searchParams.detail_open].flat()[0] !== "0" ? (
      <ResourceScreen
        context={context}
        resourceKey="cod_entries"
        searchParams={searchParams}
        options={listOptions(context, "cod_entries")}
      />
    ) : (
      <CashList />
    );
  },
);
