/** Dead-entry gating for the Outbox screen; its empty-state copy lives in the FieldOps catalogs (`outbox.emptyTitle`, `outbox.emptyDescription`). */
import type { OutboxStore } from "@masarx/mobile-core";

export function hasDeadEntries(
  entries: ReadonlyArray<{ status?: string | null }> | null | undefined
): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => entry?.status === "dead");
}

/**
 * Drops non-retriable ("dead") entries from this device. The older Outbox screen
 * and the V2 shell both clear through this one call (#2200). Clearing a dead
 * departure entry lets a new departure request for that route queue again.
 */
export function clearDeadOutboxEntries(store: Pick<OutboxStore, "clear">): Promise<number> {
  return store.clear({ status: ["dead"] });
}
