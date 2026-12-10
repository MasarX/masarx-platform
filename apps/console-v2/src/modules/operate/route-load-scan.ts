/** Code record_scan_event_v1 raises when a load scan targets a route that is no longer planned (#2186). */
export const ROUTE_LOAD_NOT_PLANNED = 'route_load_not_planned';

export function isRouteLoadNotPlannedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { message, details } = error as { message?: unknown; details?: unknown };
  return details === ROUTE_LOAD_NOT_PLANNED || message === ROUTE_LOAD_NOT_PLANNED;
}

/** Message key for a failed load scan: the server's planned-only refusal, or the caller's fallback. */
export function routeLoadScanFailureKey(error: unknown, fallbackKey: string): string {
  return isRouteLoadNotPlannedError(error) ? 'dispatch.toast.loadScanRouteNotPlanned' : fallbackKey;
}
