// _people.ts: shows a person's name for a stored user id. The names come from the
// same `users` read the Users screen has, and only for someone who may read it;
// everyone else keeps seeing the id.
import { useCallback, useMemo } from 'react';
import { CAP } from '@/lib/capabilities';
import { useCapability } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';

interface PersonRow extends Record<string, unknown> {
  id: string;
  full_name?: string | null;
}

/** Returns a function that gives the person's name, or null when it is not known. */
export function usePersonName(enabled = true): (userId: unknown) => string | null {
  const canReadUsers = useCapability(CAP.USERS_READ);
  const { data } = useResourceList<PersonRow>('users', undefined, {
    enabled: enabled && canReadUsers,
    retry: false,
  });
  const names = useMemo(
    () => new Map((data?.rows ?? []).map((row) => [String(row.id), row.full_name?.trim() || null])),
    [data],
  );
  return useCallback((userId: unknown) => names.get(String(userId ?? '')) ?? null, [names]);
}
