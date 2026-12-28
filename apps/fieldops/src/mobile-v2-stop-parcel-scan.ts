// #983: V2 stop parcel scans. The V2 stop screen records camera and
// handheld-scanner scans in the scan ledger through the server's
// `stop_parcel` contract on `record_scan_event_v1`, the same RPC the
// older ScanScreen and the V2 load scan use. The p_scan payload comes
// from the shared outbox builder, so both shells send one shape.
import { buildMobileScanOutboxEntry } from "./mobile-scan-outbox";
import type { MobilePlatform } from "./mobile-shell-policy";
import {
  type MobileScanEntryMode,
  readAcceptedScanTypes,
  resolveAllowedScanInputModes,
} from "./mobile-shell-scan-input";
import {
  refreshMobileV2PodReadback,
  type MobileV2PodReadbackOptions,
} from "./mobile-v2-pod-readback";
import type { MobileV2Pickup } from "./mobile-v2-pickups-screen";
import { taskRouteStopId } from "./mobile-v2-route-departure";
import {
  isMobileV2StopParcelScanReadbackError,
  isMobileV2WriteQueued,
} from "./mobile-v2-rpc-hooks";
import type { MobileV2Task } from "./mobile-v2-tasks-types";

export const MOBILE_V2_STOP_PARCEL_SCAN_TYPE = "stop_parcel";
/** #602: the lookup the `stop_parcel_scan.record` command declares for its reason. */
export const MOBILE_V2_STOP_SCAN_REASON_CATEGORY = "stop_scan_manual_entry_reason";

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

function asPolicy(policyValue: unknown): Record<string, unknown> {
  return policyValue !== null && typeof policyValue === "object" && !Array.isArray(policyValue)
    ? policyValue as Record<string, unknown>
    : {};
}

/**
 * #602: the reason codes scan policy v3 allows for a manual-entry stop scan
 * (`manual_entry.reason_codes`). Empty when manual entry is not enabled.
 */
export function readMobileV2StopScanReasonCodes(policyValue: unknown): string[] {
  const manual = asPolicy(asPolicy(policyValue).manual_entry);
  if (manual.enabled !== true || !Array.isArray(manual.reason_codes)) return [];
  return manual.reason_codes.filter((code): code is string => typeof code === "string" && code.trim().length > 0);
}

/**
 * Input modes the stop scan may use. Empty (scan unavailable) unless the
 * policy is enabled and accepts `stop_parcel`, as in the older ScanScreen.
 * #602: `manual_entry` comes last, when the policy allows it with a reason.
 */
export function resolveMobileV2StopScanModes(
  policyValue: unknown,
  platform: MobilePlatform,
): MobileScanEntryMode[] {
  const policy = asPolicy(policyValue);
  if (policy.enabled !== true) return [];
  if (!readAcceptedScanTypes(policy).includes(MOBILE_V2_STOP_PARCEL_SCAN_TYPE)) return [];
  const modes: MobileScanEntryMode[] = resolveAllowedScanInputModes({ policyValue: policy, platform });
  return readMobileV2StopScanReasonCodes(policy).length > 0 ? [...modes, "manual_entry"] : modes;
}

export interface MobileV2StopScanReason {
  readonly code: string;
  readonly label: string;
}

/**
 * #602: the manual-entry reasons to offer. Rows come from the
 * `stop_scan_manual_entry_reason` lookup in its order, limited to the codes
 * the policy allows (the server rejects any other). The label is the locale
 * catalog text for the code, else the server label.
 */
export function resolveMobileV2StopScanReasons(input: {
  readonly rows: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly allowedCodes: ReadonlyArray<string>;
  readonly catalog: Readonly<Record<string, string>>;
}): MobileV2StopScanReason[] {
  return input.rows
    .filter((row) => input.allowedCodes.includes(row.value))
    .map((row) => ({
      code: row.value,
      label: Object.prototype.hasOwnProperty.call(input.catalog, row.value) ? input.catalog[row.value] : row.label,
    }));
}

/**
 * The single source of the #558 scan rule for the stop's scan tap: an unknown
 * policy is unavailable, a loaded policy with an input mode opens the scan
 * sheet, and a loaded policy with none opens proof capture (#983, #1360).
 */
export function mobileV2StopScanTapTarget(
  modes: ReadonlyArray<MobileScanEntryMode>,
  policyState: "unknown" | "loaded",
): "scan_sheet" | "proof_capture" | "unavailable" {
  if (policyState !== "loaded") return "unavailable";
  return modes.length > 0 ? "scan_sheet" : "proof_capture";
}

function metaText(task: Pick<MobileV2Task, "meta">, key: string): string | null {
  const value = task.meta[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Build the `record_scan_event_v1` args for one stop parcel. Returns null
 * when the stop task lacks the route run, stop, shipment or client the
 * server contract requires, or the device is not registered, or a
 * manual entry has no reason.
 */
export function buildMobileV2StopParcelScanArgs(input: {
  readonly id: string;
  readonly task: Pick<MobileV2Task, "task_id" | "code" | "meta">;
  readonly barcode: string;
  readonly deviceId: string | null;
  readonly opsSessionId: string | null;
  readonly scanInputMode: MobileScanEntryMode;
  readonly scanReasonCode?: string | null;
  readonly capturedAt: string;
}): MobileV2StopParcelScanArgs | null {
  const routeRunId = metaText(input.task, "route_run_id");
  const routeStopId = taskRouteStopId(input.task);
  const shipmentId = metaText(input.task, "shipment_id");
  const clientId = metaText(input.task, "client_id");
  const barcode = input.barcode.trim();
  const deviceId = input.deviceId?.trim() ?? "";
  if (!routeRunId || !routeStopId || !shipmentId || !clientId || !barcode || !deviceId) return null;
  const scanReasonCode = input.scanReasonCode?.trim() || null;
  if (input.scanInputMode === "manual_entry" && scanReasonCode === null) return null;
  const entry = buildMobileScanOutboxEntry({
    id: input.id,
    deviceId,
    scanType: MOBILE_V2_STOP_PARCEL_SCAN_TYPE,
    barcode,
    scanInputMode: input.scanInputMode,
    scanReasonCode,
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
  | { readonly kind: "confirmed"; readonly readbackError?: unknown }
  | { readonly kind: "unconfirmed"; readonly readbackError?: unknown }
  | { readonly kind: "queued" }
  | { readonly kind: "refused"; readonly error: unknown };

/**
 * Record one scan, then read the stop back until the server confirms it.
 * A refused write never refetches, so the stop keeps its previous status.
 * A retryable failure is already in the outbox (`callRpcOrEnqueue`).
 * #1012: when the server accepts the write without a readable `scan_event_id`,
 * refetch the stop to classify the outcome as `confirmed` or `unconfirmed`
 * while preserving the malformed-readback error.
 */
export async function submitMobileV2StopParcelScan(input: {
  readonly args: MobileV2StopParcelScanArgs;
  readonly record: (args: MobileV2StopParcelScanArgs) => Promise<unknown>;
  readonly refetchStop: () => Promise<unknown>;
  /** What the refetched data must show to confirm the scan; the stop detail by default. */
  readonly confirms?: (data: unknown, barcode: string) => boolean;
  readonly isRetryable: (error: unknown) => boolean;
  readonly readbackOptions?: MobileV2PodReadbackOptions;
}): Promise<MobileV2StopParcelScanOutcome> {
  let readbackError: unknown;
  try {
    await input.record(input.args);
  } catch (error) {
    if (isMobileV2StopParcelScanReadbackError(error)) {
      readbackError = error;
    } else {
      return isMobileV2WriteQueued(error) || input.isRetryable(error)
        ? { kind: "queued" }
        : { kind: "refused", error };
    }
  }
  const barcode = String(input.args.p_scan.barcode ?? "");
  const readback = await refreshMobileV2PodReadback(
    [{
      label: "stop",
      refetch: input.refetchStop,
      expect: (data) => (input.confirms ?? mobileV2StopParcelIsScanned)(data, barcode),
    }],
    input.readbackOptions,
  );
  if (readback.ok) {
    return readbackError === undefined ? { kind: "confirmed" } : { kind: "confirmed", readbackError };
  }
  return readbackError === undefined ? { kind: "unconfirmed" } : { kind: "unconfirmed", readbackError };
}

/**
 * #678: a pickup is a route stop on the same `stop_parcel` contract
 * (resolve_fieldops_pickups_v1 counts those scans), so its scan args come
 * from the stop builder with the pickup's ids.
 */
export function mobileV2PickupScanTask(pickup: MobileV2Pickup): Pick<MobileV2Task, "task_id" | "code" | "meta"> {
  return {
    task_id: `pickup:${pickup.id}`,
    code: pickup.wb,
    meta: {
      route_run_id: pickup.routeRunId,
      route_stop_id: pickup.routeStopId,
      shipment_id: pickup.shipmentId,
      client_id: pickup.clientId,
    },
  };
}

function readPickupPicked(data: unknown, pickupId: string): number | null {
  if (!Array.isArray(data)) return null;
  const row = (data as ReadonlyArray<Partial<MobileV2Pickup> | null>).find((entry) => entry?.id === pickupId);
  return typeof row?.picked === "number" ? row.picked : null;
}

export type MobileV2PickupParcelScanOutcome =
  | { readonly kind: "confirmed"; readonly picked: number; readonly readbackError?: unknown }
  | Exclude<MobileV2StopParcelScanOutcome, { readonly kind: "confirmed" }>;

/**
 * #678: record one pickup parcel scan, then read the pickups back. It is
 * confirmed only when the read-back picked count rises above the count shown
 * before the write, and returns that count; the screen keeps none of its own.
 */
export async function submitMobileV2PickupParcelScan(input: {
  readonly args: MobileV2StopParcelScanArgs;
  readonly record: (args: MobileV2StopParcelScanArgs) => Promise<unknown>;
  readonly refetchPickups: () => Promise<unknown>;
  readonly pickup: Pick<MobileV2Pickup, "id" | "picked">;
  readonly isRetryable: (error: unknown) => boolean;
  readonly readbackOptions?: MobileV2PodReadbackOptions;
}): Promise<MobileV2PickupParcelScanOutcome> {
  let picked = input.pickup.picked;
  const outcome = await submitMobileV2StopParcelScan({
    args: input.args,
    record: input.record,
    refetchStop: input.refetchPickups,
    confirms: (data) => {
      const next = readPickupPicked(data, input.pickup.id);
      if (next === null || next <= input.pickup.picked) return false;
      picked = next;
      return true;
    },
    isRetryable: input.isRetryable,
    readbackOptions: input.readbackOptions,
  });
  if (outcome.kind !== "confirmed") return outcome;
  return outcome.readbackError === undefined
    ? { kind: "confirmed", picked }
    : { kind: "confirmed", picked, readbackError: outcome.readbackError };
}
