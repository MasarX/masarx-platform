/** @jest-environment jsdom */
// The live shell opens every hub and loader screen from the loader home, the
// sorting screen and trip detail, and sends each control to its own function.
import { dirname } from "node:path";
import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { MobileV2NativeShellProps } from "../../../apps/fieldops/src/mobile-v2-preview-screen";
import type { MobileV2OutboxDrainBundle } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import type { ScreenShellProps } from "../../../apps/fieldops/src/mobile-v2-shell";
import { resolveMobileV2ActiveTabOrDefault } from "../../../apps/fieldops/src/mobile-v2-tab-routing";

jest.mock("react-native", () => jest.requireActual("react-native-web"));

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const ORG = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-000000000002";
const DECISION = { ok: true, decision_log_id: "00000000-0000-4000-8000-000000000003" };

const quickActions = ["loader-scan", "loader-manifest", "bay-board", "inbound", "hold", "sync"]
  .map((id) => ({ id, icon: "scan", label: id, sub: "" }));

const trip = {
  id: "trip-1", leg: "Hub One → Hub Two", stage: "loading", driver: "Driver One",
  origin: { id: "hub-1", name: "Hub One" }, dest: { id: "hub-2", name: "Hub Two" },
  distance: 10, etaMin: 30, manifest: [], sealNo: null, vehicle: "TR-1", plannedDepart: "08:00", plannedArrive: "12:00",
  totalParcels: 2, scanned: 1,
};

function answers(): Record<string, unknown> {
  return {
    ui_navigation_v1: { sections: [{ id: "operations", label: "Operations", items:
      ["loader-today", "sortation", "trips", "tasks"].map((path) => ({
        id: `mobile-${path}`, href: `/mobile/${path}`, label: `Go ${path}`, capability: "tasks.read",
      })) }] },
    resolve_fieldops_active_role_v1: { active_role: "loader", assigned_roles: ["loader"] },
    resolve_fieldops_tasks_v1: [],
    resolve_fieldops_tasks_v2: [],
    resolve_fieldops_trips_v1: [trip],
    resolve_fieldops_loader_today_v1: {
      greeting_name: "Loader One", active_ops_session_id: "session-1", wave_label: null, bay: "A", route_label: null, cut_off: null,
      cold_chain_count: 0, live_routes: 1, total_parcels: 3, scanned_parcels: 1, drivers_waiting: 0,
      quick_actions: quickActions, drivers: [],
    },
    resolve_fieldops_sortation_v1: {
      inducted: 2, throughput_per_hour: 1, minutes_elapsed: 5, recent: [],
      bays: [
        { id: "A", label: "Bay A", routeId: null, transfer: false, exception: false, count: 0, capacity: 1, capacityKnown: false, driver: null, status: "free", loadedPct: 0 },
        { id: "B", label: "Bay B", routeId: "RT-1", transfer: false, exception: false, count: 2, capacity: 10, capacityKnown: true, driver: "Driver One", status: "loading", loadedPct: 50 },
        { id: "M", label: "Bay M", routeId: null, transfer: false, exception: false, count: 0, capacity: 1, capacityKnown: false, driver: null, status: "maint", loadedPct: 0 },
      ],
    },
    resolve_fieldops_bay_detail_v1: { bay: "B", count: 2, parcels: [
      { id: "ind-1", parcel: "PCL-1", dest: "Olaya", age_seconds: 20 },
      { id: "ind-2", parcel: "PCL-2", dest: "Malaz", age_seconds: 180 },
    ] },
    resolve_fieldops_loader_manifest_v1: { routes: 1, parcels: [
      { route_run_id: "run-1", route: "RT-1", route_stop_id: "stop-1", stop: 1, shipment_box_id: "box-1", barcode: "PCL-1", weight_kg: 1.5, cold_chain: true, status: "scanned" },
      { route_run_id: "run-1", route: "RT-1", route_stop_id: "stop-2", stop: 2, shipment_box_id: "box-2", barcode: "PCL-2", weight_kg: null, cold_chain: null, status: "pending" },
    ] },
    resolve_fieldops_inbound_dock_v1: { hub: "Riyadh North", trucks: [
      { id: "truck-1", code: "TRIP-ARRIVED", origin: "Jeddah", vehicle: "TR-9", driver: null, stage: "arrived", seal_no: "S-1", eta_min: null, planned_arrive: null, expected: 5, received: 0 },
      { id: "truck-2", code: "TRIP-OPEN", origin: null, vehicle: null, driver: null, stage: "gate-out", seal_no: null, eta_min: null, planned_arrive: null, expected: 5, received: 3 },
      { id: "truck-3", code: "TRIP-ROAD", origin: null, vehicle: null, driver: null, stage: "in-transit", seal_no: null, eta_min: 20, planned_arrive: "13:15", expected: 5, received: null },
    ] },
    resolve_fieldops_loader_day_count_v1: { rows: [
      { id: "received", count: 5, expected: 5 }, { id: "loaded", count: 1, expected: 3 }, { id: "missing", count: 0, expected: 0 },
    ] },
    ui_route_run_execution_manifest_v1: { route_run_id: "trip-1", load_manifest: { can_record_actions: true, last_discrepancy: null, parcels: [
      { route_stop_id: "stop-9", shipment_box_id: "box-9", barcode: "PCL-9", status: "pending" },
      { route_stop_id: "stop-9", shipment_box_id: "box-8", barcode: "PCL-8", status: "scanned" },
    ] } },
    seal_fieldops_bay_v1: { ...DECISION, state: "sealed", bay: "B", parcels: 2 },
    move_fieldops_bay_parcels_v1: { ...DECISION, state: "moved", target_bay: "A", parcels: 1 },
    mark_fieldops_load_parcel_v1: { ...DECISION, state: "missing" },
    submit_fieldops_loader_day_count_v1: { ...DECISION, state: "with_variances", differences: 1 },
    ui_record_route_load_action_v1: { event_id: "event-1" },
  };
}

const mockedSpecifiers: string[] = [];
beforeAll(() => {
  const paths = [dirname(require.resolve(previewModule))];
  const mockModule = (specifier: string, factory: () => unknown) => {
    const resolved = new Set<string>();
    for (const from of [paths, undefined]) {
      try { resolved.add(require.resolve(specifier, from ? { paths: from } : undefined)); } catch { /* not installed at this root */ }
    }
    if (resolved.size === 0) jest.doMock(specifier, factory, { virtual: true });
    for (const path of resolved.size > 0 ? resolved : [specifier]) {
      if (resolved.size > 0) jest.doMock(path, factory);
      mockedSpecifiers.push(path);
    }
  };
  jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  try {
    const native = require.resolve("react-native", { paths });
    if (native !== require.resolve("react-native")) {
      jest.doMock(native, () => jest.requireActual("react-native-web"));
      mockedSpecifiers.push(native);
    }
  } catch { /* covered by the top-level mock */ }
  mockModule("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [{ granted: false }, jest.fn()] }));
  mockModule("react-native-svg", () => {
    const Shape = () => null;
    return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
  });
  mockModule("expo-device", () => ({ isDevice: false }));
  mockModule("expo-location", () => ({
    Accuracy: { Balanced: 3 },
    getForegroundPermissionsAsync: jest.fn(async () => ({ status: "denied" })),
    requestForegroundPermissionsAsync: jest.fn(async () => ({ status: "denied" })),
    getCurrentPositionAsync: jest.fn(async () => null),
    getLastKnownPositionAsync: jest.fn(async () => null),
  }));
  mockModule("expo-status-bar", () => ({ StatusBar: () => null }));
  mockModule("expo-constants", () => ({ __esModule: true, default: {} }));
  mockModule("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
    randomUUID: () => "00000000-0000-4000-8000-000000000009",
  }));
  mockModule("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  mockModule("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-shell", () => ({
    ...jest.requireActual("../../../apps/fieldops/src/mobile-v2-shell"),
    ScreenShell: ({ children, title, sub, onBack, onMenu, toast }: ScreenShellProps) => (
      <>
        <h1>{title}</h1>
        <p data-testid="sub">{sub}</p>
        {onBack ? <button type="button" onClick={onBack}>Shell back</button> : null}
        {onMenu ? <button type="button" onClick={onMenu}>Open menu</button> : null}
        {children}
        <p role="status">{toast?.message}</p>
      </>
    ),
  }));
});
afterAll(() => { for (const specifier of mockedSpecifiers) jest.dontMock(specifier); });

type Call = readonly [string, Record<string, unknown>];
let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

async function mount(overrides: Record<string, unknown | ((params: Record<string, unknown>) => unknown)> = {}) {
  const { MobileV2NativeShell } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const data = { ...answers(), ...overrides };
  const calls: Call[] = [];
  const rpc = async (name: string, params: Record<string, unknown> = {}) => {
    calls.push([name, params]);
    const value = data[name];
    if (typeof value === "function") return (value as (p: Record<string, unknown>) => unknown)(params);
    return { data: value ?? null, error: null };
  };
  const enqueue = jest.fn(async () => undefined);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = {
    supabase: { rpc, schema: () => ({ rpc }) },
    queryClient,
    localStores: { outboxStore: { clear: jest.fn() }, cacheStore: { clear: jest.fn() }, appQueryClient: queryClient },
    outbox: { enqueue, sync: jest.fn(async () => ({ attempted: 0, succeeded: 0, failed: 0, dead: 0 })), countPending: async () => 0, list: async () => [] } as MobileV2OutboxDrainBundle,
    timeZone: "UTC",
    activeRole: "loader",
    policyContext: { user_id: USER, organization_id: ORG },
  } as unknown as MobileV2NativeShellProps;
  const view = render(<MobileV2NativeShell {...props} />);
  cleanup = () => { view.unmount(); queryClient.clear(); };
  const sent = (name: string) => calls.filter(([called]) => called === name).map(([, params]) => params);
  await openTab("loader-today");
  return { sent, enqueue };
}

const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const title = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
async function openTab(path: string) {
  await press("Open menu");
  fireEvent.click(await screen.findByRole("link", { name: `Go ${path}` }));
}

test("each quick action opens its own screen and back returns to the loader home", async () => {
  const { sent } = await mount();
  for (const [tile, heading, read] of [
    [/^Load list/, "Load list", "resolve_fieldops_loader_manifest_v1"],
    [/^Bays/, "Bays", "resolve_fieldops_sortation_v1"],
    [/^Arrivals/, "Arrivals", "resolve_fieldops_inbound_dock_v1"],
  ] as const) {
    await press(tile);
    await title(heading);
    await waitFor(() => expect(sent(read).length).toBeGreaterThan(0));
    await press("Shell back");
    await title(/Loader One/);
  }
});

test("hub tabs stay open under the tab that leads to them", () => {
  const loader = [{ id: "mobile-loader-today", defaultHome: true }, { id: "mobile-sortation" }];
  for (const id of ["mobile-bay-board", "mobile-bay-detail", "mobile-loader-manifest", "mobile-inbound-dock", "mobile-receiving", "mobile-receiving-scan"]) {
    expect(resolveMobileV2ActiveTabOrDefault(id, loader)).toBe(id);
    expect(resolveMobileV2ActiveTabOrDefault(id, [{ id: "mobile-today" }])).toBe("mobile-today");
  }
  expect(resolveMobileV2ActiveTabOrDefault("mobile-manifest-detail", [{ id: "mobile-trips" }])).toBe("mobile-manifest-detail");
});

test("a scan started from a bay goes into that bay, and back returns to it", async () => {
  const { sent } = await mount({
    induct_fieldops_parcel_v1: { ...DECISION, state: "inducted", bay: "B" },
  });
  await press(/^Bays/);
  await press(/Open bay B/);
  await title(/^Bay B/);
  expect(await screen.findByText("PCL-1")).toBeTruthy();
  expect(screen.getByText("3 min")).toBeTruthy();
  await press("Scan into bay B");
  expect((await screen.findAllByText(/Bay B/)).length).toBeGreaterThan(0);
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: "PCL-77" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("PCL-77");
  await press("Save 1 scan");
  await waitFor(() => expect(sent("induct_fieldops_parcel_v1")).toHaveLength(1));
  expect(sent("induct_fieldops_parcel_v1")[0]).toMatchObject({ p_bay: "B", p_tracking_number: "PCL-77" });
  await press("Shell back");
  await title(/^Bay B/);
});

test("sealing a bay asks first and keeps the same key when the answer was lost", async () => {
  let lost = true;
  const { sent, enqueue } = await mount({
    seal_fieldops_bay_v1: () => {
      if (lost) { lost = false; throw new TypeError("Network request failed"); }
      return { data: { ...DECISION, state: "sealed" }, error: null };
    },
  });
  await press(/^Bays/);
  await press(/Open bay B/);
  await press("Close and seal bay B");
  expect(sent("seal_fieldops_bay_v1")).toHaveLength(0);
  expect(await screen.findByText(/This cannot be undone/)).toBeTruthy();
  await press("Close and seal bay");
  await screen.findByText("Nothing was saved. Try again.");
  await press("Close and seal bay");
  await screen.findByText("Bay B is closed and sealed");
  const [first, second] = sent("seal_fieldops_bay_v1");
  expect(first).toMatchObject({ p_bay: "B" });
  expect(first!.p_idempotency_key).toBeTruthy();
  expect(second).toEqual(first);
  expect(enqueue).not.toHaveBeenCalled();
});

test("parcels move only to another open bay, and a stale bay is reported", async () => {
  const { sent } = await mount({
    move_fieldops_bay_parcels_v1: () => ({ data: null, error: { code: "P0001", message: "bay changed" } }),
  });
  await press(/^Bays/);
  await press(/Open bay B/);
  await press("Move parcels to another bay");
  expect(screen.queryByRole("button", { name: /Move to Bay M/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Move to Bay B/ })).toBeNull();
  fireEvent.click(await screen.findByLabelText("Choose parcel PCL-1"));
  fireEvent.click(await screen.findByLabelText("Move to Bay A"));
  await press("Move the chosen parcels");
  await screen.findByText("This changed while you were working. Check the list and try again.");
  expect(sent("move_fieldops_bay_parcels_v1")).toEqual([
    { p_induction_ids: ["ind-1"], p_target_bay: "A", p_idempotency_key: expect.any(String) },
  ]);
});

test("the load list marks a parcel missing and opens the scanner for loading", async () => {
  const { sent } = await mount();
  await press(/^Load list/);
  expect(await screen.findByText("Stop 2")).toBeTruthy();
  await press("Stop 1, show parcels");
  expect(await screen.findByText("PCL-1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark PCL-1 missing" })).toBeNull();
  await press("Mark PCL-2 missing");
  await waitFor(() => expect(sent("mark_fieldops_load_parcel_v1")).toEqual([{
    p_route_stop_id: "stop-2", p_shipment_box_id: "box-2", p_action: "mark_missing", p_note: null, p_idempotency_key: expect.any(String),
  }]));
  await waitFor(() => expect(sent("resolve_fieldops_loader_manifest_v1").length).toBe(2));
  await press("Scan next, 1 left");
  await title("Scan");
  await press("Shell back");
  await title("Load list");
});

test("a truck without a parcel list checks its seal, then finishes with the server's counts", async () => {
  const steps = [
    { ...DECISION, state: "seal-mismatch" },
    { ...DECISION, state: "gate-out" },
    { ...DECISION, state: "reconciled", expected: 5, received: 3, missing: 2 },
  ];
  const dock = answers().resolve_fieldops_inbound_dock_v1 as { hub: string; trucks: { received: number | null }[] };
  const { sent } = await mount({
    receive_fieldops_inbound_trip_v1: () => ({ data: steps.shift(), error: null }),
    resolve_fieldops_inbound_dock_v1: { ...dock, trucks: dock.trucks.map((truck) => ({ ...truck, received: null })) },
  });
  await press(/^Arrivals/);
  expect(await screen.findByText("TRIP-ROAD")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /TRIP-ROAD/ })).toBeNull();
  await press(/TRIP-ARRIVED/);
  const seal = await screen.findByLabelText("Seal number on the truck");
  expect((await screen.findByRole("button", { name: "Check seal and receive" })).getAttribute("aria-disabled")).toBe("true");
  fireEvent.change(seal, { target: { value: "S-2" } });
  await press("Check seal and receive");
  await screen.findByText(/This is not the seal number recorded/);
  fireEvent.change(seal, { target: { value: "S-1" } });
  await press("Check seal and receive");
  await screen.findByText(/Seal recorded/);
  await press(/TRIP-OPEN/);
  await press("Finish receiving this truck");
  await screen.findByText("TRIP-OPEN received. Missing: 2");
  expect(sent("receive_fieldops_inbound_trip_v1").map((p) => [p.p_trip_id, p.p_step, p.p_seal_no])).toEqual([
    ["truck-1", "check-seal", "S-2"], ["truck-1", "check-seal", "S-1"], ["truck-2", "close", null],
  ]);
});

test("a truck with a parcel list opens the receiving scanner, from the dock and after its seal check", async () => {
  const detail = (p: Record<string, unknown>) => ({ error: null, data: {
    type: "trip", id: p.p_source_id, code: "TRIP-LIST", stage: "open",
    pieces: [{ id: "box-1", barcode: "PCL-1", tracking: "SHP-1", box_number: 1, box_total: 1, cold_chain: false, received: false, received_at: null, undo_key: null }],
  } });
  const { sent } = await mount({
    resolve_fieldops_receiving_detail_v1: detail,
    receive_fieldops_inbound_trip_v1: { ...DECISION, state: "gate-out" },
  });
  await press(/^Arrivals/);
  await press(/TRIP-OPEN/);
  await title("TRIP-OPEN");
  await screen.findByText("PCL-1");
  await press("Shell back");
  await title("Arrivals");
  await press(/TRIP-ARRIVED/);
  fireEvent.change(await screen.findByLabelText("Seal number on the truck"), { target: { value: "S-1" } });
  await press("Check seal and receive");
  await title("TRIP-ARRIVED");
  await screen.findByText("Seal recorded. Scan each parcel as you unload it.");
  expect(sent("resolve_fieldops_receiving_detail_v1").map((p) => p.p_source_id)).toEqual(expect.arrayContaining(["truck-1", "truck-2"]));
  expect(sent("receive_fieldops_inbound_trip_v1").map((p) => p.p_step)).toEqual(["check-seal"]);
});

test("the loader home opens unload and receive", async () => {
  const { sent } = await mount({ resolve_fieldops_receiving_v1: { hub: "Riyadh North", sources: [] } });
  await press(/^Unload and receive/);
  await title("Unload and receive");
  await screen.findByText("Nothing to receive");
  expect(sent("resolve_fieldops_receiving_v1")).toHaveLength(1);
  await press("Shell back");
  await title(/Loader One/);
});

test("the day count shows the server's numbers and sends them", async () => {
  const { sent } = await mount();
  await press(/^End of day/);
  const row = await screen.findByText("Loaded out");
  expect(row).toBeTruthy();
  expect(screen.getByText("1 difference")).toBeTruthy();
  await press("Send end of day count");
  await screen.findByText("Count sent. Differences: 1");
  expect(sent("submit_fieldops_loader_day_count_v1")).toEqual([{ p_idempotency_key: expect.any(String) }]);
});

test("someone without a warehouse is told so instead of seeing sample data", async () => {
  await mount({ resolve_fieldops_loader_manifest_v1: () => ({ data: null, error: { code: "42501", message: "denied" } }) });
  await press(/^Load list/);
  await screen.findByText("Only a loader working at this warehouse can do this.");
  expect(screen.queryByText("P-22841")).toBeNull();
});

test("trip detail opens the trip's own parcels, where one can be marked missing or reported", async () => {
  const { sent } = await mount();
  await openTab("trips");
  fireEvent.click(await screen.findByRole("button", { name: "Open trip trip-1" }));
  await press("See all parcels");
  await title("Parcels on this trip");
  expect(await screen.findByText("PCL-9")).toBeTruthy();
  // The scanner loads the person's own route, which this trip is not.
  expect(screen.queryByRole("button", { name: /^Scan next/ })).toBeNull();
  await press("Mark PCL-9 missing");
  await waitFor(() => expect(sent("ui_record_route_load_action_v1")).toHaveLength(1));
  expect(sent("ui_record_route_load_action_v1")[0]).toMatchObject({ p_input: {
    route_run_id: "trip-1", actor_user_id: USER, organization_id: ORG, action: "mark_missing", route_stop_id: "stop-9", shipment_box_id: "box-9",
  } });
  await press("Report a difference");
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "One box is open" } });
  await press("Send report");
  await screen.findByText("Report sent");
  expect(sent("ui_record_route_load_action_v1")[1]).toMatchObject({ p_input: { action: "report_discrepancy", note: "One box is open" } });
});
