import { portalPage } from "../../_kit/portal-page";
import { formatUiError } from "../../../../../packages/ui/src/utils";
import { readShipmentAmendCancelOptions } from "../../../../../packages/ui/src/shipment-amend-cancel-page";
import { changeShipment } from "./_parts/actions";
import { ChangeScreen } from "./_parts/change-screen";
import type { ShipmentAmendCancelOptions } from "./_parts/operations";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.trim() ?? "";

export default portalPage<PageProps>(async ({ t }, { searchParams }) => {
  const shipmentId = first(searchParams.shipment_id);
  if (!UUID.test(shipmentId)) return <ChangeScreen action={changeShipment} shipmentId={null} />;
  const { data, error } = await readShipmentAmendCancelOptions(shipmentId);
  if (error || !data || typeof data !== "object") {
    return <ChangeScreen action={changeShipment} shipmentId={shipmentId} problem={formatUiError(error, t("portal.changes.edit.loadFailed"))} />;
  }
  return (
    <ChangeScreen
      action={changeShipment}
      shipmentId={shipmentId}
      options={data as unknown as ShipmentAmendCancelOptions}
      start={first(searchParams.operation)}
    />
  );
});
