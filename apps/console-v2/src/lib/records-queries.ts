// records-queries.ts: hooks for the All records pages. Lists share the `['list', resource]` prefix, so a
// change here also refreshes the screen that owns the resource, and the other way round.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as records from './data-source/records';
import type { ResourceRow } from './data-source/shared';
import { qk } from './queries';

export { exportRecords } from './data-source/records';
export type * from './data-source/records';

export function useRecords(resource: string, query: records.RecordQuery, enabled = true) {
  return useQuery({
    queryKey: [...qk.list(resource), 'records', query] as const,
    queryFn: () => records.listRecords(resource, query),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useRecord(resource: string, id: string) {
  return useQuery({
    queryKey: [...qk.list(resource), 'record', id] as const,
    queryFn: () => records.getRecord(resource, id),
  });
}

export function useFilterOperators() {
  return useQuery({
    queryKey: ['filter_operators'],
    queryFn: records.listFilterOperators,
    staleTime: Infinity,
  });
}

export function useFilterValues(resource: string, filterKey: string | undefined, query: string) {
  return useQuery({
    queryKey: ['filter_values', resource, filterKey, query] as const,
    queryFn: () => records.listFilterValues(resource, filterKey!, query),
    enabled: Boolean(filterKey),
  });
}

export function useSharedViews(resource: string, enabled: boolean) {
  return useQuery({
    queryKey: ['shared_views', resource] as const,
    queryFn: () => records.listSharedViews(resource),
    enabled,
  });
}

export function useRelatedResources(resource: string) {
  return useQuery({
    queryKey: ['related_resources', resource] as const,
    queryFn: () => records.listRelatedResources(resource),
  });
}

export function useSaveRecord(resource: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: ResourceRow }) =>
      records.saveRecord(resource, id, patch),
    onSettled: (_data, _error, { id }) =>
      Promise.all([
        client.invalidateQueries({ queryKey: qk.list(resource) }),
        client.invalidateQueries({ queryKey: qk.resource(resource, id) }),
      ]),
  });
}

export function useReorderRecords(resource: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => records.reorderRecords(resource, ids),
    onSettled: () => client.invalidateQueries({ queryKey: qk.list(resource) }),
  });
}
