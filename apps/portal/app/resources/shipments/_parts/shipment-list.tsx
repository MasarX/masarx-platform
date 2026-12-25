"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts, PageHead, Screen } from "../../../_kit";
import { useFormat, usePortal, useShipmentStatus, Workbench, type Row } from "../../../_kit/client";

const MOVING = ["assigned", "picked_up", "in_transit", "at_hub", "out_for_delivery"];
const WAITING = ["created", "pending", "pending_dispatch", "ready_for_dispatch"];
const TROUBLE = ["delivery_failed", "failed", "on_hold", "return_to_origin"];
const ENDED = new Set(["delivered", "cancelled", "returned", "return_to_origin"]);

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function ShipmentList() {
  const t = useTranslations("portal.shipments");
  const { can, href, scopeType } = usePortal();
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const showSender = scopeType !== "sender";
  const detail = (row: Row) => href(`/resources/shipments?id=${encodeURIComponent(text(row.id))}`);
  const late = (row: Row) =>
    !ENDED.has(text(row.status)) && Boolean(row.promised_delivery_date) && new Date(text(row.promised_delivery_date)) < new Date();
  const statuses = [...WAITING, ...MOVING, "delivered", ...TROUBLE, "returned", "cancelled"];

  return (
    <Screen data-testid="portal-shipments">
      <PageHead
        title={t("title")}
        actions={
          can("shipments.create") || can("shipments.write") ? (
            <>
              <ActionLink href={href("/imports/new")} icon="upload">{t("upload")}</ActionLink>
              <ActionLink href={href("/resources/shipments/new")} kind="main" icon="plus">{t("new")}</ActionLink>
            </>
          ) : null
        }
      />
      <Workbench
        id="shipments"
        label={t("title")}
        source={{
          resource: "shipment_directory",
          searchKeys: ["tracking_number", "client_reference_number", "recipient_label"],
          sort: { key: "created_at", direction: "desc" },
        }}
        rowId={(row) => text(row.id)}
        title={(row) => text(row.tracking_number)}
        status={(row) => shipmentStatus(row.status)}
        sub={(row) => [row.recipient_label, row.destination_city].filter(Boolean).join(" · ")}
        subEnd={(row) => format.day(row.promised_delivery_date)}
        alert={(row) => late(row) || TROUBLE.slice(0, 2).includes(text(row.status))}
        views={[
          { key: "all", label: t("views.all") },
          { key: "waiting", label: t("views.waiting"), filters: { status: WAITING } },
          { key: "moving", label: t("views.moving"), filters: { status: MOVING } },
          { key: "trouble", label: t("views.trouble"), filters: { status: TROUBLE } },
          { key: "delivered", label: t("views.delivered"), filters: { status: "delivered" } },
        ]}
        filters={[
          { key: "status", label: t("columns.status"), options: statuses.map((value) => ({ value, label: shipmentStatus(value).label })) },
        ]}
        groups={["status", "destination_city", ...(showSender ? ["sender_label"] : [])]}
        columns={[
          { key: "tracking_number", label: t("columns.tracking"), sortable: true, mono: true },
          { key: "recipient_label", label: t("columns.recipient"), sortable: true },
          { key: "destination_city", label: t("columns.city"), sortable: true },
          ...(showSender ? [{ key: "sender_label", label: t("columns.sender"), sortable: true }] : []),
          {
            key: "status",
            label: t("columns.status"),
            sortable: true,
            value: (row: Row) => shipmentStatus(row.status).label,
            cell: (row: Row) => <StatusChip status={row.status} />,
          },
          {
            key: "promised_delivery_date",
            label: t("columns.due"),
            sortable: true,
            value: (row: Row) => format.date(row.promised_delivery_date),
            cell: (row: Row) => (
              <span className={late(row) ? "font-medium text-ui-danger" : undefined}>{format.day(row.promised_delivery_date)}</span>
            ),
          },
          { key: "client_reference_number", label: t("columns.reference"), sortable: true, mono: true },
          { key: "created_at", label: t("columns.created"), sortable: true, hidden: true, value: (row: Row) => format.dateTime(row.created_at) },
        ]}
        href={detail}
        panel={(row) => (
          <>
            <Facts
              items={[
                { label: t("columns.recipient"), value: text(row.recipient_label) },
                { label: t("columns.city"), value: text(row.destination_city) },
                { label: t("columns.due"), value: format.date(row.promised_delivery_date) },
                { label: t("columns.reference"), value: text(row.client_reference_number), mono: true },
                { label: t("columns.created"), value: format.dateTime(row.created_at) },
              ].filter((item) => item.value)}
            />
            <ActionLink href={detail(row)} kind="line">{t("open")}</ActionLink>
          </>
        )}
        empty={t("empty")}
        testId="portal-resource-table"
      />
    </Screen>
  );
}

function StatusChip({ status }: { status: unknown }) {
  const { label, tone } = useShipmentStatus()(status);
  return <Chip tone={tone}>{label}</Chip>;
}
