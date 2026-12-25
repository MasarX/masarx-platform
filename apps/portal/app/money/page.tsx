import { redirect } from "next/navigation";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { portalPage } from "../_kit/portal-page";
import { moneyViews } from "./_parts/access";
import { MoneyDenied } from "./_parts/money-frame";

export default portalPage(({ me, safeBasePath }) => {
  const held = resolveCapabilitySet(me?.capabilities ?? []);
  const first = moneyViews(me?.access_scope?.scope_type, (key) =>
    hasCapability(held, key),
  )[0];
  if (first) redirect(`${safeBasePath ?? ""}/money/${first}`);
  return <MoneyDenied />;
});
