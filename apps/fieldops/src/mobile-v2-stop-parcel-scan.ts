// #983: V2 stop parcel scans. The V2 stop screen records camera and
// handheld-scanner scans in the scan ledger through the server's
// `stop_parcel` contract on `record_scan_event_v1`, the same RPC the
// older ScanScreen and the V2 load scan use. The p_scan payload comes
// from the shared outbox builder, so both shells send one shape.
import { buildMobileScanOutboxEntry } from "./mobile-scan-outbox";
import type { MobilePlatform } from "./mobile-shell-policy";
import {
  type MobileScanInputMode,
  readAcceptedScanTypes,
  resolveAllowedScanInputModes,
} from "./mobile-shell-scan-input";
import {
  refreshMobileV2PodReadback,
  type MobileV2PodReadbackOptions,
} from "./mobile-v2-pod-readback";
import { taskRouteStopId } from "./mobile-v2-route-departure";
import type { MobileV2Task } from "./mobile-v2-tasks-types";

export const MOBILE_V2_STOP_PARCEL_SCAN_TYPE = "stop_parcel";

export interface MobileV2StopParcelScanArgs {
  readonly p_scan: Record<string, unknown>;
}

/** `scan_policy` settings value; the gate below reads it field by field. */
export function parseMobileV2ScanPolicy(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("scan_policy value must be an object");
  }
  return value as Record<string, unknown>;
}

/**
 * Input modes the stop scan may use. Empty (scan unavailable) unless the
 * policy is enabled and accepts `stop_parcel`, as in the older ScanScreen.
 */
export function resolveMobileV2StopScanModes(
  policyValue: unknown,
  platform: MobilePlatform,
): MobileScanInputMode[] {
  const policy = policyValue !== null && typeof policyValue === "object" && !Array.isArray(policyValue)
    ? policyValue as Record<string, unknown>
    : {};
  if (policy.enabled !== true) return [];
  if (!readAcceptedScanTypes(policy).includes(MOBILE_V2_STOP_PARCEL_SCAN_TYPE)) return [];
  return resolveAllowedScanInputModes({ policyValue: policy, platform });
}

/**
 * Where the stop's scan tap goes: the stop scan sheet when the gate above
 * allows an input mode, otherwise proof capture, as before #983.
 */
export function mobileV2StopScanTapTarget(
  modes: ReadonlyArray<MobileScanInputMode>,
): "scan_sheet" | "proof_capture" {
  return modes.length > 0 ? "scan_sheet" : "proof_capture";
}

function metaText(task: MobileV2Task, key: string): string | null {
  const value = task.meta[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Build the `record_scan_event_v1` args for one stop parcel. Returns null
 * when the stop task lacks the route run, stop, shipment or client the
 * server contract requires, or the device is not registered.
 */
export function buildMobileV2StopParcelScanArgs(input: {
  readonly id: string;
  readonly task: MobileV2Task;
  readonly barcode: string;
  readonly deviceId: string | null;
  readonly opsSessionId: string | null;
  readonly scanInputMode: MobileScanInputMode;
  readonly capturedAt: string;
}): MobileV2StopParcelScanArgs | null {
  const routeRunId = metaText(input.task, "route_run_id");
  const routeStopId = taskRouteStopId(input.task);
  const shipmentId = metaText(input.task, "shipment_id");
  const clientId = metaText(input.task, "client_id");
  const barcode = input.barcode.trim();
  const deviceId = input.deviceId?.trim() ?? "";
  if (!routeRunId || !routeStopId || !shipmentId || !clientId || !barcode || !deviceId) return null;
  const entry = buildMobileScanOutboxEntry({
    id: input.id,
    deviceId,
    scanType: MOBILE_V2_STOP_PARCEL_SCAN_TYPE,
    barcode,
    scanInputMode: input.scanInputMode,
    capturedAt: input.capturedAt,
    activeOpsSessionId: input.opsSessionId,
    scanContext: {
      label: input.task.code,
      taskId: input.task.task_id,
      routeRunId,
      routeStopId,
      shipmentId,
      clientId,
    },
  });
  return { p_scan: entry.args.p_scan as Record<string, unknown> };
}

/** True when the stop-detail readback shows the parcel as scanned. */
export function mobileV2StopParcelIsScanned(data: unknown, barcode: string): boolean {
  const parcels = data !== null && typeof data === "object"
    ? (data as { readonly parcels?: unknown }).parcels
    : null;
  if (!Array.isArray(parcels)) return false;
  return parcels.some((parcel) =>
    parcel !== null && typeof parcel === "object"
    && (parcel as { readonly code?: unknown }).code === barcode
    && (parcel as { readonly status?: unknown }).status === "scanned");
}

export type MobileV2StopParcelScanOutcome =
  | { readonly kind: "confirmed" }
  | { readonly kind: "unconfirmed" }
  | { readonly kind: "queued" }
  | { readonly kind: "refused"; readonly error: unknown };

/**
 * Record one scan, then read the stop back until the server confirms it.
 * A refused write never refetches, so the stop keeps its previous status.
 * A retryable failure is already in the outbox (`callRpcOrEnqueue`).
 */
export async function submitMobileV2StopParcelScan(input: {
  readonly args: MobileV2StopParcelScanArgs;
  readonly record: (args: MobileV2StopParcelScanArgs) => Promise<unknown>;
  readonly refetchStop: () => Promise<unknown>;
  readonly isRetryable: (error: unknown) => boolean;
  readonly readbackOptions?: MobileV2PodReadbackOptions;
}): Promise<MobileV2StopParcelScanOutcome> {
  try {
    await input.record(input.args);
  } catch (error) {
    return input.isRetryable(error) ? { kind: "queued" } : { kind: "refused", error };
  }
  const barcode = String(input.args.p_scan.barcode ?? "");
  const readback = await refreshMobileV2PodReadback(
    [{
      label: "stop",
      refetch: input.refetchStop,
      expect: (data) => mobileV2StopParcelIsScanned(data, barcode),
    }],
    input.readbackOptions,
  );
  return readback.ok ? { kind: "confirmed" } : { kind: "unconfirmed" };
}
