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
export function useEnqueueCrossTenantExport() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: exportsApi.enqueueCrossTenantExport,
    onSuccess: () => client.invalidateQueries({ queryKey: KEY }),
  });
}
export function useCancelCrossTenantExport() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ jobId, reason }: { jobId: string; reason?: string }) =>
      exportsApi.cancelCrossTenantExport(jobId, reason),
    onSuccess: () => client.invalidateQueries({ queryKey: KEY }),
  });
}
