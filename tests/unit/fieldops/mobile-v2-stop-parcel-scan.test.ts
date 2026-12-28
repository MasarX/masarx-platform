// #983: V2 stop parcel scans use the record_scan_event_v1 stop_parcel
// contract through the shared V2 RPC execution point. Root Jest cannot
// render the React Native hooks (React 19 vs 18), so this suite drives the
// pure gate, payload builder, readback check, orchestrator and the RPC
// function the mutation hook wraps. Synthetic ids only.
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  isMobileV2StopParcelScanReadbackError,
  isRetryableRpcError,
  MobileV2StopParcelScanReadbackError,
  recordMobileV2StopParcelScan,
  type MobileV2OutboxHandle,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  buildMobileV2StopParcelScanArgs,
  mobileV2StopParcelIsScanned,
  mobileV2StopScanTapTarget,
  parseMobileV2ScanPolicy,
  resolveMobileV2StopScanModes,
  submitMobileV2StopParcelScan,
} from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const RUN = "00000000-0000-4000-8000-000000000001";
const STOP = "00000000-0000-4000-8000-000000000002";
const SHIPMENT = "00000000-0000-4000-8000-000000000003";
const CLIENT = "00000000-0000-4000-8000-000000000004";
const OPS = "00000000-0000-4000-8000-000000000005";

function task(meta: Record<string, unknown> = {}): MobileV2Task {
  return {
    task_id: `stop:${STOP}`,
    type: "delivery",
    title: "Stop 1",
    sub: null,
    urgency: "now",
    cta: "Open",
    route: "R-1",
    eta_iso: null,
    priority: 1,
    area: null,
    code: "TRK-0001",
    action: "open",
    tone: "neutral",
    meta: { route_run_id: RUN, shipment_id: SHIPMENT, client_id: CLIENT, ...meta },
  } as MobileV2Task;
}

function args(overrides: Partial<Parameters<typeof buildMobileV2StopParcelScanArgs>[0]> = {}) {
  return buildMobileV2StopParcelScanArgs({
    id: "scan-key-1",
    task: task(),
    barcode: " BOX-0001 ",
    deviceId: "device-1",
    opsSessionId: OPS,
    scanInputMode: "scanner",
    capturedAt: "2026-11-29T10:00:00.000Z",
    ...overrides,
  });
}

function stopWith(status: string) {
  return { data: { parcels: [{ id: "p1", code: "BOX-0001", status }] }, isError: false };
}

describe("V2 stop parcel scan policy gate", () => {
  const allowed = { enabled: true, accepted_scan_types: ["load", "stop_parcel"], scan_input_modes: ["camera", "scanner"] };

  test("allows the policy's input modes when stop_parcel is accepted", () => {
    expect(resolveMobileV2StopScanModes(allowed, "android")).toEqual(["camera", "scanner"]);
    expect(resolveMobileV2StopScanModes(allowed, "scanner")).toEqual(["scanner"]);
  });

  test.each([
    ["stop_parcel not accepted", { ...allowed, accepted_scan_types: ["load"] }],
    ["policy disabled", { ...allowed, enabled: false }],
    ["no input modes", { ...allowed, scan_input_modes: [] }],
    ["no policy", null],
  ])("fails closed when %s", (_label, policy) => {
    expect(resolveMobileV2StopScanModes(policy, "android")).toEqual([]);
  });

  test("the stop scan tap opens the scan sheet when the policy allows a stop_parcel mode", () => {
    expect(mobileV2StopScanTapTarget(resolveMobileV2StopScanModes(allowed, "android"), "loaded")).toBe("scan_sheet");
    expect(mobileV2StopScanTapTarget(resolveMobileV2StopScanModes(allowed, "scanner"), "loaded")).toBe("scan_sheet");
  });

  test.each([
    ["stop_parcel not accepted", { ...allowed, accepted_scan_types: ["load"] }],
    ["policy disabled", { ...allowed, enabled: false }],
    ["no input modes", { ...allowed, scan_input_modes: [] }],
  ])("the stop scan tap falls back to proof capture when %s", (_label, policy) => {
    expect(mobileV2StopScanTapTarget(resolveMobileV2StopScanModes(policy, "android"), "loaded")).toBe("proof_capture");
  });

  test("the same empty mode list depends on whether the policy is loaded", () => {
    const modes = resolveMobileV2StopScanModes(null, "android");
    expect(mobileV2StopScanTapTarget(modes, "unknown")).toBe("unavailable");
    expect(mobileV2StopScanTapTarget(modes, "loaded")).toBe("proof_capture");
  });

  test("rejects a non-object policy value", () => {
    expect(() => parseMobileV2ScanPolicy(["stop_parcel"])).toThrow("scan_policy");
    expect(parseMobileV2ScanPolicy(allowed)).toBe(allowed);
  });
});

describe("V2 stop parcel scan payload", () => {
  test("builds the stop_parcel contract with stop, device and ops-session context", () => {
    expect(args()).toEqual({
      p_scan: {
        idempotency_key: "scan-key-1",
        scan_type: "stop_parcel",
        barcode: "BOX-0001",
        device_id: "device-1",
        route_run_id: RUN,
        route_stop_id: STOP,
        shipment_id: SHIPMENT,
        client_id: CLIENT,
        ops_session_id: OPS,
        captured_at: "2026-11-29T10:00:00.000Z",
        metadata: {
          app: "fieldops",
          source: "mobile",
          scan_input_mode: "scanner",
          context: {
            label: "TRK-0001",
            task_id: `stop:${STOP}`,
            resource_id: null,
            route_run_id: RUN,
            route_stop_id: STOP,
            reference: null,
            customer_name: null,
          },
        },
      },
    });
  });

  test.each([
    ["no shipment", { task: task({ shipment_id: null }) }],
    ["no route run", { task: task({ route_run_id: "" }) }],
    ["no device", { deviceId: null }],
    ["blank barcode", { barcode: "  " }],
  ])("returns null with %s", (_label, overrides) => {
    expect(args(overrides)).toBeNull();
  });

  test("reads scanned only from the stop-detail parcel status", () => {
    expect(mobileV2StopParcelIsScanned(stopWith("scanned").data, "BOX-0001")).toBe(true);
    expect(mobileV2StopParcelIsScanned(stopWith("pending").data, "BOX-0001")).toBe(false);
    expect(mobileV2StopParcelIsScanned(stopWith("scanned").data, "BOX-9999")).toBe(false);
    expect(mobileV2StopParcelIsScanned(null, "BOX-0001")).toBe(false);
  });
});

describe("V2 stop parcel scan submit", () => {
  const scanArgs = args()!;

  test("confirms from the stop readback after an allowed write", async () => {
    const record = jest.fn().mockResolvedValue("scan-event-1");
    const refetchStop = jest.fn()
      .mockResolvedValueOnce(stopWith("pending"))
      .mockResolvedValueOnce(stopWith("scanned"));
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs, record, refetchStop, isRetryable: () => false,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(outcome).toEqual({ kind: "confirmed" });
    expect(record).toHaveBeenCalledWith(scanArgs);
    expect(refetchStop).toHaveBeenCalledTimes(2);
  });

  test("reports unconfirmed when the stop never reads the scan back", async () => {
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: jest.fn().mockResolvedValue("scan-event-1"),
      refetchStop: jest.fn().mockResolvedValue(stopWith("pending")),
      isRetryable: () => false,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(outcome).toEqual({ kind: "unconfirmed" });
  });

  test("keeps the previous stop status when the write is refused", async () => {
    const refused = new Error("42501: stop parcel scan requires a matching route stop");
    const refetchStop = jest.fn();
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: jest.fn().mockRejectedValue(refused),
      refetchStop,
      isRetryable: () => false,
    });
    expect(outcome).toEqual({ kind: "refused", error: refused });
    expect(refetchStop).not.toHaveBeenCalled();
  });

  test("reports queued without a readback when the write is retryable", async () => {
    const refetchStop = jest.fn();
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: jest.fn().mockRejectedValue(new Error("Network request failed")),
      refetchStop,
      isRetryable: () => true,
    });
    expect(outcome).toEqual({ kind: "queued" });
    expect(refetchStop).not.toHaveBeenCalled();
  });
});

describe("recordMobileV2StopParcelScan", () => {
  function ctxWith(
    result: { data: unknown; error: { code?: string; message: string } | null },
    outbox?: MobileV2OutboxHandle,
  ) {
    const calls: Array<{ schema: string; name: string; params: unknown }> = [];
    const supabase = {
      rpc: async () => ({ data: null, error: { message: "public schema not used" } }),
      schema: (schema: string) => ({
        rpc: async (name: string, params: unknown) => {
          calls.push({ schema, name, params });
          return result;
        },
      }),
    } as unknown as SupabaseClient;
    const ctx: MobileV2RpcContext = { supabase, activeRole: "driver", outbox };
    return { ctx, calls };
  }

  test("sends p_scan to api.record_scan_event_v1 and returns the scan event id", async () => {
    const { ctx, calls } = ctxWith({ data: [{ scan_event_id: "scan-event-1", created: true }], error: null });
    await expect(recordMobileV2StopParcelScan(ctx, args()!)).resolves.toBe("scan-event-1");
    expect(calls).toEqual([{ schema: "api", name: "record_scan_event_v1", params: { p_scan: args()!.p_scan } }]);
  });

  test("rejects a refused write without queueing it", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: null, error: { code: "42501", message: "42501: permission denied" } }, { enqueue });
    await expect(recordMobileV2StopParcelScan(ctx, args()!)).rejects.toThrow("42501");
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("queues a retryable write with the same p_scan for replay", async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined);
    const { ctx } = ctxWith({ data: null, error: { message: "Network request failed" } }, { enqueue });
    await expect(recordMobileV2StopParcelScan(ctx, args()!)).rejects.toThrow("Network request failed");
    expect(enqueue).toHaveBeenCalledWith({ rpc: "record_scan_event_v1", args: { p_scan: args()!.p_scan } });
  });

  test("rejects a readback without a scan event id as a non-retryable readback error without queueing", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: [{}], error: null }, { enqueue });
    const thrown = await recordMobileV2StopParcelScan(ctx, args()!).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(MobileV2StopParcelScanReadbackError);
    expect(isMobileV2StopParcelScanReadbackError(thrown)).toBe(true);
    expect((thrown as Error).message).toContain("stop parcel scan readback");
    expect(isRetryableRpcError(thrown)).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("#1012: accepted-with-event confirms via stop readback without a readbackError", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: [{ scan_event_id: "scan-event-1", created: true }], error: null }, { enqueue });
    const scanArgs = args()!;
    const refetchStop = jest.fn()
      .mockResolvedValueOnce(stopWith("pending"))
      .mockResolvedValueOnce(stopWith("scanned"));
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(outcome).toEqual({ kind: "confirmed" });
    expect("readbackError" in outcome).toBe(false);
    expect(refetchStop).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test.each([
    ["empty row", [{}]],
    ["blank scan_event_id", [{ scan_event_id: "   " }]],
    ["null payload", null],
  ])("#1012: accepted-with-missing-event (%s) plus refetch-confirmed returns confirmed and preserves readbackError", async (_label, data) => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data, error: null }, { enqueue });
    const scanArgs = args()!;
    const refetchStop = jest.fn()
      .mockResolvedValueOnce(stopWith("pending"))
      .mockResolvedValueOnce(stopWith("scanned"));
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(outcome.kind).toBe("confirmed");
    expect(outcome.kind === "confirmed" && isMobileV2StopParcelScanReadbackError(outcome.readbackError)).toBe(true);
    expect(refetchStop).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("#1012: accepted-with-missing-event plus refetch-not-confirmed returns unconfirmed and preserves readbackError", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: [{}], error: null }, { enqueue });
    const scanArgs = args()!;
    const refetchStop = jest.fn().mockResolvedValue(stopWith("pending"));
    const outcome = await submitMobileV2StopParcelScan({
      args: scanArgs,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.kind === "unconfirmed" && isMobileV2StopParcelScanReadbackError(outcome.readbackError)).toBe(true);
    expect(refetchStop).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("#1012: accepted-with-missing-event when stop refetch errors returns unconfirmed without queueing or claiming refused", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: [{}], error: null }, { enqueue });
    const refetchStop = jest.fn().mockRejectedValue(new Error("stop detail unavailable"));
    const outcome = await submitMobileV2StopParcelScan({
      args: args()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: () => false,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.kind === "unconfirmed" && isMobileV2StopParcelScanReadbackError(outcome.readbackError)).toBe(true);
    expect(refetchStop).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("#1012: explicit server refusal stays refused without refetching even if the error mimics readback text", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith(
      { data: null, error: { code: "42501", message: "mobile_v2_rpc: unexpected stop parcel scan readback" } },
      { enqueue },
    );
    const refetchStop = jest.fn();
    const outcome = await submitMobileV2StopParcelScan({
      args: args()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
    });
    expect(outcome.kind).toBe("refused");
    expect(outcome.kind === "refused" && isMobileV2StopParcelScanReadbackError(outcome.error)).toBe(false);
    expect(refetchStop).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
