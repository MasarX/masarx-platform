"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatUiError } from "@masarx/ui/client";
import { ActionButton, ActionLink, Blank, Chip, Facts, Notice, PageHead, Screen, Technical } from "../../../_kit";
import { useFormat, usePortal, Workbench, type Row, type WorkbenchColumn, type WorkbenchView } from "../../../_kit/client";
import { AssignDialog, canAssign } from "../../../resources/_parts/assign-dialog";
import { LinkTabs } from "../../../resources/_parts/link-tabs";
import { record, text } from "../../../resources/_parts/resource-spec";
import { OneLine, useFields } from "../../../resources/_parts/use-fields";
import { NewPickup } from "./new-pickup";
import { MovePickup } from "./move-pickup";
import { NewRun } from "./new-run";
import { usePickups, usePickupWords, useRefreshPickups, type PickupKind } from "./use-pickups";

const KINDS: PickupKind[] = ["requests", "waves", "failures"];
const WAITING = "pickup_requested";
const at = (value: unknown) => (value ? new Date(String(value)).getTime() : 0);

/** Pickups: what was asked for, the runs that collect it, and what went wrong. One screen, three addresses. */
export function PickupsScreen({ kind, status }: { kind: PickupKind; status: string | null }) {
  const t = useTranslations("portal.pickups");
  const { can, href, scopeType } = usePortal();
  const format = useFormat();
  const fields = useFields();
  const words = usePickupWords();
  const list = usePickups(kind, status);
  const refresh = useRefreshPickups();
  const [creating, setCreating] = React.useState(false);
  const [moving, setMoving] = React.useState<Row | null>(null);
  const [picked, setPicked] = React.useState<Row[] | null>(null);
  const [assigning, setAssigning] = React.useState<Row | null>(null);
  const path = (name: PickupKind) => href(`/operations/pickups/${name}`);
  const testId = `portal-pickup-${kind}`;
  const own = scopeType === "client" || scopeType === "sender";
  // A client or sender asks through its own server functions; the pickup policy can close either one.
  const canRequest = can(own ? "pickups.request" : "shipments.write");
  const canRun = can("fleet.write") && !own;
  const waves = kind === "waves";
  // The server moves the window only while the pickup is still open.
  const canMove = (row: Row) => !waves && canRequest && [WAITING, "pickup_scheduled", "scheduled", "pickup_failed", "failed"].includes(text(row.status));

  const line = (key: string, label: string, value: (row: Row) => string, patch: Partial<WorkbenchColumn<Row>> = {}): WorkbenchColumn<Row> => ({
    key, label, sortable: true, value, cell: (row) => <OneLine>{value(row)}</OneLine>, ...patch,
  });
  const time = (key: string, label: string, value: (row: Row) => string, patch: Partial<WorkbenchColumn<Row>> = {}) =>
    line(key, label, value, { order: (row) => at(row[key]), ...patch });
  const state: WorkbenchColumn<Row> = {
    key: "status", label: t("columns.status"), sortable: true, value: (row) => words.status(row.status).label,
    cell: (row) => <Chip tone={words.status(row.status).tone}>{words.status(row.status).label}</Chip>,
  };
  const reference = (row: Row) => text(row.tracking_number) || text(row.client_reference_number) || text(row.carrier_reference_number) || t("pickup");
  const from = (row: Row) => text(row.sender_label) || text(row.client_label);
  const reason = (row: Row) => text(row.failure_reason_label) || fields.word(row.failure_reason);
  const requested = (row: Row) => {
    const request = record(row.pickup_request);
    return words.window(row.requested_window_start_at ?? request.requested_window_start_at, row.requested_window_end_at ?? request.requested_window_end_at);
  };
  const runName = (row: Row) => text(row.name) || [text(row.branch_label) || t("run"), format.day(row.planned_date)].filter(Boolean).join(t("comma"));

  const columns: Record<PickupKind, WorkbenchColumn<Row>[]> = {
    requests: [
      line("tracking_number", t("pickup"), reference, { mono: true }),
      state,
      line("sender_label", t("columns.from"), from),
      time("requested_window_start_at", t("columns.window"), requested),
      line("origin_line1", t("columns.address"), words.address),
      { key: "box_count", label: t("columns.boxes"), sortable: true, align: "end", mono: true, value: (row) => Number(row.box_count ?? 0) || null },
      line("driver_label", t("columns.collector"), words.collector),
      line("branch_label", t("columns.branch"), (row) => text(row.branch_label), { hidden: true }),
      line("client_label", t("columns.client"), (row) => text(row.client_label), { hidden: true }),
      line("client_reference_number", t("columns.clientReference"), (row) => text(row.client_reference_number), { hidden: true, mono: true }),
      line("carrier_reference_number", t("columns.carrierReference"), (row) => text(row.carrier_reference_number), { hidden: true, mono: true }),
      line("vehicle_label", t("columns.vehicle"), (row) => text(row.vehicle_label), { hidden: true, mono: true }),
      line("failure_reason", t("columns.reason"), reason, { hidden: true }),
    ],
    waves: [
      line("name", t("run"), runName),
      state,
      time("planned_date", t("columns.date"), (row) => format.day(row.planned_date)),
      time("planned_start_at", t("columns.window"), (row) => [format.time(row.planned_start_at), format.time(row.planned_end_at)].filter(Boolean).join(t("dash"))),
      line("driver_label", t("columns.collector"), (row) => words.collector(row) || t("nobody")),
      line("vehicle_label", t("columns.vehicle"), (row) => text(row.vehicle_label), { mono: true }),
      { key: "pickup_stop_count", label: t("columns.stops"), sortable: true, align: "end", mono: true, value: (row) => Number(row.pickup_stop_count ?? 0) },
      { key: "total_box_count", label: t("columns.boxes"), sortable: true, align: "end", mono: true, value: (row) => Number(row.total_box_count ?? 0) },
      line("branch_label", t("columns.branch"), (row) => text(row.branch_label), { hidden: true }),
    ],
    failures: [
      line("tracking_number", t("pickup"), reference, { mono: true }),
      line("failure_reason", t("columns.reason"), reason),
      line("sender_label", t("columns.from"), from),
      time("failed_at", t("columns.failedAt"), (row) => format.dateTime(row.failed_at)),
      line("followup_tasks", t("columns.next"), (row) => (Array.isArray(row.followup_tasks) ? row.followup_tasks : []).map((task) => fields.word(record(task).task_type_key)).join(t("comma")) || t("noTask")),
      line("requested_window_start_at", t("columns.window"), requested, { order: (row) => at(record(row.pickup_request).requested_window_start_at) }),
      line("client_label", t("columns.client"), (row) => text(row.client_label), { hidden: true }),
      line("branch_label", t("columns.branch"), (row) => text(row.branch_label), { hidden: true }),
    ],
  };
  const views: Record<PickupKind, WorkbenchView<Row>[] | undefined> = {
    requests: [
      { key: "all", label: t("views.all") },
      { key: "waiting", label: t("views.waiting"), match: (row) => row.status === WAITING },
      { key: "scheduled", label: t("views.scheduled"), match: (row) => row.status === "pickup_scheduled" || row.status === "scheduled" },
      { key: "failed", label: t("views.failed"), match: (row) => row.status === "pickup_failed" || row.status === "failed" },
    ],
    waves: [
      { key: "all", label: t("views.all") },
      { key: "open", label: t("views.noDriver"), match: (row) => !["completed", "cancelled", "canceled"].includes(text(row.status)) && !words.collector(row) && !row.driver_user_id },
      { key: "moving", label: t("status.in_progress"), match: (row) => row.status === "in_progress" },
      { key: "finished", label: t("status.completed"), match: (row) => row.status === "completed" },
    ],
    failures: undefined,
  };
  const filters: Record<PickupKind, { key: string; label: string }[]> = {
    requests: [{ key: "sender_label", label: t("columns.from") }, { key: "branch_label", label: t("columns.branch") }, { key: "client_label", label: t("columns.client") }],
    waves: [{ key: "branch_label", label: t("columns.branch") }, { key: "driver_label", label: t("columns.collector") }],
    failures: [{ key: "failure_reason", label: t("columns.reason") }, { key: "sender_label", label: t("columns.from") }, { key: "branch_label", label: t("columns.branch") }],
  };
  const id = (row: Row) => String(row[waves ? "route_run_id" : "shipment_id"]);
  const shown = columns[kind];

  return (
    <Screen data-testid={`${testId}-ready`}>
      <PageHead
        title={t("title")}
        actions={
          kind === "requests" && canRequest ? <ActionButton kind="main" icon="plus" onClick={() => setCreating(true)} data-testid={`${testId}-create-open`}>{t("new.open")}</ActionButton>
            : waves && canRun ? <ActionLink kind="main" icon="plus" href={`${path("requests")}?view=waiting`} data-testid={`${testId}-create-open`}>{t("runForm.pick")}</ActionLink>
              : null
        }
      />
      <LinkTabs label={t("title")} tabs={KINDS.map((name) => ({ href: path(name), label: t(`tabs.${name}`), active: name === kind }))} />
      {status ? (
        <Notice icon="filter" actions={<ActionLink size="sm" href={path(kind)}>{t("showAll")}</ActionLink>}>{t("only", { status: words.status(status).label })}</Notice>
      ) : null}
      {list.data?.cut ? <Notice icon="filter">{t("cut")}</Notice> : null}
      {list.error && !list.data ? (
        <div data-testid={`${testId}-error`} role="alert">
          <Blank action={<ActionButton onClick={() => void list.refetch()}>{t("retry")}</ActionButton>}>{formatUiError(list.error, t("failed"))}</Blank>
        </div>
      ) : (
        <Workbench
          key={kind}
          id={`pickups.${kind}`}
          label={t(`tabs.${kind}`)}
          source={{ rows: list.data?.rows ?? [], loading: list.isPending }}
          rowId={id}
          title={waves ? runName : reference}
          status={(row) => (kind === "failures" ? { label: reason(row) || words.status(row.status).label, tone: "danger" } : words.status(row.status))}
          sub={(row) => (waves ? words.collector(row) || t("nobody") : from(row))}
          subEnd={(row) => (waves ? t("boxes", { count: Number(row.total_box_count ?? 0) }) : kind === "failures" ? format.dateTime(row.failed_at) : requested(row))}
          columns={shown}
          views={views[kind]}
          filters={filters[kind]}
          groups={waves ? ["planned_date", "status", "driver_label", "branch_label"] : ["sender_label", "branch_label", "client_label", kind === "failures" ? "failure_reason" : "status"]}
          bulk={!waves && canRun ? [{ label: t("runForm.make"), icon: "truck", run: setPicked }] : undefined}
          panel={(row) => (
            <>
              {waves && canAssign("pickup_waves", [row], can) ? (
                <ActionButton kind={words.collector(row) || row.driver_user_id ? "line" : "main"} icon="user" onClick={() => setAssigning(row)} data-testid={`${testId}-assign-${id(row)}`}>
                  {t(words.collector(row) || row.driver_user_id ? "assign.change" : "assign.open")}
                </ActionButton>
              ) : null}
              {!waves && canRun && (row.status === WAITING || row.status === "pickup_failed") ? (
                <ActionButton icon="truck" onClick={() => setPicked([row])}>{t("runForm.make")}</ActionButton>
              ) : null}
              {canMove(row) ? <ActionButton icon="clock" onClick={() => setMoving(row)} data-testid={`${testId}-move-${id(row)}`}>{t("move.open")}</ActionButton> : null}
              <Facts items={shown.slice(1).flatMap((column) => (column.key !== "status" && column.value?.(row) ? [{ label: column.label, value: <bdi>{column.value(row)}</bdi>, mono: column.mono }] : []))} />
              {waves ? <RunPickups rows={Array.isArray(row.shipments) ? row.shipments : []} /> : null}
              <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
                <ActionLink icon={waves ? "route" : "package"} href={href(waves ? `/operations/routes?id=${encodeURIComponent(id(row))}` : `/resources/shipments?id=${encodeURIComponent(id(row))}`)}>
                  {t(waves ? "openRoute" : "openShipment")}
                </ActionLink>
              </div>
              <Details row={row} />
            </>
          )}
          empty={t(`empty.${kind}`)}
          testId={`${testId}-list`}
        />
      )}
      {creating ? <NewPickup onClose={() => setCreating(false)} onDone={refresh} /> : null}
      {moving ? <MovePickup row={moving} title={reference(moving)} onClose={() => setMoving(null)} onDone={refresh} /> : null}
      {picked ? <NewRun rows={picked} onClose={() => setPicked(null)} onDone={refresh} wavesHref={path("waves")} /> : null}
      {assigning ? <AssignDialog resourceKey="pickup_waves" rows={[assigning]} onClose={() => setAssigning(null)} onDone={refresh} /> : null}
    </Screen>
  );
}

function RunPickups({ rows }: { rows: unknown[] }) {
  const t = useTranslations("portal.pickups");
  const { href } = usePortal();
  const words = usePickupWords();
  if (!rows.length) return null;
  return (
    <section aria-label={t("tabs.requests")} className="border-t border-ui-border pt-3">
      <h3 className="mb-1 font-semibold">{t("onRun")}</h3>
      <ol className="divide-y divide-ui-border/60">
        {rows.map((entry) => {
          const row = record(entry);
          const state = words.status(row.status);
          return (
            <li key={String(row.shipment_id)} className="flex items-center gap-2 py-2">
              <Link href={href(`/resources/shipments?id=${encodeURIComponent(String(row.shipment_id))}`)} className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium text-ui-accent underline underline-offset-2">
                <bdi>{text(row.tracking_number) || t("pickup")}</bdi>
              </Link>
              <Chip tone={state.tone}>{state.label}</Chip>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** What the system stored, for support. */
function Details({ row }: { row: Row }) {
  const t = useTranslations("portal.pickups");
  const data = Object.fromEntries(
    ["pickup_request", "pickup_wave", "pickup_assignment", "failure_action_data", "followup_tasks"].flatMap((key) => (row[key] ? [[key, row[key]]] : []))
  );
  return Object.keys(data).length ? (
    <Technical label={t("technical")}>
      <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-all text-xs" dir="ltr" tabIndex={0} aria-label={t("technical")}>{JSON.stringify(data, null, 2)}</pre>
    </Technical>
  ) : null;
}
