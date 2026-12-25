"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Blank, Card, Chip, PageHead, Screen } from "../../../_kit";
import { usePortal, useShipmentStatus } from "../../../_kit/client";
import { ChangeForm } from "./change-form";
import type { ChangeState, ShipmentAmendCancelOptions } from "./operations";

const testId = "portal-shipment-amend-cancel";

type Props = {
  action: (previous: ChangeState, formData: FormData) => Promise<ChangeState>;
  shipmentId: string | null;
  options?: ShipmentAmendCancelOptions & { current_values?: Record<string, unknown> | null };
  problem?: string;
  start?: string;
};

export function ChangeScreen({ action, shipmentId, options, problem, start }: Props) {
  const t = useTranslations("portal.changes.edit");
  const kit = useTranslations("portal.kit.list");
  const { can, href } = usePortal();
  const shipmentStatus = useShipmentStatus();
  if (!shipmentId) {
    return (
      <Screen narrow data-testid={`${testId}-blocked`}>
        <PageHead title={t("title")} />
        <Card data-testid={`${testId}-missing-shipment`}>
          <Blank action={<ActionLink href={href("/resources/shipments")}>{t("toShipments")}</ActionLink>}>{t("pickShipment")}</Blank>
        </Card>
      </Screen>
    );
  }
  if (!options && !can("shipments.write")) {
    return (
      <Screen narrow>
        <PageHead title={t("title")} />
        <Card data-testid={`${testId}-not-allowed`}>
          <Blank action={<ActionLink href={href("/resources/shipments")}>{t("toShipments")}</ActionLink>}>{t("notAllowed")}</Blank>
        </Card>
      </Screen>
    );
  }
  const back = { href: href(`/resources/shipments?id=${shipmentId}`), label: t("toShipment") };
  if (!options) {
    return (
      <Screen narrow>
        <PageHead title={t("title")} back={back} />
        <Card data-testid={`${testId}-load-error`}>
          <Blank action={<ActionLink href={href(`/operations/shipment-amend-cancel?shipment_id=${shipmentId}`)} icon="refresh">{kit("retry")}</ActionLink>}>
            <p role="alert">{problem}</p>
          </Blank>
        </Card>
      </Screen>
    );
  }
  const current = Object.fromEntries(
    Object.entries(options.current_values ?? {}).map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)])
  );
  const status = current.status ? shipmentStatus(current.status) : null;
  return (
    <Screen narrow data-testid={`${testId}-panel`}>
      <PageHead
        title={t("title")}
        sub={current.tracking_number ? <bdi className="font-mono">{current.tracking_number}</bdi> : null}
        status={status ? <Chip tone={status.tone}>{status.label}</Chip> : null}
        back={back}
      />
      <ChangeForm action={action} shipmentId={shipmentId} options={options} current={current} start={start} testId={testId} />
    </Screen>
  );
}
