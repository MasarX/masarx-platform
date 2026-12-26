import { getCurrentScope, getCurrentUser } from '@/lib/data-source';
import { savedViewKey } from '@/lib/saved-view-key';

/** Where the seeded test user's saved view of a list is stored. */
export function ownViewKey(viewId: string): string {
  const user = getCurrentUser() as unknown as { id: string; organization_id: string };
  const scope = getCurrentScope() as unknown as { tenant?: { id?: string } };
  const key = savedViewKey(user.id, scope.tenant?.id ?? user.organization_id, viewId);
  if (!key) throw new Error('The seeded user needs an id and an organization');
  return key;
}
