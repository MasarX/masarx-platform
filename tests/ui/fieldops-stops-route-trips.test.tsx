// The stop, route, pickup and trip screens show only what is known and only
// controls that work; reassign, saved views and the server parsers behind them.
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_PICKUPS, MOBILE_V2_PREVIEW_TRIPS } from "../../apps/fieldops/src/fixtures";
import { MobileV2MapScreen } from "../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2PickupDetailScreen } from "../../apps/fieldops/src/mobile-v2-pickup-detail-screen";
import {
  parseMobileV2RouteSavedViews,
  mobileV2RouteViewDiffers,
  useMobileV2RouteSavedViews,
} from "../../apps/fieldops/src/mobile-v2-route-saved-views";
import { MobileV2RpcProvider, parsePickupList, parseTripList } from "../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MobileV2SavedViewsSheet } from "../../apps/fieldops/src/mobile-v2-sheet-saved-views";
import { MobileV2StopReassignSheet, parseMobileV2ReassignCandidates } from "../../apps/fieldops/src/mobile-v2-stop-reassign";
import { MOBILE_V2_ROUTE_DEFAULT_VIEWS, projectMobileV2PickupMap } from "../../apps/fieldops/src/mobile-v2-tasks-views";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TripNavScreen, type MobileV2TripNavTrip } from "../../apps/fieldops/src/mobile-v2-trip-nav-screen";
import { MobileV2TripDetailScreen, MobileV2TripsScreen } from "../../apps/fieldops/src/mobile-v2-trips-screen";
import { createMemoryKeyValueStore } from "../../apps/fieldops/src/mobile-memory-store";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
}, { virtual: true });

const theme = MOBILE_V2_THEMES.light;
const STOP = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f01";
const DRIVER = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f02";
const REQUEST = "ab6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f03";
const button = (name: string) => screen.getByRole("button", { name });

describe("trip navigation", () => {
  const unknown: MobileV2TripNavTrip = {
    id: "trip-1", vehicle: null, sealNo: null, dest: { name: "Test Hub" }, etaMin: null, distanceKm: null, plannedArrive: null,
  };

  test("an unknown arrival is left out instead of shown as now", () => {
    render(<MobileV2TripNavScreen theme={theme} trip={unknown} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Test Hub");
    // Unknown values are left out, label and all.
    expect(text).not.toContain(EN_STRINGS.tripNav.plannedArrival);
    expect(text).not.toContain(EN_STRINGS.trips.seal);
    expect(text).not.toContain(EN_STRINGS.trips.etaNow);
    expect(text).not.toContain(EN_STRINGS.trips.distance);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  test("known values and handlers are shown, in Arabic too", () => {
    const handlers = { onOpenDirections: jest.fn(), onReportIncident: jest.fn(), onArrived: jest.fn() };
    render(<MobileV2TripNavScreen theme={theme} locale="ar-SA" {...handlers} trip={{
      ...unknown, vehicle: "TEST-V1", sealNo: "SEAL-9", etaMin: 75, distanceKm: 120, plannedArrive: "11:15",
      origin: { name: "Origin", latitude: 24.7, longitude: 46.7 }, dest: { name: "Test Hub", latitude: 26.4, longitude: 50.1 },
    }} />);
    expect(document.body.textContent).toContain("١ س ١٥ د");
    expect(screen.getAllByRole("img").length).toBeGreaterThan(0);
    fireEvent.click(button(AR_STRINGS.tripNav.openDirections));
    fireEvent.click(button(AR_STRINGS.tripNav.reportIncident));
    fireEvent.click(button(AR_STRINGS.tripNav.arrived));
    for (const handler of Object.values(handlers)) expect(handler).toHaveBeenCalledTimes(1);
  });

  test("the trip reader keeps unknown distance and hub places unknown", () => {
    const base = { id: "t1", stage: "in-transit", origin: { id: "o", name: "Origin hub" }, dest: { id: "d", name: "Dest hub" } };
    const [bare, full] = parseTripList([
      base,
      { ...base, distance: 184, etaMin: 145, dest: { id: "d", name: "Hub", latitude: 26.4, longitude: 50.1 } },
    ]);
    expect(bare).toMatchObject({ distance: null, etaMin: null, dest: { latitude: null, longitude: null } });
    expect(full).toMatchObject({ distance: 184, etaMin: 145, dest: { latitude: 26.4, longitude: 50.1 } });
  });
});

describe("trips", () => {
  const trip = { ...MOBILE_V2_PREVIEW_TRIPS[0]!, vehicle: "TEST-V1" };

  test("search filters the list and the seal button needs a trip that is ready", () => {
    const props = { theme, trips: [trip], tab: "all" as const, onTabChange: jest.fn(), onOpenTrip: jest.fn(), onSearchChange: jest.fn() };
    const view = render(<MobileV2TripsScreen {...props} searchQuery="test-v1" />);
    expect(screen.queryByRole("button", { name: EN_STRINGS.trips.scanSealA11y })).toBeNull();
    expect(document.body.textContent).toContain("TEST-V1");
    fireEvent.change(screen.getByLabelText(EN_STRINGS.trips.searchLabel), { target: { value: "x" } });
    expect(props.onSearchChange).toHaveBeenCalledWith("x");
    view.rerender(<MobileV2TripsScreen {...props} searchQuery="nothing" onScanSeal={jest.fn()} />);
    expect(document.body.textContent).toContain(EN_STRINGS.trips.noTrips);
    expect(button(EN_STRINGS.trips.scanSealA11y)).toBeTruthy();
  });

  test("trip detail hides an unknown distance and a seal that cannot be entered yet", () => {
    render(<MobileV2TripDetailScreen theme={theme} trip={{ ...trip, distance: null, stage: "assigned" }} onScanSeal={jest.fn()} />);
    expect(document.body.textContent).not.toContain(EN_STRINGS.trips.distance);
    expect(document.body.textContent).not.toContain(EN_STRINGS.trips.applySeal);
    cleanup();
    const onScanSeal = jest.fn();
    render(<MobileV2TripDetailScreen theme={theme} trip={{ ...trip, stage: "loading", scanned: trip.totalParcels }} onScanSeal={onScanSeal} />);
    fireEvent.click(screen.getByText(EN_STRINGS.trips.applySeal));
    expect(onScanSeal).toHaveBeenCalledTimes(1);
  });
});

describe("pickups", () => {
  test("pickup places come from the server row and only those get a pin", () => {
    const row = { id: "p1", merchant: "Test Merchant", address: "Test Street", expected_qty: 2, picked: 0, status: "pending" };
    const pickups = parsePickupList([
      { ...row, meta: { latitude: 24.7, longitude: 46.7, sequence_order: 3 } },
      { ...row, id: "p2", meta: {} },
      { ...row, id: "p3", status: "completed" },
    ]);
    const map = projectMobileV2PickupMap(pickups);
    expect(map.mapStops.map((stop) => [stop.latitude, stop.seq])).toEqual([[24.7, 3], [null, 0], [null, 0]]);
    expect(map.upcoming.map((stop) => stop.id)).toEqual(["p1", "p2"]);

    const onSelectStop = jest.fn();
    render(<MobileV2MapScreen theme={theme} {...map} onSelectStop={onSelectStop} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Map locations: 1 of 3");
    expect(text).not.toContain("Stop 0");
    expect(text).not.toContain(EN_STRINGS.stop.etaNow);
    expect(text).not.toMatch(/km|PostGIS|VROOM/);
    // Two cards and no location button, because no handler records one here.
    const cards = screen.getAllByRole("button");
    expect(cards).toHaveLength(2);
    fireEvent.click(cards[1]!);
    expect(onSelectStop).toHaveBeenCalledWith("p2");
  });

  test("a closed pickup goes back to the list and no merchant call is offered without a number", () => {
    const onBack = jest.fn();
    const onGo = jest.fn();
    render(<MobileV2PickupDetailScreen theme={theme} pickup={{ ...MOBILE_V2_PREVIEW_PICKUPS[0]!, status: "completed" }} onBack={onBack} onGo={onGo} />);
    expect(screen.queryByText(EN_STRINGS.detail.call)).toBeNull();
    expect(screen.queryByText(EN_STRINGS.stop.whatsapp)).toBeNull();
    fireEvent.click(screen.getByText(EN_STRINGS.pickupDetail.doneBackToPickups));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onGo).not.toHaveBeenCalled();
  });
});

describe("route saved views", () => {
  const settings = { statusFilter: ["sla", "failed"] as const, codOnly: true, fragileOnly: false, reattemptOnly: false, sort: "sla" as const, group: "status" as const };
  let saved: ReturnType<typeof useMobileV2RouteSavedViews>;
  function Probe({ store }: { readonly store: Parameters<typeof useMobileV2RouteSavedViews>[0] }): null {
    saved = useMobileV2RouteSavedViews(store);
    return null;
  }

  test("a saved view survives a restart and a deleted one does not", async () => {
    const store = createMemoryKeyValueStore();
    const first = render(<Probe store={store} />);
    const view = await React.act(() => saved.save("  Morning  ", settings));
    expect(view).toMatchObject({ name: "Morning", codOnly: true, sort: "sla" });
    first.unmount();

    render(<Probe store={store} />);
    await waitFor(() => expect(saved.views).toHaveLength(MOBILE_V2_ROUTE_DEFAULT_VIEWS.length + 1));
    await React.act(() => saved.remove(view.id));
    expect(saved.views).toHaveLength(MOBILE_V2_ROUTE_DEFAULT_VIEWS.length);
    expect(await store.get("mobile.v2.route_views")).toEqual([]);
  });

  test("a view the phone could not store is reported and not listed", async () => {
    render(<Probe store={{ ...createMemoryKeyValueStore(), set: async () => { throw new Error("disk full"); } }} />);
    await expect(React.act(() => saved.save("Morning", settings))).rejects.toThrow("disk full");
    expect(saved.views).toHaveLength(MOBILE_V2_ROUTE_DEFAULT_VIEWS.length);
  });

  test("damaged stored views are dropped and status order does not count as a change", () => {
    expect(parseMobileV2RouteSavedViews("broken")).toEqual([]);
    const good = { id: "custom-1", name: "Mine", sort: "sla", group: "none", statusFilter: ["sla", "unknown"] };
    expect(parseMobileV2RouteSavedViews([null, { ...good, id: "route" }, { ...good, sort: "gone" }, good]))
      .toEqual([expect.objectContaining({ id: "custom-1", statusFilter: ["sla"], codOnly: false })]);
    expect(mobileV2RouteViewDiffers(settings, { ...settings, statusFilter: ["failed", "sla"] })).toBe(false);
    expect(mobileV2RouteViewDiffers(settings, { ...settings, group: "none" })).toBe(true);
  });

  test("only the driver's own views offer delete", () => {
    const onDelete = jest.fn();
    const row = { emoji: "", builtin: false, summary: "" };
    render(<MobileV2SavedViewsSheet theme={theme} visible onClose={jest.fn()} activeId="route" onPick={jest.fn()}
      views={[{ ...row, id: "route", name: "My route" }, { ...row, id: "custom-1", name: "Mine" }]}
      canDelete={(id) => id === "custom-1"} onDelete={onDelete} />);
    expect(screen.queryByRole("button", { name: "Delete view My route" })).toBeNull();
    fireEvent.click(button("Delete view Mine"));
    expect(onDelete).toHaveBeenCalledWith("custom-1");
  });
});

describe("reassign request", () => {
  const candidates = parseMobileV2ReassignCandidates([
    { value: DRIVER, label: "Test Driver", metadata: { driver_code: "DRV-9", capacity_left: 3 } },
    { value: STOP, label: STOP, metadata: {} },
    { value: "not-an-id", label: "Broken" },
  ]);
  const copy = EN_STRINGS.reassignSheet;
  const sent = { data: { ok: true, request_id: REQUEST, dispatch_task_id: STOP }, error: null };

  function open(invoke: jest.Mock, enqueue = jest.fn().mockResolvedValue({})) {
    const supabase = {
      auth: { getSession: async () => ({ data: { session: { user: { id: "actor-1" } } } }) },
      functions: { invoke },
      rpc: jest.fn(),
    };
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
        <MobileV2RpcProvider value={{ supabase: supabase as never, activeRole: "driver", outbox: { enqueue } }}>
          <MobileV2StopReassignSheet theme={theme} locale="en-SA" stopId={STOP} customer="Test Customer" candidates={candidates} onClose={jest.fn()} />
        </MobileV2RpcProvider>
      </QueryClientProvider>,
    );
    return enqueue;
  }
  function fill(): void {
    fireEvent.click(button("Select driver Test Driver"));
    fireEvent.change(screen.getByLabelText(copy.reasonHeading), { target: { value: " Van is full " } });
  }

  test("a driver the server could not name is not offered and unknown figures are not shown", () => {
    expect(candidates).toEqual([{ id: DRIVER, name: "Test Driver", code: "DRV-9", etaMin: null, capacityLeft: 3, distanceKm: null }]);
    open(jest.fn());
    const text = document.body.textContent ?? "";
    expect(text).toContain("DRV-9, 3 stops");
    expect(text).not.toContain(DRIVER);
    expect(text).not.toMatch(/km away|ETA \+/);
  });

  test("needs a driver and a reason, then shows the server's confirmation", async () => {
    const invoke = jest.fn().mockResolvedValue(sent);
    open(invoke);
    fireEvent.click(button(copy.submitA11y));
    expect(invoke).not.toHaveBeenCalled();
    fill();
    fireEvent.click(button(copy.submitA11y));
    await screen.findByText(copy.sentTitle);
    expect(invoke).toHaveBeenCalledWith("fieldops-reassignment-request", { body: {
      p_idempotency_key: expect.any(String), p_expected_actor_user_id: "actor-1",
      p_action_key: "route_stops.request_reassignment", p_resource_key: "route_stops",
      p_selection_ids: [STOP], p_selection_id: STOP, p_selection_count: 1,
      p_params: { payload: { target_driver_id: DRIVER, reason: "Van is full" } },
    } });
    expect(document.body.textContent).toContain(copy.keepStop);
    expect(document.body.textContent).toContain("Request number AB6F4C0E");
  });

  test("an unconfirmed answer is an error and trying again reuses the same key", async () => {
    const invoke = jest.fn()
      .mockResolvedValueOnce({ data: { ok: true, request_id: REQUEST }, error: null })
      .mockResolvedValueOnce(sent);
    const enqueue = open(invoke);
    fill();
    fireEvent.click(button(copy.submitA11y));
    await screen.findByText(copy.failed);
    fireEvent.click(button(copy.submitA11y));
    await screen.findByText(copy.sentTitle);
    const keys = invoke.mock.calls.map(([, options]) => options.body.p_idempotency_key);
    expect(keys[0]).toBe(keys[1]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("a refusal is said plainly and never queued", async () => {
    const enqueue = open(jest.fn().mockResolvedValue({ data: null, error: { name: "FunctionsHttpError", context: { status: 403 } } }));
    fill();
    fireEvent.click(button(copy.submitA11y));
    await screen.findByText(copy.forbidden);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("without a connection the request is kept and says so", async () => {
    const enqueue = open(jest.fn().mockResolvedValue({ data: null, error: { name: "FunctionsFetchError" } }));
    fill();
    fireEvent.click(button(copy.submitA11y));
    await screen.findByText(copy.queuedTitle);
    expect(document.body.textContent).not.toContain(copy.sentTitle);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ rpc: "fieldops-reassignment-request", transport: "edge", id: expect.any(String) }));
  });
});
