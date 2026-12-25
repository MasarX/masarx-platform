// What a loader receives at their warehouse: the open transfers and trips, the
// parcels of one of them, and the scans of it that still wait on this phone.
// The last good answer is kept on the device, so scanning goes on offline.

import { useQuery, type UseQueryResult } from "@tanstack/react-query";

import {
  RECEIVE_PIECE_RPC,
  readReceivingRefusal,
  type ReceivingRefusal,
} from "./mobile-receiving-refusal";
import {
  callRpcOrEnqueue,
  fieldopsSurfaceQuery,
  isRetryableRpcError,
  mobileV2LookupCacheKey,
  mobileV2MalformedPayload,
  useMobileV2Rpc,
  type MobileV2OutboxEntryView,
  type MobileV2RpcContext,
} from "./mobile-v2-rpc-hooks";

export type ReceivingSourceType = "transfer" | "trip";

export interface ReceivingSource {
  readonly type: ReceivingSourceType;
  readonly id: string;
  readonly code: string;
  readonly origin: string | null;
  /** False while a trip still waits for its seal check. */
  readonly ready: boolean;
  readonly expected: number;
  readonly received: number;
}

export interface ReceivingList {
  readonly hub: string | null;
  readonly sources: ReadonlyArray<ReceivingSource>;
}

export interface ReceivingPiece {
  readonly id: string;
  readonly barcode: string;
  readonly tracking: string | null;
  readonly boxNumber: number;
  readonly boxTotal: number;
  readonly cold: boolean;
  readonly received: boolean;
  readonly receivedAt: string | null;
  /** Set only on the caller's own scan while receiving is open. */
  readonly undoKey: string | null;
}

export interface ReceivingDetail {
  readonly code: string;
  readonly stage: "open" | "not_ready" | "closed";
  readonly pieces: ReadonlyArray<ReceivingPiece>;
}

/** An answer from the server, or the copy kept on this phone when it could not be reached. */
export interface Saved<T> {
  readonly value: T;
  readonly saved: boolean;
}

export interface QueuedReceivingScan {
  readonly id: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly code: string;
  readonly state: "waiting" | "refused";
  readonly refusal: ReceivingRefusal | null;
}

type Row = Record<string, unknown>;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** One unreadable row makes the whole answer unusable: a short list would hide missing parcels. */
function rows<T>(raw: unknown, key: string, rpc: string, parse: (row: Row) => T | null): ReadonlyArray<T> {
  const list = isRow(raw) ? raw[key] : undefined;
  if (!Array.isArray(list)) throw mobileV2MalformedPayload(rpc);
  return list.map((entry) => {
    const parsed = isRow(entry) ? parse(entry) : null;
    if (parsed === null) throw mobileV2MalformedPayload(rpc);
    return parsed;
  });
}

export function parseReceivingList(raw: unknown): ReceivingList {
  const sources = rows(raw, "sources", "resolve_fieldops_receiving_v1", (r): ReceivingSource | null => {
    const id = text(r.id);
    const code = text(r.code);
    const expected = count(r.expected);
    const received = count(r.received);
    if (id === null || code === null || expected === null || received === null) return null;
    if ((r.type !== "transfer" && r.type !== "trip") || typeof r.ready !== "boolean") return null;
    return { type: r.type, id, code, origin: text(r.origin), ready: r.ready, expected, received };
  });
  return { hub: text((raw as Row).hub), sources };
}

export function parseReceivingDetail(raw: unknown): ReceivingDetail {
  const rpc = "resolve_fieldops_receiving_detail_v1";
  const pieces = rows(raw, "pieces", rpc, (r): ReceivingPiece | null => {
    const id = text(r.id);
    const barcode = text(r.barcode);
    if (id === null || barcode === null || typeof r.received !== "boolean") return null;
    return {
      id,
      barcode,
      tracking: text(r.tracking),
      boxNumber: count(r.box_number) ?? 1,
      boxTotal: count(r.box_total) ?? 1,
      cold: r.cold_chain === true,
      received: r.received,
      receivedAt: text(r.received_at),
      undoKey: text(r.undo_key),
    };
  });
  const { code, stage } = raw as Row;
  if (text(code) === null || (stage !== "open" && stage !== "not_ready" && stage !== "closed")) {
    throw mobileV2MalformedPayload(rpc);
  }
  return { code: code as string, stage, pieces };
}

/** The parcel a scanned code names: its own label, or the tracking number of a one-parcel shipment. */
export function findReceivingPiece(pieces: ReadonlyArray<ReceivingPiece>, code: string): ReceivingPiece | undefined {
  return pieces.find((p) => p.barcode.toUpperCase() === code)
    ?? pieces.find((p) => p.boxTotal === 1 && p.tracking?.toUpperCase() === code);
}

/** The receiving scans in the outbox: still waiting, or refused when they were sent. */
export function projectQueuedReceivingScans(
  entries: ReadonlyArray<MobileV2OutboxEntryView>,
): ReadonlyArray<QueuedReceivingScan> {
  return entries.flatMap((entry): ReadonlyArray<QueuedReceivingScan> => {
    const scan = entry.args?.p_scan;
    if (entry.rpc !== RECEIVE_PIECE_RPC || entry.status === "succeeded" || !isRow(scan)) return [];
    const code = text(scan.barcode);
    const sourceId = text(scan.source_id);
    if (code === null || sourceId === null) return [];
    const refused = entry.status === "dead";
    return [{
      id: entry.id,
      sourceType: text(scan.source_type) ?? "",
      sourceId,
      code,
      state: refused ? "refused" : "waiting",
      refusal: refused ? readReceivingRefusal(entry.last_error) : null,
    }];
  });
}

export const receivingDetailKey = (type: ReceivingSourceType, id: string) =>
  ["mobile-v2", "hub", "receiving", "detail", type, id] as const;

// Under the shell's outbox key, so every refresh of the queue also refreshes this.
export const RECEIVING_QUEUE_KEY = ["mobile-v2", "native-shell", "outbox-entries", "receiving"] as const;

function savedCopy(ctx: MobileV2RpcContext, name: string) {
  const key = mobileV2LookupCacheKey(ctx.policyContext, `receiving:${name}`);
  return ctx.lookupCache === undefined || key === null ? null : { store: ctx.lookupCache, key };
}

/** Keeps `value` for offline use. Losing the copy never fails the read or the scan. */
export async function keepReceivingCopy(ctx: MobileV2RpcContext, name: string, value: unknown): Promise<void> {
  const copy = savedCopy(ctx, name);
  if (copy !== null) await copy.store.set(copy.key, { value }).catch(() => undefined);
}

/** Reads from the server. Only a lost connection falls back to the kept copy; a refusal is always shown. */
export async function readReceiving<T>(
  ctx: MobileV2RpcContext,
  input: { readonly rpc: string; readonly params: Row; readonly name: string; readonly parse: (raw: unknown) => T },
): Promise<Saved<T>> {
  let raw: unknown;
  try {
    raw = await callRpcOrEnqueue({ ...ctx, outbox: undefined }, input.rpc, input.params);
  } catch (error) {
    const copy = savedCopy(ctx, input.name);
    if (copy === null || !isRetryableRpcError(error)) throw error;
    const kept = await copy.store.get(copy.key).catch(() => null);
    if (!isRow(kept) || !isRow(kept.value)) throw error;
    return { value: kept.value as T, saved: true };
  }
  const value = input.parse(raw);
  await keepReceivingCopy(ctx, input.name, value);
  return { value, saved: false };
}

export const receivingDetailName = (type: ReceivingSourceType, id: string): string => `${type}:${id}`;

export function useReceivingList(enabled: boolean, fixture: ReceivingList): UseQueryResult<Saved<ReceivingList>, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<Saved<ReceivingList>, Error>({
    queryKey: ["mobile-v2", "hub", "receiving", "list"],
    enabled,
    staleTime: ctx.supabase === null ? Infinity : 0,
    networkMode: "always",
    // The kept copy is replaced as soon as the server answers again.
    refetchInterval: (query) => query.state.data?.saved === true ? 15_000 : false,
    ...fieldopsSurfaceQuery<Saved<ReceivingList>>(ctx.supabase, { value: fixture, saved: false }, (supabase) =>
      readReceiving({ ...ctx, supabase }, {
        rpc: "resolve_fieldops_receiving_v1", params: {}, name: "list", parse: parseReceivingList,
      })),
  });
}

export function useReceivingDetail(
  source: Pick<ReceivingSource, "type" | "id"> | null,
  enabled: boolean,
  fixture: ReceivingDetail,
): UseQueryResult<Saved<ReceivingDetail>, Error> {
  const ctx = useMobileV2Rpc();
  const type = source?.type ?? "transfer";
  const id = source?.id ?? "";
  return useQuery<Saved<ReceivingDetail>, Error>({
    queryKey: receivingDetailKey(type, id),
    enabled: enabled && source !== null,
    staleTime: ctx.supabase === null ? Infinity : 0,
    networkMode: "always",
    // The kept copy is replaced as soon as the server answers again.
    refetchInterval: (query) => query.state.data?.saved === true ? 15_000 : false,
    ...fieldopsSurfaceQuery<Saved<ReceivingDetail>>(ctx.supabase, { value: fixture, saved: false }, (supabase) =>
      readReceiving({ ...ctx, supabase }, {
        rpc: "resolve_fieldops_receiving_detail_v1",
        params: { p_source_type: type, p_source_id: id },
        name: receivingDetailName(type, id),
        parse: parseReceivingDetail,
      })),
  });
}

/** Receiving scans kept in the outbox. They survive closing the app. */
export function useQueuedReceivingScans(enabled: boolean): ReadonlyArray<QueuedReceivingScan> {
  const { outbox } = useMobileV2Rpc();
  const list = outbox?.list;
  const query = useQuery<ReadonlyArray<QueuedReceivingScan>, Error>({
    queryKey: RECEIVING_QUEUE_KEY,
    enabled: enabled && list !== undefined,
    staleTime: 0,
    networkMode: "always",
    refetchInterval: 15_000,
    queryFn: async () => projectQueuedReceivingScans(
      (await list?.({ status: ["queued", "in_flight", "failed", "dead"], limit: 500 })) ?? [],
    ),
  });
  return query.data ?? NO_SCANS;
}
const NO_SCANS: ReadonlyArray<QueuedReceivingScan> = [];
