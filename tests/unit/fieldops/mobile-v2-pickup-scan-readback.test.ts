/** @jest-environment jsdom */
// #678: the pickup detail records parcel scans through the stop_parcel
// command on record_scan_event_v1 (the #674/#1285 contract) and shows the
// picked count only from the resolve_fieldops_pickups_v1 read-back. Root
// Jest cannot render the preview screen's hooks, so this suite drives the
// shared payload builder, write and read-back functions, renders the pickup
// detail screen on its own, and checks the screen wiring from source text.
// Synthetic ids only.
import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2PickupDetailScreen } from "../../../apps/fieldops/src/mobile-v2-pickup-detail-screen";
import type { MobileV2Pickup } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import {
  isMobileV2StopParcelScanReadbackError,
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

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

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

  test("#1012: an accepted write missing scan_event_id reads pickups back to confirm or report unconfirmed", async () => {
    const enqueue = jest.fn();
    const { ctx } = ctxWith({ data: [{}], error: null }, { enqueue });
    const confirmed = await submitMobileV2PickupParcelScan({
      args: pickupArgs()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchPickups: jest.fn()
        .mockResolvedValueOnce({ data: readPickups(1) })
        .mockResolvedValueOnce({ data: readPickups(2) }),
      pickup,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 3, delayMs: 0 },
    });
    expect(confirmed.kind).toBe("confirmed");
    expect(confirmed.kind === "confirmed" ? confirmed.picked : null).toBe(2);
    expect(confirmed.kind === "confirmed" && isMobileV2StopParcelScanReadbackError(confirmed.readbackError)).toBe(true);

    const unconfirmed = await submitMobileV2PickupParcelScan({
      args: pickupArgs()!,
      record: (a) => recordMobileV2StopParcelScan(ctx, a),
      refetchPickups: jest.fn().mockResolvedValue({ data: readPickups(1) }),
      pickup,
      isRetryable: isRetryableRpcError,
      readbackOptions: { attempts: 2, delayMs: 0 },
    });
    expect(unconfirmed.kind).toBe("unconfirmed");
    expect(unconfirmed.kind === "unconfirmed" && isMobileV2StopParcelScanReadbackError(unconfirmed.readbackError)).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("pickup detail actions", () => {
  const en = getStrings("en").pickupDetail;
  const scanLabel = "Scan next, 2 left";

  afterEach(cleanup);

  function show(props: Partial<React.ComponentProps<typeof MobileV2PickupDetailScreen>>) {
    return render(React.createElement(MobileV2PickupDetailScreen, { theme: MOBILE_V2_THEMES.hivis, pickup, ...props }));
  }
  const notice = (status: "failed" | "pending", onRetry: () => void, retrying = false) => ({ status, onRetry, retrying });
  const isDisabled = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-disabled") === "true";

  test("hides manual entry without the manual-entry policy and shows it with", () => {
    const { unmount } = show({ onScanParcel: () => {} });
    expect(screen.queryByText(en.addManually)).toBeNull();
    unmount();
    const onAddManually = jest.fn();
    show({ onScanParcel: () => {}, onAddManually });
    fireEvent.click(screen.getByRole("button", { name: en.addManually }));
    expect(onAddManually).toHaveBeenCalledTimes(1);
  });

  test("blocks scans during a pending policy load and offers a polite status and Retry", () => {
    const onRetry = jest.fn();
    const { unmount } = show({ scanPolicyNotice: notice("pending", onRetry) });
    expect(isDisabled(scanLabel)).toBe(true);
    expect(screen.getByText(en.scanPolicyUnavailable).getAttribute("aria-live")).toBe("polite");
    fireEvent.click(screen.getByRole("button", { name: en.scanPolicyRetry }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
    show({ scanPolicyNotice: notice("pending", onRetry, true) });
    expect(isDisabled(en.scanPolicyRetry)).toBe(true);
  });

  test("says the scan policy failed, as an assertive status, and Retry refetches it", () => {
    const onRetry = jest.fn();
    show({ scanPolicyNotice: notice("failed", onRetry) });
    expect(isDisabled(scanLabel)).toBe(true);
    expect(screen.getByText(en.scanPolicyFailed).getAttribute("aria-live")).toBe("assertive");
    fireEvent.click(screen.getByRole("button", { name: en.scanPolicyRetry }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("says scanning is not allowed when the loaded policy allows no scan, with no retry", () => {
    show({});
    expect(screen.getByText(en.scanNotAllowed).getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByText(en.scanPolicyRetry)).toBeNull();
    expect(isDisabled(scanLabel)).toBe(true);
  });

  test("shows no reason when the scan policy allows a scan", () => {
    const onScanParcel = jest.fn();
    show({ onScanParcel, scanPolicyNotice: notice("failed", () => {}) });
    fireEvent.click(screen.getByRole("button", { name: scanLabel }));
    expect(onScanParcel).toHaveBeenCalledTimes(1);
    for (const text of [en.scanPolicyRetrying, en.scanPolicyFailed, en.scanNotAllowed, en.scanPolicyRetry]) {
      expect(screen.queryByText(text)).toBeNull();
    }
  });

  test("shows the picked count from the read-back row", () => {
    const { container } = show({ onScanParcel: () => {} });
    expect(container.textContent).toContain("1/3");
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

  test("keeps the last scan policy during an active-role query transition", () => {
    // Role changes are part of the policy query key. A rider must retain the
    // already-resolved tenant policy while the rider-scoped read is pending,
    // otherwise the pickup continuation becomes disabled between role and
    // policy readbacks.
    expect(screen).toMatch(/enabled: isShowcase \|\| roleIsDriver \|\| roleIsLoader \|\| roleIsRider,[\s\S]*?query: \{ placeholderData: \(previous\) => previous \}/);
  });

  test("the pickup write reads back through resolve_fieldops_pickups_v1 and shows its count", () => {
    expect(screen).toMatch(/submitMobileV2PickupParcelScan\(\{\s*args,\s*record: recordStopParcelScanMutation\.mutateAsync,\s*refetchPickups: pickupsRpc\.refetch,/);
    expect(screen).toMatch(/const picked = "picked" in outcome && typeof outcome\.picked === "number" \? outcome\.picked : null;/);
    expect(screen).toMatch(/strings\.pickupDetail\.scanPicked\s*\.replace\("\{picked\}", \(\) => formatMobileV2Number\(picked, ctx\.locale\)\)/);
  });

  test("role selection refreshes pickups when the selected role key is unchanged", () => {
    const roleSwitchStart = screen.indexOf("setActiveRoleMutation.mutate(nextRole");
    const roleSwitchEnd = screen.indexOf("  React.useEffect(() => {", roleSwitchStart);
    expect(roleSwitchStart).toBeGreaterThanOrEqual(0);
    expect(roleSwitchEnd).toBeGreaterThan(roleSwitchStart);
    expect(screen.slice(roleSwitchStart, roleSwitchEnd)).toContain("void pickupsRpc.refetch();");
  });

  test("rider role resolves scan policy so pickup continuation can open the scanner", () => {
    expect(screen).toContain("enabled: isShowcase || roleIsDriver || roleIsLoader || roleIsRider,");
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
