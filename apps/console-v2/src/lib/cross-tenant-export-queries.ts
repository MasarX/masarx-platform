import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as exportsApi from './data-source/cross-tenant-exports';
const KEY = ['platform', 'cross-tenant-exports'] as const;
export function useCrossTenantExportJobs(enabled: boolean) {
  return useQuery({
    queryKey: KEY,
    queryFn: exportsApi.listCrossTenantExportJobs,
    enabled,
    refetchInterval: 10_000,
  });
}
function useExportChange<T>(mutationFn: (input: T) => Promise<exportsApi.CrossTenantExportJob>) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => client.invalidateQueries({ queryKey: KEY }) });
}

export const useEnqueueCrossTenantExport = () => useExportChange(exportsApi.enqueueCrossTenantExport);
export const useCancelCrossTenantExport = () => useExportChange(exportsApi.cancelCrossTenantExport);
