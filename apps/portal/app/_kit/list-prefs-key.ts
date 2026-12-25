const PREFIX = "masarx:portal-list:v1:";
const UNOWNED_PREFIX = "masarx.portal.list.";

/**
 * Where a person's list choices are kept. Saved views can hold customer names and phone numbers,
 * so the key names the person and organization. Null when the person is not known.
 */
export function listPrefsKey(userId: string | null, organizationId: string | null, listId: string): string | null {
  return userId ? `${PREFIX}${JSON.stringify([userId, organizationId, listId])}` : null;
}

/** Choices kept before keys named their owner could be anyone's, so they are deleted, not moved. */
export function removeUnownedListPrefs() {
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith(UNOWNED_PREFIX)) window.localStorage.removeItem(key);
    }
  } catch {
    // Storage can be blocked; there is then nothing to remove.
  }
}
