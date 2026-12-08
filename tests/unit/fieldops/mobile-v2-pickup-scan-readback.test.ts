// #678: the pickup detail records parcel scans through the stop_parcel
// command on record_scan_event_v1 (the #674/#1285 contract) and shows the
// picked count only from the resolve_fieldops_pickups_v1 read-back. Root
// Jest cannot render the preview screen's hooks, so this suite drives the
// shared payload builder, write and read-back functions, renders the pickup
// detail screen directly, and checks the screen wiring from source text.
// Synthetic ids only.
import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import type { MobileV2Pickup } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import {
  isRetryableRpcError,
  parsePickupList,
  recordMobileV2StopParcelScan,
  type MobileV2OutboxHandle,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  buildMobileV2StopParcelScanArgs,
  mobileV2PickupScanTask,
  submitMobileV2PickupParcelScan,
} from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const RUN = "00000000-0000-4000-8000-000000000021";
const STOP = "00000000-0000-4000-8000-000000000022";
const SHIPMENT = "00000000-0000-4000-8000-000000000023";
const CLIENT = "00000000-0000-4000-8000-000000000024";

function readPickups(picked: number): ReadonlyArray<MobileV2Pickup> {
  return parsePickupList([{
    task_id: `pickup:${STOP}`,
    type: "pickup",
    title: "PU-0021",
    code: "PU-0021",
    meta: {
      route_stop_id: STOP,
      route_run_id: RUN,
      shipment_id: SHIPMENT,
      client_id: CLIENT,
      expected_qty: 3,
      picked,
      pickup_status: "pending",
    },
  }]);
}

const pickup = readPickups(1)[0]!;

function pickupArgs(mode: "camera" | "manual_entry" = "camera", reason: string | null = null) {
  return buildMobileV2StopParcelScanArgs({
    id: "pickup-key-1",
    task: mobileV2PickupScanTask(pickup),
    barcode: " PU-0021:2 ",
    deviceId: "device-1",
    opsSessionId: null,
    scanInputMode: mode,
    scanReasonCode: reason,
    capturedAt: "2026-12-01T08:00:00.000Z",
  });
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
  return { ctx, calls };
}

describe("pickup parcel scan payload", () => {
  test("sends the pickup stop's ids on the stop_parcel command", () => {
    // origin/main: the pickup read drops client_id and nothing builds pickup scan args.
    expect(pickup.clientId).toBe(CLIENT);
    const scan = pickupArgs()!.p_scan;
    expect(scan).toMatchObject({
      idempotency_key: "pickup-key-1",
      scan_type: "stop_parcel",
      barcode: "PU-0021:2",
      route_run_id: RUN,
      route_stop_id: STOP,
      shipment_id: SHIPMENT,
      client_id: CLIENT,
    });
    expect(scan.metadata).toMatchObject({ scan_input_mode: "camera" });
  });

  test("records a manual entry only with its reason", () => {
    expect(pickupArgs("manual_entry", "barcode_unreadable")!.p_scan.metadata)
      .toMatchObject({ scan_input_mode: "manual_entry", scan_reason_code: "barcode_unreadable" });
    expect(pickupArgs("manual_entry", null)).toBeNull();
  });
});

describe("pickup parcel scan write and read-back", () => {
  test("a confirmed write returns the read-back count", async () => {
    const { ctx, calls } = ctxWith({ data: [{ scan_event_id: "scan-event-21", created: true }], error: null });
    const args = pickupArgs()!;
    const refetchPickups = jest.fn()
      .mockResolvedValueOnce({ data: readPickups(1) })
      .mockResolvedValueOnce({ data: readPickups(2) });
    const outcome = await submitMobileV2PickupParcelScan({
      args,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchPickups,
      pickup,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(calls).toEqual([{ schema: "api", name: "record_scan_event_v1", params: { p_scan: args.p_scan } }]);
    expect(refetchPickups).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ kind: "confirmed", picked: 2 });
  });

  test("keeps no local count: a write the read-back does not count stays unconfirmed", async () => {
    const { ctx } = ctxWith({ data: [{ scan_event_id: "scan-event-21", created: true }], error: null });
    const outcome = await submitMobileV2PickupParcelScan({
      args: pickupArgs()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchPickups: jest.fn().mockResolvedValue({ data: readPickups(1) }),
      pickup,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(outcome).toEqual({ kind: "unconfirmed" });
  });

  test("a refused write reports refused, queues nothing and reads nothing back", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith(
      { data: null, error: { message: "42501: Manual entry is unavailable for this scan under the resolved scan policy" } },
      { enqueue },
    );
    const refetchPickups = jest.fn();
    const outcome = await submitMobileV2PickupParcelScan({
      args: pickupArgs("manual_entry", "barcode_unreadable")!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchPickups,
      pickup,
      isRetryable: isRetryableRpcError,
    });
    expect(outcome.kind).toBe("refused");
    expect(enqueue).not.toHaveBeenCalled();
    expect(refetchPickups).not.toHaveBeenCalled();
  });
});

function createReactNativeMock() {
  const ReactRuntime = require("react") as typeof React;
  const native = (name: string) =>
    function MockNativeComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };
  return {
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: { create: <T>(styles: T): T => styles, hairlineWidth: 1 },
    Text: native("Text"),
    View: native("View"),
  };
}

function createReactNativeSvgMock() {
  const ReactRuntime = require("react") as typeof React;
  const svg = (name: string) =>
    function MockSvgComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };
  return { __esModule: true, default: svg("Svg"), Circle: svg("Circle"), Path: svg("Path"), Rect: svg("Rect") };
}

type NodeProps = {
  readonly children?: React.ReactNode;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
  readonly politeness?: string;
};

function collectNodeProps(node: React.ReactNode): NodeProps[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [];
  if (Array.isArray(node)) return node.flatMap(collectNodeProps);
  if (typeof node === "object" && "props" in node) {
    const props = (node as { readonly props?: NodeProps }).props;
    if (props === undefined) return [];
    const { MobileV2ScanPolicyFeedback } =
      require("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback") as typeof import("../../../apps/fieldops/src/mobile-v2-scan-policy-feedback");
    if (React.isValidElement<Parameters<typeof MobileV2ScanPolicyFeedback>[0]>(node) && node.type === MobileV2ScanPolicyFeedback) {
      return collectNodeProps(MobileV2ScanPolicyFeedback(node.props));
    }
    return [props, ...collectNodeProps(props.children)];
  }
  return [];
}

describe("pickup detail actions", () => {
  const en = getStrings("en").pickupDetail;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock("react-native", createReactNativeMock);
    jest.doMock("../../../apps/fieldops/node_modules/react-native", createReactNativeMock, { virtual: true });
    jest.doMock("react-native-svg", createReactNativeSvgMock);
    try {
      jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), createReactNativeMock);
    } catch {
      // Clean installs may not have an app-local package; the module-name mock covers that path.
    }
  });

  function render(handlers: {
    onScanParcel?: () => void;
    onAddManually?: () => void;
    scanPolicyLoading?: boolean;
    scanPolicyFailed?: boolean;
    retrying?: boolean;
    onRetryScanPolicy?: () => void;
  }) {
    const { MobileV2PickupDetailScreen } =
      require("../../../apps/fieldops/src/mobile-v2-pickup-detail-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-pickup-detail-screen");
    const { scanPolicyLoading, scanPolicyFailed, onRetryScanPolicy, retrying, ...actions } = handlers;
    const scanPolicyNotice = actions.onScanParcel === undefined && (scanPolicyLoading || scanPolicyFailed)
      ? {
          status: scanPolicyFailed ? "failed" as const : "pending" as const,
          onRetry: onRetryScanPolicy ?? (() => {}),
          retrying: retrying === true,
        }
      : undefined;
    return collectNodeProps(MobileV2PickupDetailScreen({ theme: MOBILE_V2_THEMES.hivis, pickup, scanPolicyNotice, ...actions }));
  }

  test("hides Add manually without the manual-entry policy and shows it with", () => {
    // origin/main always renders the Add manually chip.
    expect(render({ onScanParcel: () => {} }).some((n) => n.children === en.addManually)).toBe(false);
    const onAddManually = jest.fn();
    const chip = render({ onScanParcel: () => {}, onAddManually })
      .find((n) => n.onPress === onAddManually);
    expect(chip).toBeDefined();
  });

  test("disables the scan button when the scan policy offers no scan", () => {
    // origin/main leaves the scan button enabled with no scan path.
    const button = render({}).find((n) => n.children === en.scanParcelBarcode);
    expect(button?.disabled).toBe(true);
  });

  // 7da15c7 has none of these catalog keys and renders no reason, so each test below fails there.
  const reasonTexts = () => [en.scanPolicyRetrying, en.scanPolicyFailed, en.scanNotAllowed, en.scanPolicyRetry];
  const textNode = (nodes: NodeProps[], text: string) => nodes.find((n) => n.children === text);

  test("blocks scans during a pending policy load and offers a polite status and Retry", () => {
    expect(reasonTexts().every((text) => typeof text === "string" && text.length > 0)).toBe(true);
    const onRetryScanPolicy = jest.fn();
    const nodes = render({ scanPolicyLoading: true, onRetryScanPolicy });
    expect(textNode(nodes, en.scanParcelBarcode)?.disabled).toBe(true);
    expect(textNode(nodes, "Scan settings unavailable")?.politeness).toBe("polite");
    const retry = textNode(nodes, "Retry");
    expect(retry?.disabled).not.toBe(true);
    retry?.onPress?.();
    expect(onRetryScanPolicy).toHaveBeenCalledTimes(1);
    const waiting = render({ scanPolicyLoading: true, retrying: true, onRetryScanPolicy });
    expect(textNode(waiting, "Retry")?.disabled).toBe(true);
  });

  test("says the scan policy failed, as an assertive status, and Retry refetches it", () => {
    const onRetryScanPolicy = jest.fn();
    const nodes = render({ scanPolicyFailed: true, onRetryScanPolicy });
    expect(textNode(nodes, en.scanParcelBarcode)?.disabled).toBe(true);
    expect(textNode(nodes, en.scanPolicyFailed)?.politeness).toBe("assertive");
    const retry = textNode(nodes, en.scanPolicyRetry);
    expect(retry?.disabled).not.toBe(true);
    retry?.onPress?.();
    expect(onRetryScanPolicy).toHaveBeenCalledTimes(1);
  });

  test("says scanning is not allowed when the loaded policy allows no scan, with no retry", () => {
    const nodes = render({ onRetryScanPolicy: () => {} });
    expect(textNode(nodes, en.scanNotAllowed)?.politeness).toBe("polite");
    expect(textNode(nodes, en.scanPolicyRetry)).toBeUndefined();
    // 7da15c7 leaves "Continue scanning" enabled with no scan path.
    expect(textNode(nodes, en.continueScanningOther.replace("{n}", "2"))?.disabled).toBe(true);
  });

  test("shows no reason when the scan policy allows a scan", () => {
    expect(reasonTexts().every((text) => typeof text === "string" && text.length > 0)).toBe(true);
    const nodes = render({ onScanParcel: () => {}, scanPolicyFailed: true, onRetryScanPolicy: () => {} });
    expect(textNode(nodes, en.scanParcelBarcode)?.disabled).toBe(false);
    for (const text of reasonTexts()) expect(textNode(nodes, text)).toBeUndefined();
  });

  test("shows the picked count from the read-back row", () => {
    const nodes = render({ onScanParcel: () => {} });
    expect(nodes.some((n) => n.children === en.pickedOfExpected.replace("{picked}", "1").replace("{expected}", "3")))
      .toBe(true);
  });
});

describe("pickup scan wiring", () => {
  const screen = fs.readFileSync(path.join(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");

  test("the screen keeps no local picked count", () => {
    // origin/main: pickupPickedBoost and incPicked add 1 on each tap with no server write.
    expect(screen).not.toMatch(/pickupPickedBoost|incPicked/);
  });

  test("scan and manual add open the scan sheet for the pickup; manual add needs the policy", () => {
    expect(screen).toMatch(/onAddManually=\{stopScanModes\.includes\("manual_entry"\) \? \(\) => \{[^}]*setStopScanPickup\(\{ id: p\.id, mode: "manual_entry" \}\);\s*setStopScanSheetOpen\(true\);/);
    expect(screen).toMatch(/onScanParcel=\{stopScanTarget === "scan_sheet" \? \(\) => \{\s*setStopScanStatus\(null\);\s*setStopScanPickup\(\{ id: p\.id \}\);\s*setStopScanSheetOpen\(true\);\s*\} : undefined\}/);
  });

  test("the pickup screen gets the scan policy state and its refetch", () => {
    // 7da15c7 passes neither, so a failed policy load has no Retry.
    const feedback = fs.readFileSync(path.join(__dirname, "../../../apps/fieldops/src/mobile-v2-scan-policy-feedback.tsx"), "utf8");
    expect(screen).toMatch(/useMobileV2ScanPolicyControls\(scanPolicyQuery, stopScanPlatform, online, scanPolicyScope\);/);
    expect(screen).toMatch(/scanPolicyNotice=\{scanPolicyNotice\}\s*onAddManually=/);
    expect(feedback).toMatch(/query\.refetch\(\{ cancelRefetch: false \}\)/);
    expect(feedback).toMatch(/onPress=\{notice\.onRetry\} disabled=\{notice\.retrying\}/);
  });

  test("the pickup write reads back through resolve_fieldops_pickups_v1 and shows its count", () => {
    expect(screen).toMatch(/submitMobileV2PickupParcelScan\(\{\s*args,\s*record: recordStopParcelScanMutation\.mutateAsync,\s*refetchPickups: pickupsRpc\.refetch,/);
    expect(screen).toMatch(/const picked = "picked" in outcome && typeof outcome\.picked === "number" \? outcome\.picked : null;/);
    expect(screen).toMatch(/strings\.pickupDetail\.scanPicked\s*\.replace\("\{picked\}", \(\) => formatMobileV2Number\(picked, ctx\.locale\)\)/);
  });
});

describe("pickup scan copy", () => {
  test("has Arabic for the new pickup scan text", () => {
    const en = getStrings("en").pickupDetail;
    const ar = getStrings("ar").pickupDetail;
    for (const key of ["scanPicked", "scanNotCounted", "scanPolicyRetrying", "scanPolicyFailed", "scanPolicyRetry", "scanNotAllowed"] as const) {
      expect(ar[key]).toMatch(/[؀-ۿ]/);
      expect(ar[key]).not.toBe(en[key]);
    }
    expect(ar.scanPicked).toContain("{picked}");
    expect(ar.scanPicked).toContain("{expected}");
  });
});
