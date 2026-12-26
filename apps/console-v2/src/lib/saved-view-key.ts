// saved-view-key.ts - where saved filters and views live in browser storage.
// They can hold customer names and phone numbers, so each key names the person and organization.

const PREFIX = 'console-v2.saved-view:v1:';
const UNOWNED_PREFIX = 'demo-v2.view.';
const UNOWNED_REVIEW_QUEUE_KEY = 'console-v2.review-queue.views';

/** Null when the owner is not known; nothing is then read or stored. */
export function savedViewKey(
  userId: string | null | undefined,
  organizationId: string | null | undefined,
  viewId: string | null | undefined,
): string | null {
  if (!userId || !organizationId || !viewId) return null;
  return `${PREFIX}${JSON.stringify([userId, organizationId, viewId])}`;
}

export function removeUnownedSavedViews(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(UNOWNED_PREFIX) || key === UNOWNED_REVIEW_QUEUE_KEY) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Storage can be blocked; there is then nothing to remove.
  }
}
