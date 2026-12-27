"use client";

import { useTranslations } from "next-intl";
import { Blank, Card, Chip, PageHead, Screen } from "../../../_kit";
import { useFormat, usePortal, useShipmentStatus, Workbench, type Row } from "../../../_kit/client";
import { ChangeReview, useChangeWords } from "./change-review";
import { readChange, STOPS } from "./change-request";

export type ChangeView = "review" | "applied" | "rejected" | "all";

const TYPES = ["reschedule_date", "location_change", ...STOPS];
/** A cancellation or return asks for no new value; its reason says more. */
const inWords = (row: Row) => (STOPS.includes(readChange(row).type) ? readChange(row).notes : readChange(row).summary);

export function ChangeList({ defaultView, path, testIdPrefix }: { defaultView: ChangeView; path: string; testIdPrefix: string }) {
  const t = useTranslations("portal.changes");
  const words = useChangeWords();
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const { can, href } = usePortal();
  const overdue = (row: Row) => {
    const change = readChange(row);
    return change.outcome === "pending_review" && Boolean(change.dueAt) && new Date(change.dueAt) < new Date();
  };

  if (!can("shipments.read")) {
    return (
      <Screen>
        <PageHead title={t("title")} />
        <Card><Blank>{t("denied")}</Blank></Card>
      </Screen>
    );
  }

  return (
    <Screen data-testid={`${testIdPrefix}-ready`}>
      <PageHead title={t("title")} />
      <Workbench
        id="delivery-changes"
        label={t("title")}
        source={{
          resource: "customer_shipment_changes",
          filters: { request_source: "public_tracking" },
          searchKeys: ["tracking_number"],
          sort: { key: "created_at", direction: "desc" },
        }}
        defaultView={defaultView}
        rowId={(row) => readChange(row).id}
        title={(row) => readChange(row).tracking || t("noNumber")}
        status={(row) => words.outcome(readChange(row).outcome)}
        sub={(row) => words.type(readChange(row).type)}
        subEnd={(row) => format.dateTime(row.created_at)}
        alert={overdue}
        views={[
          { key: "review", label: t("outcomes.pending_review"), filters: { request_outcome: "pending_review", status: "open" } },
          { key: "applied", label: t("outcomes.applied"), filters: { request_outcome: "applied", status: "resolved" } },
          { key: "rejected", label: t("outcomes.rejected"), filters: { request_outcome: "rejected", status: "resolved" } },
          { key: "all", label: t("all") },
        ]}
        filters={[{ key: "request_type_key", label: t("columns.type"), options: TYPES.map((value) => ({ value, label: words.type(value) })) }]}
        groups={["request_type_key", "requester_channel", "shipment_status_snapshot"]}
        columns={[
          { key: "tracking_number", label: t("columns.tracking"), mono: true, sortable: true },
          { key: "request_type_key", label: t("columns.type"), value: (row) => words.type(readChange(row).type), cell: (row) => <span className="whitespace-nowrap">{words.type(readChange(row).type)}</span> },
          {
            key: "change_summary",
            label: t("columns.asked"),
            value: (row) => {
              const line = readChange(row).lines.find((entry) => entry.asked);
              if (!line) return inWords(row);
              return line.field === "promised_delivery_date" ? format.date(line.asked) : line.asked;
            },
            cell: (row) => {
              const line = readChange(row).lines.find((entry) => entry.asked);
              const asked = !line ? inWords(row) : line.field === "promised_delivery_date" ? format.date(line.asked) : line.asked;
              return <span className="block max-w-72 truncate">{asked}</span>;
            },
          },
          { key: "requester_channel", label: t("columns.from"), value: (row) => words.channel(readChange(row).channel), cell: (row) => <span className="whitespace-nowrap">{words.channel(readChange(row).channel)}</span> },
          {
            key: "request_outcome",
            label: t("columns.outcome"),
            value: (row) => words.outcome(readChange(row).outcome).label,
            cell: (row) => {
              const outcome = words.outcome(readChange(row).outcome);
              return <Chip tone={outcome.tone}>{outcome.label}</Chip>;
            },
          },
          { key: "created_at", label: t("columns.at"), sortable: true, value: (row) => format.dateTime(row.created_at), cell: (row) => <span className="whitespace-nowrap">{format.dateTime(row.created_at)}</span> },
          { key: "shipment_status_snapshot", label: t("columns.shipment"), hidden: true, value: (row) => (row.shipment_status_snapshot ? shipmentStatus(row.shipment_status_snapshot).label : "") },
          { key: "status_reason", label: t("columns.applyResult"), hidden: true, value: (row) => (row.status_reason === "apply_failed_pending_review" ? t("applyFailed") : "") },
        ]}
        panel={(row) => (
          <ChangeReview
            key={readChange(row).id}
            change={readChange(row)}
            full={href(`${path}?id=${encodeURIComponent(readChange(row).id)}`)}
            testIdPrefix={testIdPrefix}
          />
        )}
        empty={t("empty")}
        testId={`${testIdPrefix}-table`}
      />
    </Screen>
  );
}
