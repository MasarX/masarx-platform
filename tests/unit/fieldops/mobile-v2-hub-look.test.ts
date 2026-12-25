/** @jest-environment jsdom */
// Behaviour the redesigned hub, pickup and rider screens add on top of the localization suites.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2HoldQueueScreen } from "../../../apps/fieldops/src/mobile-v2-hold-queue-screen";
import { joinHkFacts } from "../../../apps/fieldops/src/mobile-v2-hub-kit";
import { MobileV2HubPickupScreen } from "../../../apps/fieldops/src/mobile-v2-hub-pickup-screen";
import { MobileV2LoaderManifestScreen } from "../../../apps/fieldops/src/mobile-v2-loader-manifest-screen";
import { MOBILE_V2_LOADER_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { formatMobileV2PickupWindow } from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { formatMobileV2TripLeg, type MobileV2Trip } from "../../../apps/fieldops/src/mobile-v2-trips-screen";

jest.mock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [{ granted: false }, jest.fn()] }));
jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const EN_STRINGS = getStrings("en");
const theme = MOBILE_V2_THEMES.hivis;
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("app bar and route text", () => {
  test("joins only the facts that exist, starting right to left in Arabic", () => {
    expect(joinHkFacts(["RT-1", "", "Bay B"], "en-SA")).toBe("RT-1, Bay B");
    expect(joinHkFacts(["RT-1", "B-04"], "ar-SA")).toBe("\u200FRT-1، B-04");
    expect(joinHkFacts(["", ""], "ar-SA")).toBe("");
  });

  test("a pickup window reads as two times; any other text stays as sent", () => {
    expect(formatMobileV2PickupWindow("10:00–12:00", "en-SA").replace(/\s/g, " ")).toBe("10:00 AM to 12:00 PM");
    expect(formatMobileV2PickupWindow("After noon prayer", "en-SA")).toBe("After noon prayer");
  });

  test("a trip leg reads as from and to", () => {
    const trip: MobileV2Trip = {
      id: "t-1", leg: "Hub One → Hub Two", stage: "loading", driver: "Driver One", vehicle: "TR-1",
      origin: { id: "o-1", name: "Hub One" }, dest: { id: "d-1", name: "Hub Two" },
      plannedDepart: "08:00", plannedArrive: "12:00", etaMin: null, distance: null, totalParcels: 2, scanned: 1, sealNo: null, manifest: [],
    };
    expect(formatMobileV2TripLeg(trip, EN_STRINGS, "en-SA")).toBe("Hub One to Hub Two");
    // An origin the server did not name keeps the server's own text.
    expect(formatMobileV2TripLeg({ ...trip, origin: { id: "o-1", name: "" } }, EN_STRINGS, "en-SA")).toBe("Hub One → Hub Two");
  });
});

describe("parcels on hold", () => {
  const items = [
    { id: "h-1", parcel: "PCL-1", reason: "damage" as const, note: "Crushed box", canDecide: true, atMs: Date.now() },
    { id: "h-2", parcel: "PCL-2", reason: "addr" as const, note: "Wrong pin", canDecide: true, atMs: Date.now() },
  ];

  test("each reason leads with its usual step, and destroying sits behind more", () => {
    const onResolve = jest.fn();
    render(React.createElement(MobileV2HoldQueueScreen, { theme, locale: "en-SA", items, onResolve }));
    press("Return PCL-1 to merchant");
    expect(onResolve).toHaveBeenLastCalledWith("h-1", "rto");
    expect(screen.queryByRole("button", { name: /Destroy/ })).toBeNull();
    press("More choices for PCL-2");
    press("Destroy PCL-2");
    expect(onResolve).toHaveBeenLastCalledWith("h-2", "destroy");
  });

  test("a reason filter shows its parcels and falls back to all once they are decided", () => {
    const props = { theme, locale: "en-SA", onResolve: jest.fn() };
    const view = render(React.createElement(MobileV2HoldQueueScreen, { ...props, items }));
    press("Damaged 1");
    expect(screen.queryByText("PCL-2")).toBeNull();
    view.rerender(React.createElement(MobileV2HoldQueueScreen, { ...props, items: items.slice(1) }));
    expect(screen.getByText("PCL-2")).toBeTruthy();
  });
});

test("the load list opens on what is left; loaded stops are one tap away", () => {
  render(React.createElement(MobileV2LoaderManifestScreen, {
    theme,
    locale: "en-SA",
    parcels: [
      { id: "PCL-1", destStopId: "1", weightKg: 1, cold: false, scanned: true },
      { id: "PCL-2", destStopId: "2", weightKg: 1, cold: false, scanned: false },
    ],
  }));
  expect(screen.getByText("PCL-2")).toBeTruthy();
  expect(screen.queryByText("PCL-1")).toBeNull();
  press("Loaded 1");
  expect(screen.getByText("PCL-1")).toBeTruthy();
  expect(screen.queryByText("PCL-2")).toBeNull();
});

test("the counter asks for cash only when some is due and offers no control without a server action", () => {
  const customer = { id: "c-1", customer: "Customer One", phone: "+966 50 ••• ••18", parcels: 2, codSar: 0, heldDays: 0, priority: "normal" as const, hasReleasePermission: true, canRelease: true };
  const props = { theme, locale: "en-SA", activeId: "c-1", otp: "", onSelect: jest.fn(), onOtpChange: jest.fn(), onRelease: jest.fn() };
  const view = render(React.createElement(MobileV2HubPickupScreen, { ...props, queue: [customer] }));
  expect(screen.queryByText(/Collect/)).toBeNull();
  expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Release 2 parcels"]);
  view.rerender(React.createElement(MobileV2HubPickupScreen, { ...props, otp: "123456", queue: [{ ...customer, codSar: 320 }] }));
  // No recorded or configured currency: the amount stands alone.
  expect(screen.getByText("Collect 320")).toBeTruthy();
  view.rerender(React.createElement(MobileV2HubPickupScreen, { ...props, otp: "123456", currency: "USD", queue: [{ ...customer, codSar: 320 }] }));
  expect(screen.getByText("Collect 320 $")).toBeTruthy();
  view.rerender(React.createElement(MobileV2HubPickupScreen, { ...props, otp: "123456", currency: "USD", queue: [{ ...customer, codSar: 320, codCurrency: "SAR" }] }));
  expect(screen.getByText("Collect 320 SAR")).toBeTruthy();
  expect(screen.getByText("Code entered")).toBeTruthy();
});

test("the scan screen says when a parcel was scanned twice and marks the chosen action", () => {
  render(React.createElement(MobileV2LoaderScanScreen, {
    theme,
    locale: "en-SA",
    policy: MOBILE_V2_LOADER_DEFAULT_POLICY,
    mode: "single",
    onChangeMode: jest.fn(),
    activeActionKey: "sort",
    onChangeActionKey: jest.fn(),
    contextLabels: {},
    recentScans: [
      { id: "s-1", code: "PCL-1", action: "sort", mode: "single", status: "ok", time: "10:00" },
      { id: "s-2", code: "PCL-1", action: "sort", mode: "single", status: "duplicate", time: "10:01" },
    ],
    onSimulateScan: jest.fn(),
    onSubmit: jest.fn(),
  }));
  expect(screen.getByText("Scanned twice")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Sort" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("radio", { name: "Load" }).getAttribute("aria-checked")).toBe("false");
});
