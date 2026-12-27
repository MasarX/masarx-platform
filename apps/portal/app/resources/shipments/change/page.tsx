import { redirect } from "next/navigation";
import { portalPage } from "../../../_kit/portal-page";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { ShipmentChange } from "./_parts/shipment-change";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default portalPage<PageProps>(({ me, safeBasePath }, { searchParams }) => {
  const raw = Array.isArray(searchParams.id) ? searchParams.id[0] : searchParams.id;
  const id = raw && UUID.test(raw) ? raw : null;
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  const canAsk = hasCapability(capabilities, "customer_shipment_changes.request") && ["client", "sender"].includes(me?.access_scope?.scope_type ?? "");
  // Staff change the shipment itself; clients and senders ask for the change.
  if (id && !canAsk && hasCapability(capabilities, "shipments.write")) {
    redirect(`${safeBasePath ?? ""}/operations/shipment-amend-cancel?shipment_id=${id}`);
  }
  return <ShipmentChange shipmentId={id} canAsk={canAsk} />;
});
