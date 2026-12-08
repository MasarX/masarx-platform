import { classifyOutboxErrorText, MAX_OUTBOX_QUERY_LIMIT, type OutboxEntry, type OutboxStore } from "@masarx/mobile-core";

/** Server contract that records a cleared dead entry for the tenant's operators (#2201). */
export const DEAD_OUTBOX_RECORD_RPC = "record_fieldops_dead_outbox_entry_v1";
const RECORD_ID_PREFIX = "fieldops:dead-outbox-record:v1:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND = /^[a-z][a-z0-9_-]{0,99}$/;
const ACTION_KEY = /^[a-z][a-z0-9_]{0,63}(\.[a-z][a-z0-9_]{0,63}){0,3}$/;
const REFERENCES = ["shipment_id", "route_stop_id", "route_run_id", "task_id"] as const;
type Reference = (typeof REFERENCES)[number];
const SELECTION_REFERENCES: Record<string, Reference> = {
  shipments: "shipment_id", route_stops: "route_stop_id", route_runs: "route_run_id", tasks: "task_id",
};

function uuidOf(value: unknown) {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

function objectOf(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Work references in an entry's arguments, at most one object level deep. No other argument value is read. */
export function deadOutboxEntryReferences(args: Record<string, unknown>) {
  const refs: Partial<Record<Reference, string>> = {};
  const read = (source: Record<string, unknown>) => {
    for (const key of REFERENCES) refs[key] ??= uuidOf(source[key]) ?? uuidOf(source[`p_${key}`]);
  };
  read(args);
  const selected = typeof args.p_resource_key === "string" ? SELECTION_REFERENCES[args.p_resource_key] : undefined;
  if (selected) refs[selected] ??= uuidOf(args.p_selection_id);
  for (const value of Object.values(args)) {
    const nested = objectOf(value);
    if (nested) read(nested);
  }
  return Object.fromEntries(Object.entries(refs).filter(([, id]) => id)) as Partial<Record<Reference, string>>;
}

/** Record arguments for a dead entry, or null when it names no assigned work or is itself a record. */
export function deadOutboxRecordArgs(entry: OutboxEntry) {
  if (entry.rpc === DEAD_OUTBOX_RECORD_RPC || !KIND.test(entry.rpc)) return null;
  const args = objectOf(entry.args) ?? {};
  const refs = deadOutboxEntryReferences(args);
  if (!Object.keys(refs).length) return null;
  const actionKey = typeof args.p_action_key === "string" && ACTION_KEY.test(args.p_action_key)
    ? args.p_action_key : undefined;
  return {
    p_entry: {
      entry_id: entry.id,
      kind: entry.rpc,
      ...(actionKey ? { action_key: actionKey } : {}),
      failure_reason: classifyOutboxErrorText(entry.last_error ?? "") ?? "unknown",
      queued_at: entry.created_at,
      failed_at: entry.updated_at,
      ...refs,
    },
  };
}

export function deadOutboxRecordId(entryId: string) {
  return RECORD_ID_PREFIX + entryId;
}

/**
 * The one dead-entry clear path for V1 and V2. Each cleared entry that names assigned work is first
 * queued as a record, then `send` tries to deliver it. The local delete runs after the record is
 * stored on the device, whether or not the send succeeded; an unsent record goes out on a later sync.
 */
export async function clearDeadOutboxEntries(
  store: Pick<OutboxStore, "list" | "enqueue" | "remove">,
  send: () => Promise<unknown>,
) {
  let cleared = 0;
  let recorded = 0;
  for (;;) {
    const dead = await store.list({ status: ["dead"], limit: MAX_OUTBOX_QUERY_LIMIT });
    if (!dead.length) break;
    let queued = 0;
    for (const entry of dead) {
      const args = deadOutboxRecordArgs(entry);
      if (!args) continue;
      await store.enqueue({ id: deadOutboxRecordId(entry.id), rpc: DEAD_OUTBOX_RECORD_RPC, transport: "rpc", args });
      queued += 1;
    }
    if (queued) {
      try {
        await send();
      } catch {
        // Offline or rejected: the queued record stays in the outbox for the next sync.
      }
    }
    for (const entry of dead) await store.remove(entry.id);
    cleared += dead.length;
    recorded += queued;
    if (dead.length < MAX_OUTBOX_QUERY_LIMIT) break;
  }
  return { cleared, recorded };
}
