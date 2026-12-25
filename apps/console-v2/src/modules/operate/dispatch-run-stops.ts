import { useCallback, useMemo } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import { ui_list_resource_complete, type ListResult } from '@/lib/data-source';
import { qk } from '@/lib/queries';
import type { RouteStopRow } from './dispatch-model';

/** Stops of the given runs only. A tenant can hold thousands of stops, so they are never all read. */
export function useRunStops(runIds: string[], enabled = true) {
  const combine = useCallback(
    (results: Array<UseQueryResult<ListResult<RouteStopRow>>>) => ({
      stops: results.flatMap((result) => result.data?.rows ?? []),
      isLoading: results.some((result) => result.isLoading),
      isFetching: results.some((result) => result.isFetching),
      isLoaded: results.every((result) => result.data !== undefined),
      error: results.find((result) => result.isError)?.error ?? null,
      updatedAt: Math.min(...results.map((result) => result.dataUpdatedAt)),
    }),
    [],
  );
  const queries = useMemo(
    () =>
      runIds.map((runId) => {
        const opts = { filter: { route_run_id: runId } };
        return {
          queryKey: qk.completeList('route_stops', opts),
          queryFn: () => ui_list_resource_complete<RouteStopRow>('route_stops', opts),
          enabled,
        };
      }),
    [enabled, runIds],
  );
  return useQueries({ queries, combine });
}
