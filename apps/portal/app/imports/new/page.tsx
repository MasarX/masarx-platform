import { hasCapability, resolveCapabilitySet } from "@masarx/api";
import { portalPage } from "../../_kit/portal-page";
import { DataUpload } from "./_parts/data-upload";
import { NotAllowed, ShipmentUpload } from "./_parts/shipment-upload";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const firstValue = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? null;

export default portalPage<PageProps>(({ me }, { searchParams }) => {
  const can = resolveCapabilitySet(me?.capabilities ?? []);
  const scope = String(me?.access_scope?.scope_type ?? "")
    .trim()
    .toLowerCase();
  const resource = firstValue(searchParams.resource);
  // Senders and client admins create shipments of their own; the server checks the same thing.
  if (
    (scope === "sender" || scope === "client") &&
    !hasCapability(can, "shipments.write") &&
    (!resource || resource === "shipments")
  ) {
    return hasCapability(can, "shipments.create") ? (
      <ShipmentUpload />
    ) : (
      <NotAllowed />
    );
  }
  return (
    <DataUpload
      resource={resource}
      returnTo={firstValue(searchParams.return_to)}
      profile={firstValue(searchParams.profile)}
      sheet={firstValue(searchParams.sheet)}
    />
  );
});
