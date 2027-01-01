import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import * as exportsApi from './data-source/cross-tenant-exports';
import { useIdentity } from './identity';

const KEY = ['platform', 'cross-tenant-exports'] as const;

function useExportKey() {
  const { user, currentTenantId, supportSession } = useIdentity();
  const tenant = currentTenantId();
  const session = supportSession?.id ?? null;
  return useMemo(
    () =>
      [
        ...KEY,
        user.id,
        user.organization_id,
        tenant,
        user.access_scope_type,
        user.access_scope_id,
        session,
      ] as const,
    [user.id, user.organization_id, tenant, user.access_scope_type, user.access_scope_id, session],
  );
}

export function useCrossTenantExportJobs(enabled: boolean) {
  const client = useQueryClient();
  const key = useExportKey();
  // Remove the previous observer's data and any pending read, even on a capability-only change.
  useEffect(() => {
    if (!enabled) client.removeQueries({ queryKey: KEY });
    return () => client.removeQueries({ queryKey: key, exact: true, type: 'inactive' });
  }, [client, key, enabled]);
  return useQuery({
    queryKey: key,
    queryFn: exportsApi.listCrossTenantExportJobs,
    enabled,
    gcTime: 0,
    refetchInterval: 10_000,
  });
}
function useExportChange<T>(mutationFn: (input: T) => Promise<exportsApi.CrossTenantExportJob>) {
  const client = useQueryClient();
  const key = useExportKey();
  return useMutation({
    mutationFn,
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: key, exact: true }),
  });
}

export const useEnqueueCrossTenantExport = () => useExportChange(exportsApi.enqueueCrossTenantExport);
export const useCancelCrossTenantExport = () => useExportChange(exportsApi.cancelCrossTenantExport);
