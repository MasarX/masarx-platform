// Server reads and writes of the hub and loader screens: load list, bay
// contents, inbound dock, a trip's parcels and the loader's day count.
// Every write waits for the server's answer and is never put in the offline
// queue: a seal check or a bay move is only useful when it is confirmed.

import * as React from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";

import { parseRouteLoadManifest } from "./mobile-route-load-manifest";
import {
  callRpcOrEnqueue,
  fieldopsSurfaceQuery,
  mobileV2MalformedPayload,
  newIdempotencyKey,
  useMobileV2Rpc,
} from "./mobile-v2-rpc-hooks";

export interface HubBayDetail {
  readonly count: number;
  readonly parcels: ReadonlyArray<{ readonly id: string; readonly parcel: string; readonly dest: string; readonly ageMs: number }>;
}

export interface HubLoadParcel {
  readonly routeStopId: string;
  readonly boxId: string;
  readonly route: string;
  readonly stop: number;
  readonly barcode: string;
  readonly weightKg: number | null;
  readonly cold: boolean;
  readonly status: "scanned" | "pending" | "missing";
}

export interface HubTruck {
  readonly id: string;
  readonly code: string;
  readonly origin: string | null;
  readonly vehicle: string | null;
  readonly driver: string | null;
  readonly stage: "in-transit" | "arrived" | "gate-out";
  readonly sealNo: string | null;
  readonly etaMin: number | null;
  readonly plannedArrive: string;
  readonly expected: number;
  /** Null when the trip has no parcel list to count against. */
  readonly received: number | null;
}

export interface HubDayCountRow {
  readonly id: "received" | "loaded" | "missing";
  readonly count: number;
  readonly expected: number;
}

type Row = Record<string, unknown>;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Reads `key` as a list of rows; one unreadable row makes the whole answer unusable. */
function rows<T>(raw: unknown, key: string, rpc: string, parse: (row: Row) => T | null): ReadonlyArray<T> {
  const list = isRow(raw) ? raw[key] : undefined;
  if (!Array.isArray(list)) throw mobileV2MalformedPayload(rpc);
  return list.map((entry) => {
    const parsed = isRow(entry) ? parse(entry) : null;
    if (parsed === null) throw mobileV2MalformedPayload(rpc);
    return parsed;
  });
}

export function parseHubBayDetail(raw: unknown): HubBayDetail {
  const rpc = "resolve_fieldops_bay_detail_v1";
  const parcels = rows(raw, "parcels", rpc, (r) => {
    const id = text(r.id);
    const parcel = text(r.parcel);
    const age = number(r.age_seconds);
    return id === null || parcel === null || age === null
      ? null
      : { id, parcel, dest: text(r.dest) ?? "—", ageMs: age * 1000 };
  });
  const count = number((raw as Row).count);
  if (count === null) throw mobileV2MalformedPayload(rpc);
  return { count, parcels };
}

export function parseHubLoadList(raw: unknown): ReadonlyArray<HubLoadParcel> {
  return rows(raw, "parcels", "resolve_fieldops_loader_manifest_v1", (r) => {
    const routeStopId = text(r.route_stop_id);
    const boxId = text(r.shipment_box_id);
    const route = text(r.route);
    const stop = number(r.stop);
    const barcode = text(r.barcode);
    const status = r.status;
    if (routeStopId === null || boxId === null || route === null || stop === null || barcode === null) return null;
    if (status !== "scanned" && status !== "pending" && status !== "missing") return null;
    return { routeStopId, boxId, route, stop, barcode, weightKg: number(r.weight_kg), cold: r.cold_chain === true, status };
  });
}

export function parseHubDock(raw: unknown): { readonly hub: string | null; readonly trucks: ReadonlyArray<HubTruck> } {
  const trucks = rows(raw, "trucks", "resolve_fieldops_inbound_dock_v1", (r): HubTruck | null => {
    const id = text(r.id);
    const code = text(r.code);
    const expected = number(r.expected);
    const stage = r.stage;
    if (id === null || code === null || expected === null) return null;
    if (stage !== "in-transit" && stage !== "arrived" && stage !== "gate-out") return null;
    return {
      id, code, stage, expected,
      origin: text(r.origin), vehicle: text(r.vehicle), driver: text(r.driver), sealNo: text(r.seal_no),
      etaMin: number(r.eta_min), plannedArrive: text(r.planned_arrive) ?? "", received: number(r.received),
    };
  });
  return { hub: text((raw as Row).hub), trucks };
}

export function parseHubDayCount(raw: unknown): ReadonlyArray<HubDayCountRow> {
  return rows(raw, "rows", "resolve_fieldops_loader_day_count_v1", (r) => {
    const id = r.id;
    const count = number(r.count);
    const expected = number(r.expected);
    if (count === null || expected === null) return null;
    return id === "received" || id === "loaded" || id === "missing" ? { id, count, expected } : null;
  });
}

export function parseHubTripManifest(raw: unknown) {
  const manifest = parseRouteLoadManifest(isRow(raw) ? raw.load_manifest : null);
  if (manifest === null) throw mobileV2MalformedPayload("ui_route_run_execution_manifest_v1");
  return manifest;
}

/** One hub read. It runs only while its screen is open and refreshes each time the screen opens. */
export function useHubRead<T>(input: {
  readonly rpc: string;
  readonly params?: Record<string, unknown>;
  readonly enabled: boolean;
  readonly fixture: T;
  readonly parse: (raw: unknown) => T;
}): UseQueryResult<T, Error> {
  const ctx = useMobileV2Rpc();
  const params = input.params ?? {};
  return useQuery<T, Error>({
    queryKey: ["mobile-v2", "hub", input.rpc, params],
    enabled: input.enabled,
    staleTime: 0,
    ...fieldopsSurfaceQuery(ctx.supabase, input.fixture, async (supabase) =>
      input.parse(await callRpcOrEnqueue({ ...ctx, supabase, outbox: undefined }, input.rpc, params))),
  });
}

/**
 * Sends one hub write at a time. Repeating the same request after a failure
 * keeps its key, so a request whose answer was lost is not carried out twice.
 */
export function useHubWrite(): {
  readonly busy: boolean;
  /** Null when another write is still running. */
  readonly send: (rpc: string, build: (key: string) => Record<string, unknown>) => Promise<Row | null>;
} {
  const ctx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  const [busy, setBusy] = React.useState(false);
  const running = React.useRef(false);
  const last = React.useRef<{ readonly request: string; readonly key: string } | null>(null);
  const send = async (rpc: string, build: (key: string) => Record<string, unknown>): Promise<Row | null> => {
    if (running.current) return null;
    if (ctx.supabase === null) return {};
    running.current = true;
    setBusy(true);
    const request = `${rpc}:${JSON.stringify(build(""))}`;
    const key = last.current?.request === request ? last.current.key : newIdempotencyKey();
    last.current = { request, key };
    try {
      const answer = await callRpcOrEnqueue({ ...ctx, outbox: undefined }, rpc, build(key));
      if (!isRow(answer) || (text(answer.decision_log_id) === null && text(answer.event_id) === null)) {
        throw mobileV2MalformedPayload(rpc);
      }
      last.current = null;
      return answer;
    } finally {
      running.current = false;
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: ["mobile-v2", "hub"] });
    }
  };
  return { busy, send };
}
