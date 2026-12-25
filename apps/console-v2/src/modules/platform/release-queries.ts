// release-queries.ts: reads and writes of the releases page. They live beside the page, not in lib/queries.ts, so
// only people who open it download them.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '@/lib/api';

/** Published release notes, or every release for platform staff with `manage`. Showing more keeps what is on screen. */
export function useReleases(args: { manage?: boolean; limit: number }) {
  return useQuery({
    queryKey: ['releases', args],
    queryFn: () => api.list_releases_v1(args),
    placeholderData: keepPreviousData,
  });
}
export function useMarkReleasesSeen() {
  return useMutation({ mutationFn: () => api.mark_releases_seen_v1() });
}
export function useSaveRelease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: Record<string, unknown>) => api.save_release_v1(args),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['releases'] }),
  });
}
export function useSetReleaseStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { release_id: string; status: string }) => api.set_release_status_v1(args),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['releases'] }),
  });
}
