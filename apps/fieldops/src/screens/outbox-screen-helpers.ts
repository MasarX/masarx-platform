/** Dead-entry gating for the Outbox screen; its empty-state copy lives in the FieldOps catalogs (`outbox.emptyTitle`, `outbox.emptyDescription`). */

export function hasDeadEntries(
  entries: ReadonlyArray<{ status?: string | null }> | null | undefined
): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => entry?.status === "dead");
}
