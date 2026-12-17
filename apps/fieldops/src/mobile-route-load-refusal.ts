import type { FieldOpsStrings } from "./i18n";
import { formatMobileV2UserError } from "./mobile-display-error";

/** Code record_scan_event_v1 raises when a load scan targets a route that is no longer planned (#2186). */
export const ROUTE_LOAD_NOT_PLANNED = "route_load_not_planned";

const ROUTE_LOAD_NOT_PLANNED_PATTERN = /\broute_load_not_planned\b/;

/** True for the writer's planned-only refusal, given an RPC error object or stored error text. */
export function isRouteLoadNotPlannedError(error: unknown): boolean {
  if (typeof error === "string") return ROUTE_LOAD_NOT_PLANNED_PATTERN.test(error);
  if (error === null || typeof error !== "object") return false;
  const { details, message } = error as { details?: unknown; message?: unknown };
  return details === ROUTE_LOAD_NOT_PLANNED
    || (typeof message === "string" && ROUTE_LOAD_NOT_PLANNED_PATTERN.test(message));
}

/** Toast text for a failed FieldOps V2 route load scan: the localized refusal or the standard localized error. */
export function mobileV2RouteLoadScanFailureMessage(error: unknown, strings: FieldOpsStrings): string {
  if (isRouteLoadNotPlannedError(error)) return strings.actionFeedback.routeLoadClosedDetail;
  return formatMobileV2UserError(error, strings.rpcErrors.routeScanFailed, strings.routeReadAccess.title);
}

/**
 * The outbox stores errors through a redactor that withholds the whole text when it contains
 * characters such as the em dash in RPC failure messages. Replays keep the refusal code by storing
 * it as a plain ASCII error that still carries the RPC code and details.
 */
export function storableRouteLoadRefusal(error: unknown): unknown {
  if (!isRouteLoadNotPlannedError(error)) return error;
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return Object.assign(new Error(ROUTE_LOAD_NOT_PLANNED), {
    stack: ROUTE_LOAD_NOT_PLANNED,
    code: typeof code === "string" ? code : "23514",
    details: ROUTE_LOAD_NOT_PLANNED,
  });
}
