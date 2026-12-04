// #602: the V2 stop parcel scan's manual-entry path. The driver types the
// parcel code and picks a reason from the stop_scan_manual_entry_reason
// lookup; the write is the same record_scan_event_v1 stop_parcel call as
// #983 with scan_input_mode manual_entry and scan_reason_code. Root Jest
// cannot render the React Native hooks, so this suite drives the pure gate,
// payload builder, reason resolver, orchestrator and RPC functions, and
// checks the screen wiring from source text. Synthetic ids only.
import * as fs from "fs";
import * as path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";
import { buildMobileScanOutboxEntry } from "../../../apps/fieldops/src/mobile-scan-outbox";
import {
  isRetryableRpcError,
  readMobileV2LookupValues,
  recordMobileV2StopParcelScan,
  type MobileV2OutboxHandle,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  buildMobileV2StopParcelScanArgs,
  MOBILE_V2_STOP_SCAN_REASON_CATEGORY,
  mobileV2StopScanTapTarget,
  readMobileV2StopScanReasonCodes,
  resolveMobileV2StopScanModes,
  resolveMobileV2StopScanReasons,
  submitMobileV2StopParcelScan,
} from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const RUN = "00000000-0000-4000-8000-000000000011";
const STOP = "00000000-0000-4000-8000-000000000012";
const SHIPMENT = "00000000-0000-4000-8000-000000000013";
const CLIENT = "00000000-0000-4000-8000-000000000014";

const task = {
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
  code: "TRK-0011",
  action: "open",
  tone: "neutral",
  meta: { route_run_id: RUN, shipment_id: SHIPMENT, client_id: CLIENT },
} as MobileV2Task;

function manualArgs(reason: string | null = "barcode_unreadable") {
  return buildMobileV2StopParcelScanArgs({
    id: "manual-key-1",
    task,
    barcode: " BOX-0011 ",
    deviceId: "device-1",
    opsSessionId: null,
    scanInputMode: "manual_entry",
    scanReasonCode: reason,
    capturedAt: "2026-11-29T12:00:00.000Z",
  });
}

function stopWith(status: string) {
  return { data: { parcels: [{ id: "p1", code: "BOX-0011", status }] }, isError: false };
}

function ctxWith(result: { data: unknown; error: { message: string } | null }, outbox?: MobileV2OutboxHandle) {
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
  return { ctx, supabase, calls };
}

describe("V2 stop scan manual-entry gate", () => {
  const base = { enabled: true, accepted_scan_types: ["stop_parcel"], scan_input_modes: ["camera", "scanner"] };
  const manual = { ...base, manual_entry: { enabled: true, reason_codes: ["scanner_unavailable", "barcode_unreadable"] } };

  test("offers manual entry after the device modes when the policy enables it with reasons", () => {
    expect(resolveMobileV2StopScanModes(manual, "android")).toEqual(["camera", "scanner", "manual_entry"]);
    expect(readMobileV2StopScanReasonCodes(manual)).toEqual(["scanner_unavailable", "barcode_unreadable"]);
  });

  test("opens the scan sheet for manual entry alone", () => {
    const modes = resolveMobileV2StopScanModes({ ...manual, scan_input_modes: [] }, "android");
    expect(modes).toEqual(["manual_entry"]);
    expect(mobileV2StopScanTapTarget(modes, "loaded")).toBe("scan_sheet");
  });

  test.each([
    ["manual entry disabled", { ...base, manual_entry: { enabled: false, reason_codes: ["barcode_unreadable"] } }],
    ["no reason codes", { ...base, manual_entry: { enabled: true, reason_codes: [] } }],
    ["no manual_entry block", base],
  ])("keeps manual entry off when %s", (_label, policy) => {
    expect(resolveMobileV2StopScanModes(policy, "android")).toEqual(["camera", "scanner"]);
    expect(readMobileV2StopScanReasonCodes(policy)).toEqual([]);
  });

  test.each([
    ["stop_parcel not accepted", { ...manual, accepted_scan_types: ["load"] }],
    ["policy disabled", { ...manual, enabled: false }],
  ])("fails closed when %s", (_label, policy) => {
    expect(resolveMobileV2StopScanModes(policy, "android")).toEqual([]);
  });
});

describe("V2 stop scan manual-entry payload", () => {
  test("sends manual_entry with the reason code in the stop_parcel contract", () => {
    const scan = manualArgs()!.p_scan;
    expect(scan).toMatchObject({
      scan_type: "stop_parcel",
      barcode: "BOX-0011",
      route_run_id: RUN,
      route_stop_id: STOP,
      shipment_id: SHIPMENT,
      client_id: CLIENT,
    });
    expect(scan.metadata).toMatchObject({ scan_input_mode: "manual_entry", scan_reason_code: "barcode_unreadable" });
    expect(scan.metadata).not.toHaveProperty("scan_reason_note");
  });

  test.each([null, "  "])("builds nothing for manual entry without a reason (%p)", (reason) => {
    expect(manualArgs(reason)).toBeNull();
  });

  test("the shared outbox builder refuses manual entry without a reason", () => {
    expect(() => buildMobileScanOutboxEntry({
      id: "k",
      deviceId: "device-1",
      scanType: "stop_parcel",
      barcode: "BOX-0011",
      scanInputMode: "manual_entry",
      capturedAt: "2026-11-29T12:00:00.000Z",
    })).toThrow("reason code");
  });
});

describe("V2 stop scan manual-entry write", () => {
  test("a confirmed write sends the manual params and shows scanned only after the readback", async () => {
    const { ctx, calls } = ctxWith({ data: [{ scan_event_id: "scan-event-11", created: true }], error: null });
    const args = manualArgs()!;
    const reads: string[] = [];
    const refetchStop = jest.fn()
      .mockImplementationOnce(async () => { reads.push("pending"); return stopWith("pending"); })
      .mockImplementationOnce(async () => { reads.push("scanned"); return stopWith("scanned"); });
    const outcome = await submitMobileV2StopParcelScan({
      args,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(calls).toEqual([{ schema: "api", name: "record_scan_event_v1", params: { p_scan: args.p_scan } }]);
    expect(reads).toEqual(["pending", "scanned"]);
    expect(outcome).toEqual({ kind: "confirmed" });
  });

  test("a write the stop never reads back stays unconfirmed", async () => {
    const { ctx } = ctxWith({ data: [{ scan_event_id: "scan-event-11", created: true }], error: null });
    const outcome = await submitMobileV2StopParcelScan({
      args: manualArgs()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop: jest.fn().mockResolvedValue(stopWith("pending")),
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(outcome).toEqual({ kind: "unconfirmed" });
  });

  test("a refused write reports refused, queues nothing and reads nothing back", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith(
      { data: null, error: { message: "23514: Select an active manual-entry reason for the stop parcel scan" } },
      { enqueue },
    );
    const refetchStop = jest.fn();
    const outcome = await submitMobileV2StopParcelScan({
      args: manualArgs()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchStop,
      isRetryable: isRetryableRpcError,
    });
    expect(outcome.kind).toBe("refused");
    expect(enqueue).not.toHaveBeenCalled();
    expect(refetchStop).not.toHaveBeenCalled();
  });
});

describe("V2 stop scan manual-entry reasons", () => {
  test("reads the reason lookup through api.list_lookup_values_v1", async () => {
    const { supabase, calls } = ctxWith({
      data: [
        { value: "scanner_unavailable", label: "Scanner unavailable", sort_order: 10 },
        { value: "barcode_unreadable", label: "Barcode unreadable", sort_order: 20 },
        { value: "", label: "blank" },
      ],
      error: null,
    });
    await expect(readMobileV2LookupValues(supabase, MOBILE_V2_STOP_SCAN_REASON_CATEGORY)).resolves.toEqual([
      { value: "scanner_unavailable", label: "Scanner unavailable" },
      { value: "barcode_unreadable", label: "Barcode unreadable" },
    ]);
    expect(calls).toEqual([{
      schema: "api",
      name: "list_lookup_values_v1",
      params: { p_category: "stop_scan_manual_entry_reason" },
    }]);
  });

  test("rejects a malformed lookup payload and surfaces a refused read", async () => {
    await expect(readMobileV2LookupValues(ctxWith({ data: {}, error: null }).supabase, MOBILE_V2_STOP_SCAN_REASON_CATEGORY))
      .rejects.toThrow("malformed payload");
    await expect(readMobileV2LookupValues(
      ctxWith({ data: null, error: { message: "42501: category not allowed for current role" } }).supabase,
      MOBILE_V2_STOP_SCAN_REASON_CATEGORY,
    )).rejects.toThrow("42501");
  });

  const rows = [
    { value: "scanner_unavailable", label: "Scanner unavailable (server)" },
    { value: "label_torn", label: "Label torn (server)" },
    { value: "barcode_unreadable", label: "Barcode unreadable (server)" },
  ];

  test.each(["en", "ar"] as const)("labels reasons from the %s catalog, in lookup order, limited to the policy", (locale: LocaleCode) => {
    const catalog = getStrings(locale).stopScan.reasons;
    expect(resolveMobileV2StopScanReasons({
      rows,
      allowedCodes: ["barcode_unreadable", "scanner_unavailable"],
      catalog,
    })).toEqual([
      { code: "scanner_unavailable", label: catalog.scanner_unavailable },
      { code: "barcode_unreadable", label: catalog.barcode_unreadable },
    ]);
  });

  test.each(["en", "ar"] as const)("falls back to the server label for a code the %s catalog lacks", (locale: LocaleCode) => {
    expect(resolveMobileV2StopScanReasons({
      rows,
      allowedCodes: ["label_torn"],
      catalog: getStrings(locale).stopScan.reasons,
    })).toEqual([{ code: "label_torn", label: "Label torn (server)" }]);
  });

  test("does not treat inherited object keys as catalog text", () => {
    expect(resolveMobileV2StopScanReasons({
      rows: [{ value: "constructor", label: "Server label" }],
      allowedCodes: ["constructor"],
      catalog: getStrings("en").stopScan.reasons,
    })).toEqual([{ code: "constructor", label: "Server label" }]);
  });

  test("keeps the Arabic reason and manual-entry copy distinct from English", () => {
    const en = getStrings("en").stopScan;
    const ar = getStrings("ar").stopScan;
    for (const key of ["modeManual", "manualCodeLabel", "manualReasonLabel", "manualSubmit", "manualRefused", "reasonsUnavailable"] as const) {
      expect(ar[key]).toMatch(/[؀-ۿ]/);
      expect(ar[key]).not.toBe(en[key]);
    }
    for (const code of ["scanner_unavailable", "barcode_unreadable"] as const) {
      expect(ar.reasons[code]).toMatch(/[؀-ۿ]/);
      expect(ar.reasons[code]).not.toBe(en.reasons[code]);
    }
  });
});

describe("V2 stop scan manual-entry wiring", () => {
  const src = (file: string) => fs.readFileSync(path.join(__dirname, "../../../apps/fieldops/src", file), "utf8");
  const screen = src("mobile-v2-preview-screen.tsx");
  const sheet = src("mobile-v2-stop-parcel-scan-sheet.tsx");

  test("the screen reads reasons from the lookup only when the policy offers manual entry", () => {
    expect(screen).toMatch(
      /useFieldopsLookupValues\(MOBILE_V2_STOP_SCAN_REASON_CATEGORY, \{\s*enabled: stopScanModes\.includes\("manual_entry"\),\s*\}\)/,
    );
    expect(screen).toMatch(/allowedCodes: readMobileV2StopScanReasonCodes\(scanPolicyQuery\.data\),\s*catalog: strings\.stopScan\.reasons,/);
    expect(screen).toContain("scanReasonCode: reasonCode ?? null,");
    expect(screen).toContain('text: mode === "manual_entry" ? copy.manualRefused : copy.refused');
  });

  test("the sheet records manual entry with its reason and keeps no parcel status of its own", () => {
    expect(sheet).toMatch(/submit\(manualCode, "manual_entry", reasonCode\)/);
    expect(sheet).toMatch(/disabled=\{props\.busy \|\| reasonCode === null \|\| normalizeScanBarcode\(manualCode\) === ""\}/);
    expect(sheet).toMatch(/accessibilityRole="radio"[\s\S]*accessibilityState=\{\{ checked: active \}\}/);
    expect(sheet).toMatch(/accessibilityLabel=\{copy\.manualCodeLabel\}/);
    expect(sheet).not.toMatch(/status: "scanned"/);
  });
});
