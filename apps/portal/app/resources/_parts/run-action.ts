import type { UiCommandDefinition } from "@masarx/api";
import { record, text } from "./resource-spec";

export type Outcome = "done" | "waiting" | "blocked" | "notScanned" | "taken" | "failed";

/** What each of the server's answers means for one record. Refusals come back as an answer, not as an error. */
export function outcomeOf(result: unknown): Outcome {
  const answer = record(result);
  const list = [answer.items, answer.results].find(Array.isArray) as unknown[] | undefined;
  const status = text(record(list?.[0]).status) || text(answer.status);
  if (status === "route_departure_blocked") return "notScanned";
  if (status === "blocked") return "blocked";
  if (status === "pending_review") return "waiting";
  return status === "conflict" ? "taken" : "done";
}

export type RunField = { key: string; required: boolean; kind: "choice" | "zone" | "scan" | "number" | "long" | "text"; category?: string };

/** Links to other parts of the system. All are optional, and nobody knows them by heart. */
const SYSTEM = new Set(["ops_session_id", "route_stop_id", "device_id", "task_id"]);

export function runFields(command: UiCommandDefinition): RunField[] {
  return (command.execution?.input_schema?.fields ?? [])
    .filter((field) => !SYSTEM.has(field.key))
    .map((field) => ({
      key: field.key,
      required: Boolean(field.required),
      category: field.type === "lookup" ? (field.lookup_category ?? undefined) : undefined,
      kind: field.type === "lookup" ? "choice"
        : field.key === "requested_zone_id" ? "zone"
          : field.key === "barcode" ? "scan"
            : /_count$/.test(field.key) ? "number"
              : field.type === "textarea" ? "long" : "text",
    }));
}

/** Most of these take one record a call, so several records are several calls. These only make sense for one. */
const ONE_ONLY = new Set([
  "warehouse_transfers.scan_departure", "warehouse_transfers.scan_arrival", "warehouse_transfers.reconcile_destination",
  "routes.scan_load", "routes.confirm_departure",
]);
const MANY = new Set([
  "dispatch_exception_review.complete", "dispatch_exception_review_mine.complete", "sla_deadline_alerts.complete", "unassigned_exceptions.claim",
  "mis_sort_exceptions.resolve_reassign", "wrong_zone_exceptions.resolve_reassign", "wrong_zone_exceptions.request_zone_override",
  "route_plans.solve_sequence", "route_plans.publish", "warehouse_transfers.dispatch", "user_devices.revoke",
  "route_runs.acknowledge_assignment", "route_runs.accept_assignment", "route_runs.refuse_assignment",
]);

/** Actions that run in the Portal's own dialog. Printing, downloads and configured workflows keep the shared one. */
export const runsHere = (command: UiCommandDefinition) => Boolean(command.execution?.rpc) && (MANY.has(command.key) || ONE_ONLY.has(command.key));
export const takesMany = (command: UiCommandDefinition) => !ONE_ONLY.has(command.key);

/** The same call the shared actions make, for one record. */
export function runPayload(command: UiCommandDefinition, resourceKey: string, id: string, values: Record<string, string>) {
  const typed = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
  return {
    p_action_key: command.key,
    p_resource_key: resourceKey,
    p_selection_ids: [id],
    p_selection_id: id,
    p_selection_count: 1,
    p_params: { ...record(command.execution?.params), ...typed },
  };
}

/** A few at a time: quick for fifty records without fifty requests at once. Answers keep the order of the records. */
export async function runEach<T, R>(items: T[], run: (item: T) => Promise<R>, onProgress: (done: number) => void, width = 4): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
        onProgress(++done);
      }
    })
  );
  return results;
}
