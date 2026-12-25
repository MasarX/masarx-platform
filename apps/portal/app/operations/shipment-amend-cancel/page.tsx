import { portalPage } from "../../_kit/portal-page";
import { ActionLink, Blank, Card, Chip, PageHead, Screen } from "../../_kit";
import { formatUiError } from "../../../../../packages/ui/src/utils";
import { readShipmentAmendCancelOptions } from "../../../../../packages/ui/src/shipment-amend-cancel-page";
import { changeShipment } from "./_parts/actions";
import { ChangeForm } from "./_parts/change-form";
import type { ShipmentAmendCancelOptions } from "./_parts/operations";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const testId = "portal-shipment-amend-cancel";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.trim() ?? "";

export default portalPage<PageProps>(async ({ safeBasePath, t }, { searchParams }) => {
  const base = safeBasePath ?? "";
  const id = first(searchParams.shipment_id);
  const list = <ActionLink href={`${base}/resources/shipments`}>{t("portal.changes.edit.toShipments")}</ActionLink>;
  if (!UUID.test(id)) {
    return (
      <Screen narrow data-testid={`${testId}-blocked`}>
        <PageHead title={t("portal.changes.edit.title")} />
        <Card data-testid={`${testId}-missing-shipment`}>
          <Blank action={list}>{t("portal.changes.edit.pickShipment")}</Blank>
        </Card>
      </Screen>
    );
  }

  const shipmentHref = `${base}/resources/shipments?id=${id}`;
  const { data, error } = await readShipmentAmendCancelOptions(id);
  if (error || !data || typeof data !== "object") {
    return (
      <Screen narrow>
        <PageHead title={t("portal.changes.edit.title")} back={{ href: shipmentHref, label: t("portal.changes.edit.toShipment") }} />
        <Card data-testid={`${testId}-load-error`}>
          <Blank action={<ActionLink href={`${base}/operations/shipment-amend-cancel?shipment_id=${id}`} icon="refresh">{t("portal.kit.list.retry")}</ActionLink>}>
            <p role="alert">{formatUiError(error, t("portal.changes.edit.loadFailed"))}</p>
          </Blank>
        </Card>
      </Screen>
    );
  }

  const options = data as unknown as ShipmentAmendCancelOptions & { current_values?: Record<string, unknown> };
  const current = Object.fromEntries(
    Object.entries(options.current_values ?? {}).map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)])
  );
  return (
    <Screen narrow data-testid={`${testId}-panel`}>
      <PageHead
        title={t("portal.changes.edit.title")}
        sub={current.tracking_number ? <bdi className="font-mono">{current.tracking_number}</bdi> : null}
        status={current.status ? <Chip>{t.has(`portal.kit.status.${current.status}`) ? t(`portal.kit.status.${current.status}`) : current.status.replace(/_/g, " ")}</Chip> : null}
        back={{ href: shipmentHref, label: t("portal.changes.edit.toShipment") }}
      />
      <ChangeForm action={changeShipment} shipmentId={id} options={options} current={current} start={first(searchParams.operation)} testId={testId} />
    </Screen>
  );
});
