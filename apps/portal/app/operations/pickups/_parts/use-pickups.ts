"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import type { Tone } from "../../../_kit";
import { useFormat, usePortal, type Row } from "../../../_kit/client";
import { record, text } from "../../../resources/_parts/resource-spec";

export type PickupKind = "requests" | "waves" | "failures";

/** The server answers with at most this many rows and has no next page. */
const MOST = 100;
const LISTS: Record<PickupKind, { rpc: string; id: string; label: "shipment" | "route"; statuses: (string | null)[] }> = {
  // Each view is also read on its own, so a long history does not push open work out of the list.
  requests: { rpc: "pickup_requests_list_v1", id: "shipment_id", label: "shipment", statuses: [null, "pickup_requested", "pickup_scheduled", "pickup_failed"] },
  waves: { rpc: "pickup_waves_list_v1", id: "route_run_id", label: "route", statuses: [null, "planned", "in_progress"] },
  failures: { rpc: "pickup_failures_list_v1", id: "shipment_id", label: "shipment", statuses: [null] },
};

/** One list from several reads: each record once, in the order the server gave. */
export function mergeRows(sets: Row[][], id: string): Row[] {
  return [...new Map(sets.flat().map((row) => [String(row[id]), row])).values()];
}

export function usePickups(kind: PickupKind, status: string | null) {
  const { scopeType, scopeId } = usePortal();
  return useQuery({
    queryKey: ["portal-pickups", kind, status, scopeType, scopeId],
    queryFn: async () => {
      const { rpc, id, label, statuses } = LISTS[kind];
      const ui = createUiClient();
      const scope = kind === "waves" ? {} : {
        p_client_id: scopeType === "client" ? scopeId : null,
        p_sender_id: scopeType === "sender" ? scopeId : null,
      };
      const sets = await Promise.all(
        (status ? [status] : statuses).map(async (value) => (await ui.rpc<Row[]>(rpc, { ...scope, p_status: value, p_limit: MOST })) ?? [])
      );
      const rows = mergeRows(sets, id);
      const ids = rows.map((row) => String(row[id]));
      const names: Record<string, Row> = {};
      for (let index = 0; index < ids.length; index += MOST) {
        const batch = ids.slice(index, index + MOST);
        // Without names the list still shows numbers, places and times.
        Object.assign(names, await ui.rpc<Record<string, Row>>("pickup_relationship_labels_v1", {
          p_shipment_ids: label === "shipment" ? batch : [],
          p_route_run_ids: label === "route" ? batch : [],
        }).catch(() => ({})));
      }
      return { rows: rows.map((row) => ({ ...row, ...names[`${label}:${String(row[id])}`] }) as Row), cut: sets.some((set) => set.length >= MOST) };
    },
  });
}

export function useRefreshPickups() {
  const client = useQueryClient();
  return React.useCallback(() => client.invalidateQueries({ queryKey: ["portal-pickups"] }), [client]);
}

const TONES: Record<string, Tone> = {
  pickup_requested: "warning", pickup_scheduled: "info", scheduled: "info", pickup_failed: "danger", failed: "danger",
  planned: "neutral", assigned: "info", in_progress: "info", completed: "success", picked_up: "success", delivered: "success",
};

/** Words the pickup lists share: status, time window, address and who collects. */
export function usePickupWords() {
  const t = useTranslations("portal.pickups");
  const shipment = useTranslations("portal.kit.status");
  const format = useFormat();
  return React.useMemo(() => {
    const status = (value: unknown) => {
      const key = text(value).toLowerCase();
      const label = t.has(`status.${key}`) ? t(`status.${key}`) : key && shipment.has(key) ? shipment(key) : key.replace(/_/g, " ");
      return { label, tone: TONES[key] ?? ("neutral" as Tone) };
    };
    const window = (start: unknown, end: unknown) => {
      if (!start) return "";
      if (!end) return `${format.day(start)}, ${format.time(start)}`;
      return format.day(start) === format.day(end)
        ? t("window", { day: format.day(start), from: format.time(start), to: format.time(end) })
        : t("windowDays", { from: format.dateTime(start), to: format.dateTime(end) });
    };
    const address = (row: Row) => {
      const origin = record(row.origin_address);
      const part = (key: string) => text(row[`origin_${key}`]) || text(origin[key]);
      return [part("line1"), part("line2"), part("district"), part("city")].filter(Boolean).join(t("comma"));
    };
    /** Our driver, or the partner the run was given to. */
    const collector = (row: Row) => text(row.driver_label) || text(record(record(row.pickup_assignment).partner).partner_name);
    return { status, window, address, collector };
  }, [format, shipment, t]);
}
