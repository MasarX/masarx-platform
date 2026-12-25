"use client";

import * as React from "react";
import { useQueries } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import {
  ActionLink,
  Chip,
  Facts,
  Notice,
  PageHead,
  Screen,
  Joined,
  type Tone,
} from "../../../_kit";
import {
  useFormat,
  usePortal,
  useShipmentStatus,
  Workbench,
  type Row,
} from "../../../_kit/client";
import { saveShipmentLabels } from "./label-files";
import {
  detailSearch,
  isLate,
  lateRules,
  shipmentList,
  SHIPMENT_VIEW_KEYS,
  viewFilters,
  type ShipmentView,
} from "./shipment-source";

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** One small count per view, read side by side; a failed count is left out, never shown as zero. */
export function useShipmentCounts(enabled = true): Partial<
  Record<ShipmentView, number>
> & {
  failed: boolean;
  loading: boolean;
  retry: () => void;
} {
  const results = useQueries({
    queries: SHIPMENT_VIEW_KEYS.map((view) => ({
      queryKey: ["portal-shipment-count", view],
      enabled,
      queryFn: async () =>
        (
          await createUiClient().resourceMetrics(
            shipmentList.resource,
            viewFilters(view),
            ["id"],
          )
        ).total,
    })),
  });
  return {
    ...Object.fromEntries(
      SHIPMENT_VIEW_KEYS.flatMap((view, index) =>
        typeof results[index]?.data === "number"
          ? [[view, results[index]!.data]]
          : [],
      ),
    ),
    failed: results.some((result) => result.isError),
    loading: enabled && results.some((result) => result.isPending),
    retry: () =>
      results.forEach((result) =>
        result.isError ? void result.refetch() : undefined,
      ),
  };
}

export function ShipmentList() {
  const t = useTranslations("portal.shipments");
  const { can, href, scopeType, basePath, timeZone } = usePortal();
  // The list comes first: the counts beside the view names are read once its rows are here.
  const [arrived, setArrived] = React.useState(false);
  const counts = useShipmentCounts(arrived);
  const [note, setNote] = React.useState<{ tone: Tone; text: string } | null>(
    null,
  );
  const saving = React.useRef(false);
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const showSender = scopeType !== "sender";
  const detail = (row: Row) =>
    href(
      `/resources/shipments${detailSearch(typeof window === "undefined" ? "" : window.location.search, text(row.id))}`,
    );
  const today = new Date().toLocaleDateString("en-CA", { timeZone });
  const late = (row: Row) => isLate(row, today);
  const source = React.useMemo(
    () => ({ ...shipmentList, searchLabel: t("search") }),
    [t],
  );
  const statuses = [
    "created",
    "pending",
    "pending_dispatch",
    "ready_for_dispatch",
    "pickup_requested",
    "assigned",
    "picked_up",
    "in_transit",
    "at_hub",
    "out_for_delivery",
    "delivered",
    "delivery_failed",
    "pickup_failed",
    "on_hold",
    "return_to_origin",
    "returned",
    "cancelled",
  ];

  const downloadLabels = async (rows: Row[]) => {
    if (saving.current) return;
    saving.current = true;
    setNote({
      tone: "info",
      text: t("labels.working", { count: rows.length }),
    });
    try {
      const { saved, failed, missing } = await saveShipmentLabels(
        rows.map((row) => text(row.id)),
        basePath,
      );
      const parts = [
        saved || (!failed && !missing)
          ? t("labels.saved", { count: saved })
          : "",
        failed ? t("labels.failed", { count: failed }) : "",
        missing ? t("labels.missing", { count: missing }) : "",
      ];
      setNote({
        tone: failed ? "danger" : missing ? "warning" : "success",
        text: parts.filter(Boolean).join(" "),
      });
    } catch (error) {
      setNote({
        tone: "danger",
        text: formatUiError(error, t("labels.failed", { count: rows.length })),
      });
    } finally {
      saving.current = false;
    }
  };

  return (
    <Screen data-testid="portal-resource-ready">
      <PageHead
        title={t("title")}
        actions={
          can("shipments.create") || can("shipments.write") ? (
            <>
              <ActionLink href={href("/imports/new")} icon="upload">
                {t("upload")}
              </ActionLink>
              <ActionLink
                href={href("/resources/shipments/new")}
                kind="main"
                icon="plus"
              >
                {t("new")}
              </ActionLink>
            </>
          ) : null
        }
      />
      <div role="status" className="contents">
        {note ? (
          <Notice
            tone={note.tone}
            icon={note.tone === "success" ? "check" : "tag"}
          >
            {note.text}
          </Notice>
        ) : null}
      </div>
      <Workbench
        id="shipments"
        label={t("title")}
        source={source}
        onRows={() => setArrived(true)}
        rowId={(row) => text(row.id)}
        title={(row) => text(row.tracking_number)}
        status={(row) => shipmentStatus(row.status)}
        sub={(row) => (
          <Joined parts={[row.recipient_label, row.destination_city]} />
        )}
        subEnd={(row) => format.day(row.promised_delivery_date)}
        alert={(row) =>
          late(row) ||
          ["delivery_failed", "failed", "pickup_failed"].includes(
            text(row.status),
          )
        }
        views={[
          { key: "all", label: t("views.all") },
          ...SHIPMENT_VIEW_KEYS.map((view) => ({
            key: view,
            label: t(`views.${view}`),
            filters: viewFilters(view),
            count: counts[view] ?? (arrived && !counts.loading ? undefined : null),
          })),
          { key: "late", label: t("views.late"), rules: lateRules(today) },
        ]}
        filters={[
          {
            key: "status",
            label: t("columns.status"),
            options: statuses.map((value) => ({
              value,
              label: shipmentStatus(value).label,
            })),
          },
        ]}
        groups={[
          "status",
          "destination_city",
          ...(showSender ? ["sender_label"] : []),
        ]}
        columns={[
          {
            key: "tracking_number",
            label: t("columns.tracking"),
            sortable: true,
            mono: true,
          },
          {
            key: "recipient_label",
            label: t("columns.recipient"),
            sortable: true,
          },
          { key: "destination_city", label: t("columns.city"), sortable: true },
          ...(showSender
            ? [
                {
                  key: "sender_label",
                  label: t("columns.sender"),
                  sortable: true,
                },
              ]
            : []),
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
              <span
                className={
                  late(row)
                    ? "whitespace-nowrap font-medium text-ui-danger"
                    : "whitespace-nowrap"
                }
              >
                {format.day(row.promised_delivery_date)}
              </span>
            ),
          },
          {
            key: "client_reference_number",
            label: t("columns.reference"),
            sortable: true,
            mono: true,
          },
          {
            key: "created_at",
            label: t("columns.created"),
            sortable: true,
            hidden: true,
            value: (row: Row) => format.dateTime(row.created_at),
          },
        ]}
        bulk={
          can("labels.download") && can("labels.read")
            ? [
                {
                  label: t("labels.download"),
                  icon: "download",
                  run: (rows) => void downloadLabels(rows),
                },
              ]
            : []
        }
        href={detail}
        panel={(row) => (
          <>
            <Facts
              items={[
                {
                  label: t("columns.recipient"),
                  value: text(row.recipient_label),
                },
                { label: t("columns.city"), value: text(row.destination_city) },
                {
                  label: t("columns.due"),
                  value: format.date(row.promised_delivery_date),
                },
                {
                  label: t("columns.reference"),
                  value: text(row.client_reference_number),
                  mono: true,
                },
                {
                  label: t("columns.created"),
                  value: format.dateTime(row.created_at),
                },
              ].filter((item) => item.value)}
            />
            <ActionLink href={detail(row)} kind="line">
              {t("open")}
            </ActionLink>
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
