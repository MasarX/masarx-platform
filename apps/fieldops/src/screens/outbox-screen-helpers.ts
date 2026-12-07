/** Expose branded empty-state copy and dead-entry gating to the screen. */

export const OUTBOX_EMPTY_STATE_TITLE = "All caught up";
export const OUTBOX_EMPTY_STATE_DESCRIPTION =
  "Actions you take offline appear here until synced.";

export function hasDeadEntries(
  entries: ReadonlyArray<{ status?: string | null }> | null | undefined
): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => entry?.status === "dead");
}
