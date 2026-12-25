"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import type { UiSort } from "@masarx/api";
import { Chip, type Tone } from "../../_kit";
import { useFormat, type Row, type WorkbenchColumn, type WorkbenchFilter, type WorkbenchView } from "../../_kit/client";
import { isCounted, isolate, isStatusKey, joinFacts, orderColumns, record, searchKeys, startsHidden, statusTone, text, titleKey, type NameKind, type ResourceSpec } from "./resource-spec";
import { OneLine, useFields } from "./use-fields";

type Status = { label: string; tone: Tone };

/** How one resource reads as a list: which fields, in what order, which views, what needs attention. */
export type Profile = {
  title: (row: Row) => string;
  status?: (row: Row) => Status;
  sub?: (row: Row) => React.ReactNode;
  subEnd?: (row: Row) => React.ReactNode;
  alert?: (row: Row) => boolean;
  columns: WorkbenchColumn<Row>[];
  views?: WorkbenchView<Row>[];
  filters?: WorkbenchFilter[];
  groups?: string[];
  sort?: UiSort;
  /** The shipment an exception is about; its page holds the recipient, phone and address. */
  shipment?: (row: Row) => string;
};

const EXCEPTION_LISTS = new Set(["dispatch_exception_review", "dispatch_exception_review_mine", "unassigned_exceptions", "sla_deadline_alerts"]);
const SORT_LISTS = new Set(["mis_sort_exceptions", "wrong_zone_exceptions"]);
/** Columns a list starts with; the rest are one click away in Columns. */
const SHOWN = 7;

const past = (value: unknown) => Boolean(value) && new Date(String(value)).getTime() < Date.now();
const empty = (key: string) => ({ type: "rule", key, op: "is_null" });

/** One name or address under a title: cut at its own end, whichever way the page reads. */
function OneName({ children }: { children: React.ReactNode }) {
  return <bdi className="inline-block max-w-full truncate align-bottom">{children}</bdi>;
}

export function useProfile(spec: ResourceSpec) {
  const t = useTranslations("portal.operations");
  const transfers = useTranslations("portal.transfers");
  const format = useFormat();
  const fields = useFields();
  const byKey = React.useMemo(() => new Map(spec.columns.map((column) => [column.key, column])), [spec.columns]);

  const col = (key: string, patch: Partial<WorkbenchColumn<Row>> = {}) => fields.column(byKey.get(key) ?? { key }, patch);
  const chip = (of: (row: Row) => Status, patch: Partial<WorkbenchColumn<Row>> = {}): WorkbenchColumn<Row> => ({
    key: "status",
    label: t("columns.status"),
    sortable: true,
    value: (row) => of(row).label,
    cell: (row) => <Chip tone={of(row).tone}>{of(row).label}</Chip>,
    ...patch,
  });
  /** Everything else the record holds stays available under Columns. */
  const withRest = (columns: WorkbenchColumn<Row>[], covered: string[] = []) => {
    const used = new Set([...columns.map((column) => column.key), ...covered]);
    return [...columns, ...orderColumns(spec.columns, spec.key).filter((column) => !used.has(column.key)).map((column) => fields.column(column, { hidden: true }))];
  };
  const word = (key: string) => (row: Row) => fields.word(row[key]);
  // Names a route carries itself, for people who cannot open the driver, vehicle or branch lists.
  const runName = (kind: NameKind, key: string, row: Row) => (row[key] ? fields.name(kind, row.id) || fields.words({ key }, row) : "");
  const person = (row: Row) => runName("run_driver", "driver_user_id", row);

  let profile: Profile;
  if (spec.key === "routes") {
    const late = (row: Row) => row.status === "in_progress" && past(row.planned_end_at);
    const waiting = (row: Row) => row.status === "planned" && !row.driver_user_id && !record(record(row.route_assignment).partner).partner_name;
    const status = (row: Row): Status =>
      late(row) ? { label: t("routes.late"), tone: "danger" }
        : waiting(row) ? { label: t("routes.noDriver"), tone: "warning" }
          : { label: fields.word(row.status), tone: statusTone(row.status) };
    // Pickup runs carry no name of their own; a place and a day tell more than a number.
    const named = (row: Row) =>
      text(record(row.metadata).name) || joinFacts(runName("run_branch", "branch_id", row) || t("routes.route"), format.day(row.planned_date)) || fields.words({ key: "id" }, row);
    const partner = (row: Row) => text(record(record(row.route_assignment).partner).partner_name);
    profile = {
      title: named,
      status,
      sub: (row) => joinFacts(person(row) || partner(row), fields.name("run_branch", row.id)),
      subEnd: (row) => format.day(row.planned_date),
      alert: late,
      columns: withRest([
        { key: "name", label: t("routes.route"), value: named },
        chip(status),
        { key: "driver_user_id", label: t("columns.driver_user_id"), value: (row) => person(row) || partner(row) || t("none") },
        { key: "vehicle_id", label: t("columns.vehicle_id"), mono: true, value: (row) => runName("run_vehicle", "vehicle_id", row) },
        { key: "branch_id", label: t("columns.branch_id"), value: (row) => runName("run_branch", "branch_id", row) },
        col("planned_date", { value: (row) => format.day(row.planned_date) }),
        col("planned_start_at", { value: (row) => format.time(row.planned_start_at) }),
        col("planned_end_at", { value: (row) => format.time(row.planned_end_at) }),
      ]),
      groups: ["planned_date", "status", "driver_user_id", "branch_id"],
      views: [
        { key: "all", label: t("views.all") },
        { key: "open", label: t("routes.noDriver"), filters: { status: "planned" }, rules: [empty("driver_user_id")] },
        { key: "moving", label: t("views.moving"), filters: { status: "in_progress" } },
        { key: "planned", label: t("views.planned"), filters: { status: "planned" } },
        { key: "finished", label: t("views.finished"), filters: { status: "completed" } },
      ],
    };
  } else if (spec.key === "route_plans") {
    profile = {
      title: (row) => text(record(row.metadata).name) || format.date(row.planned_date),
      status: (row) => ({ label: fields.word(row.status), tone: statusTone(row.status) }),
      sub: (row) => fields.words({ key: "branch_id" }, row),
      subEnd: (row) => format.day(row.planned_date),
      columns: withRest([
        { key: "name", label: t("plans.plan"), value: (row) => text(record(row.metadata).name) || format.date(row.planned_date) },
        col("status"),
        col("planned_date", { value: (row) => format.day(row.planned_date) }),
        col("branch_id"),
        col("solved_at"),
        col("requested_by_user_id"),
      ]),
      groups: ["status", "planned_date"],
    };
  } else if (spec.key === "route_stops") {
    const state = (row: Row) => record(record(row.metadata).closeout).state;
    const status = (row: Row) => ({ label: fields.word(state(row) ?? "open"), tone: statusTone(state(row)) });
    profile = {
      title: (row) => t("stops.stop", { number: Number(row.sequence_order ?? 0) }),
      status,
      sub: (row) => <OneName>{fields.words({ key: "destination_address" }, row)}</OneName>,
      subEnd: (row) => fields.words({ key: "shipment_id" }, row),
      columns: withRest([
        col("sequence_order", { label: t("stops.title"), align: undefined, value: (row) => t("stops.stop", { number: Number(row.sequence_order ?? 0) }) }),
        chip(status, { key: "metadata", sortable: false }),
        col("shipment_id", { mono: true }),
        col("destination_address", { sortable: false }),
        col("route_run_id"),
        { key: "driver_user_id", label: t("columns.driver_user_id"), value: (row) => fields.name("run_driver", row.route_run_id) },
        { key: "cod_amount", label: t("columns.cod_amount"), align: "end", mono: true, sortable: true, value: (row) => format.money(row.cod_amount, row.cod_currency) },
        col("stop_kind", { hidden: true }),
      ], ["cod_currency", "payment", "expected_amount", "allowed_methods", "route_assignment"]),
      groups: ["route_run_id", "driver_user_id"],
    };
  } else if (EXCEPTION_LISTS.has(spec.key)) {
    const closed = (row: Row) => Boolean(row.completed_at || row.canceled_at);
    const late = (row: Row) => !closed(row) && past(row.sla_due_at);
    const tracking = (row: Row) => text(record(row.metadata).tracking_number) || (row.resource_type === "shipment" ? fields.name("shipment", row.resource_id) : "");
    const what = (row: Row) => fields.word(row.status_reason) || fields.word(record(row.metadata).dispatch_exception_reason) || t("exceptions.other");
    const status = (row: Row): Status => (late(row) ? { label: t("exceptions.overdue"), tone: "danger" } : { label: fields.word(row.status), tone: statusTone(row.status) });
    profile = {
      title: what,
      status,
      sub: tracking,
      shipment: (row) => (row.resource_type === "shipment" ? text(row.resource_id) : ""),
      subEnd: (row) => (row.assigned_to ? fields.words({ key: "assigned_to" }, row) : t("exceptions.nobody")),
      alert: late,
      sort: { key: "created_at", direction: "asc" },
      columns: withRest([
        { key: "status_reason", label: t("exceptions.what"), sortable: true, value: what },
        { key: "resource_id", label: t("columns.shipment_id"), mono: true, value: tracking },
        chip(status),
        {
          key: "sla_due_at", label: t("exceptions.due"), sortable: true, value: (row) => format.dateTime(row.sla_due_at),
          cell: (row) => <span className={late(row) ? "whitespace-nowrap font-medium text-ui-danger" : "whitespace-nowrap"}>{format.dateTime(row.sla_due_at)}</span>,
        },
        col("assigned_to", { label: t("exceptions.owner"), value: (row) => (row.assigned_to ? fields.words({ key: "assigned_to" }, row) : t("exceptions.nobody")) }),
        { key: "note", label: t("exceptions.note"), value: (row) => text(record(row.metadata).exception_notes) },
        col("created_at"),
      ]),
      groups: ["status_reason", "assigned_to", "status"],
      filters: [{ key: "status", label: t("columns.status") }],
    };
  } else if (SORT_LISTS.has(spec.key)) {
    profile = {
      title: (row) => fields.name("shipment", row.shipment_id) || fields.words({ key: "shipment_id" }, row),
      status: (row) => ({ label: fields.word(row.exception_reason), tone: "warning" }),
      sub: (row) =>
        row.actual_zone_id && row.expected_zone_id
          ? t("exceptions.zones", { actual: isolate(fields.words({ key: "actual_zone_id" }, row)), expected: isolate(fields.words({ key: "expected_zone_id" }, row)) })
          : <OneName>{fields.words({ key: "expected_zone_id" }, row) || fields.words({ key: "actual_zone_id" }, row)}</OneName>,
      subEnd: (row) => format.dateTime(row.detected_at),
      sort: { key: "detected_at", direction: "asc" },
      columns: withRest([
        col("shipment_id", { mono: true }),
        col("exception_reason", { label: t("exceptions.what"), value: word("exception_reason") }),
        col("actual_zone_id"),
        col("expected_zone_id"),
        col("basket_id", { mono: true, hidden: true }),
        col("detected_at"),
      ]),
      shipment: (row) => text(row.shipment_id),
      groups: ["exception_reason", "expected_zone_id"],
    };
  } else if (spec.key === "warehouse_transfers") {
    const lost = (row: Row) => Number(row.missing_shipment_count) > 0;
    const status = (row: Row): Status => {
      if (lost(row)) return { label: transfers("missing", { count: Number(row.missing_shipment_count) }), tone: "danger" };
      const key = text(row.status);
      return { label: transfers.has(`status.${key}`) ? transfers(`status.${key}`) : fields.word(key), tone: statusTone(key) };
    };
    const between = (row: Row) => [fields.words({ key: "from_branch_id" }, row), fields.words({ key: "to_branch_id" }, row)];
    profile = {
      title: (row) => text(row.transfer_code),
      status,
      sub: (row) => transfers("between", { from: isolate(between(row)[0]!), to: isolate(between(row)[1]!) }),
      subEnd: (row) => format.dateTime(row.planned_dispatch_at),
      alert: lost,
      columns: withRest([
        col("transfer_code", { label: transfers("transfer"), mono: true }),
        col("from_branch_id", { label: transfers("from") }),
        col("to_branch_id", { label: transfers("to") }),
        chip(status),
        // Nothing has arrived while it is planned or on the way, so a zero there would read as a loss.
        ...["received_shipment_count", "damaged_shipment_count", "missing_shipment_count", "unmanifested_shipment_count"].map((key, index) =>
          col(key, { label: index ? fields.label({ key }) : transfers("received"), align: "end", mono: true, hidden: index > 0, value: (row) => (isCounted(row) ? format.number(row[key]) : "") })),
        col("planned_dispatch_at", { label: transfers("leaves") }),
        col("planned_receive_at", { label: transfers("arrives") }),
      ]),
      groups: ["status", "from_branch_id", "to_branch_id"],
      views: [
        { key: "all", label: t("views.all") },
        { key: "moving", label: transfers("status.in_transit"), filters: { status: "in_transit" } },
        { key: "planned", label: transfers("status.draft"), filters: { status: "draft" } },
        { key: "received", label: transfers("status.received"), filters: { status: ["received", "reconciled"] } },
      ],
    };
  } else {
    const first = titleKey(spec.columns);
    const state = spec.columns.find((column) => isStatusKey(column.key));
    const listed = orderColumns(spec.columns, spec.key).map((column, index) => fields.column(column, { hidden: index >= SHOWN || startsHidden(column.key, spec.key) || (column.key === "updated_at" && spec.key !== "zones") }));
    const reference: WorkbenchColumn<Row> = { key: spec.idKey, label: t("record"), mono: true, value: (row) => fields.words({ key: "id" }, { id: row[spec.idKey] }) || String(row[spec.idKey] ?? "") };
    const title = (row: Row) => (first && fields.words(byKey.get(first)!, row)) || String(reference.value!(row));
    const second = listed.find((column) => column.key !== first && column.key !== state?.key);
    const time = spec.columns.find((column) => /_at$|_date$/.test(column.key) && column.key !== "updated_at");
    profile = {
      title,
      status: state ? (row) => ({ label: fields.words(state, row), tone: statusTone(row[state.key]) }) : undefined,
      sub: second ? (row) => <OneName>{second.value!(row)}</OneName> : undefined,
      subEnd: time ? (row) => fields.words(time, row) : undefined,
      columns: first ? listed : [reference, ...listed],
      groups: listed.filter((column) => isStatusKey(column.key) || /(_type|_kind|_reason|_category|(branch|zone|client|driver_user)_id)$/.test(column.key)).slice(0, 5).map((column) => column.key),
    };
  }
  const labelled = new Set(profile.filters?.map((filter) => filter.key));
  const exact = spec.filterKeys.filter(({ key, op }) => (op === "eq" || op === "in") && !labelled.has(key) && key !== "organization_id" && key !== "id" && key !== "resource_type" && !/_at$/.test(key));
  return {
    fields,
    profile: {
      ...profile,
      columns: profile.columns.map((column) => (column.cell ? column : { ...column, cell: (row: Row) => <OneLine>{column.value?.(row)}</OneLine> })),
      searchKeys: searchKeys(spec.filterKeys),
      // Every filter the registry allows, offering the values in the list.
      filters: [
        ...(profile.filters ?? []),
        ...exact.map(({ key }) => ({ key, label: profile.columns.find((column) => column.key === key)?.label ?? fields.label(byKey.get(key) ?? { key }) })),
      ],
    },
  };
}
