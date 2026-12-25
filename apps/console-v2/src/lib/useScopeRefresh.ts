// Starting or ending a support visit changes which organization every read returns.
import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getConsoleAuthClient, navigateToConsoleAuthTarget } from './auth';
import { useIdentity } from './identity';

/** Reloads who the user is, and drops everything read for the previous organization. */
export function useScopeRefresh(): () => Promise<void> {
  const client = useQueryClient();
  const { refreshSession } = useIdentity();
  return useCallback(async () => {
    if (getConsoleAuthClient()) {
      // The menu, registries and lookups are kept for the life of the page, so start a new page.
      navigateToConsoleAuthTarget('/', 'assign');
      return;
    }
    await refreshSession();
    await client.invalidateQueries();
  }, [client, refreshSession]);
}
