import type { createMobileClient } from "@masarx/auth/mobile";
import { MAX_OUTBOX_QUERY_LIMIT, type OutboxEntry, type OutboxStore, type RpcExecutor } from "@masarx/mobile-core";
import { createRouteDepartureExecutor, ROUTE_DEPARTURE_RPC } from "./mobile-route-departure";

export const EXECUTE_FIELDOPS_OUTBOX_RPC = "execute_fieldops_outbox_entry_v1";
export const DEAD_OUTBOX_RECORD_RPC = "record_fieldops_dead_outbox_entry_v1";
type FieldOpsOutboxAttempt = Pick<OutboxEntry, "id" | "rpc" | "transport" | "args" | "created_at" | "owner_user_id">;

export class FieldOpsOutboxRejection extends Error {
  readonly code: unknown;

  constructor(code: unknown, message: string) {
    super(typeof code === "string" ? `${code}: ${message}` : message);
    // The outbox stores the stack. Keep the refusal code readable without file paths.
    this.stack = this.message;
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function objectOf(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hasUuid(value: unknown) {
  return typeof value === "string" && UUID.test(value);
}

export function isReportableOutboxEntry(entry: FieldOpsOutboxAttempt) {
  if (entry.transport === "edge") return false;
  const args = entry.args;
  switch (entry.rpc) {
    case "submit_fieldops_proof_v1":
      return hasUuid(args.p_stop_id);
    case "record_scan_event_v1": {
      const scan = objectOf(args.p_scan);
      return [scan.route_stop_id, scan.shipment_id, scan.route_run_id].some(hasUuid);
    }
    case ROUTE_DEPARTURE_RPC:
    case "ui_record_route_load_action_v1":
      return hasUuid(objectOf(args.p_input).route_run_id);
    case "ui_execute_command_v1":
    case "ui_report_route_stop_incident_v1":
      return args.p_resource_key === "tasks" && hasUuid(args.p_selection_id)
        && ["tasks.complete", "tasks.exception", "tasks.report_incident"].some(action => action === args.p_action_key);
    default:
      return false;
  }
}

/** Reuse the original executor for ordinary traffic and the same bound session for a route departure. */
export function createFieldOpsOutboxEntryExecutor(
  client: ReturnType<typeof createMobileClient>,
  readDevice: () => Promise<string | null>,
) {
  return async (entry: FieldOpsOutboxAttempt, execute: RpcExecutor) => {
    const original = () => execute(entry.rpc, entry.args, entry.transport ?? "rpc");
    if (!isReportableOutboxEntry(entry)) return original();
    const deviceId = await readDevice();
    if (!deviceId) return original();

    const attempt = async (send: RpcExecutor, args: Record<string, unknown>) => {
      let response: unknown;
      try {
        response = await send(EXECUTE_FIELDOPS_OUTBOX_RPC, {
          p_device_id: deviceId,
          p_entry_id: entry.id,
          p_queued_at: entry.created_at,
          p_rpc: entry.rpc,
          p_args: args,
        }, "rpc");
      } catch (error) {
        // The tracker refused the entry metadata (a wrong device clock) or is not deployed yet.
        // Nothing ran, so the action goes to its own RPC.
        const { code } = objectOf(error);
        if (code === "22023" || code === "PGRST202") return send(entry.rpc, args, "rpc");
        throw error;
      }
      const result = objectOf(response);
      if (result.state === "accepted") return result.result;
      if (result.state === "untracked") return send(entry.rpc, args, "rpc");
      if (result.state === "rejected") {
        const error = objectOf(result.error);
        throw new FieldOpsOutboxRejection(error.code,
          typeof error.message === "string" ? error.message : "Field action rejected.");
      }
      throw new Error("FieldOps outbox attempt could not be verified.");
    };

    if (entry.rpc === ROUTE_DEPARTURE_RPC) {
      return createRouteDepartureExecutor(client, execute, attempt, {
        ownerUserId: entry.owner_user_id ?? null,
      })(
        entry.rpc,
        entry.args,
        "rpc",
      );
    }
    return attempt(execute, entry.args);
  };
}

/** Only an accepted, entry-specific server receipt authorizes local removal. */
export async function clearDeadOutboxEntries(
  store: Pick<OutboxStore, "list" | "remove">,
  deviceId: string | null,
  execute: RpcExecutor,
) {
  let cleared = 0;
  let retained = 0;
  let before: OutboxEntry | undefined;
  for (;;) {
    const dead = await store.list({ status: ["dead"], limit: MAX_OUTBOX_QUERY_LIMIT, before });
    for (const entry of dead) {
      if (!deviceId || !isReportableOutboxEntry(entry)) {
        retained += 1;
        continue;
      }
      let report;
      try {
        report = objectOf(await execute(DEAD_OUTBOX_RECORD_RPC, {
          p_entry: { entry_id: entry.id, device_id: deviceId, queued_at: entry.created_at },
        }, "rpc"));
      } catch {
        retained += 1;
        continue;
      }
      if (report.status !== "accepted" || !hasUuid(report.report_id)) {
        retained += 1;
        continue;
      }
      await store.remove(entry.id, entry);
      cleared += 1;
    }
    if (dead.length < MAX_OUTBOX_QUERY_LIMIT) return { cleared, retained };
    before = dead[dead.length - 1];
  }
}
