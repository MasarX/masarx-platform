/** @jest-environment jsdom */
// #1153: the stop detail location text, the save error and the saved stop
// label follow the display language (WCAG 2.2 SC 3.1.2), while the stop
// label stored in location_pings.metadata stays the same in every language.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import { MobileV2MapScreen, type MobileV2MapLocationReadback, type MobileV2MapStop } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import {
  buildMobileV2RouteMapLocationError,
  buildMobileV2RouteMapReadback,
  buildMobileV2RouteStopStoredLabel,
  buildMobileV2StopLocationReadback,
  formatMobileV2RouteMapLocationError,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import { parseMobileV2LocationPingReadback } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

type Locale = "en-SA" | "ar-SA";

// The preview screen resolves its catalog the same way.
const catalog = (locale: Locale) => getStrings(resolveLocaleCode(locale));

// Synthetic stop with a geocode readback.
const ACTIVE: MobileV2MapStop = {
  id: "stop:test-2",
  seq: 2,
  customer: "Test Customer",
  address: "Test address",
  sla: "10:00",
  etaMin: 5,
  distanceKm: 1.2,
  cod: 0,
  latitude: 24.71355,
  longitude: 46.6753,
  accuracyM: 9,
  geocodingStatus: "verified",
  geocodingAccuracy: "centroid",
  geocodingMatch: "district",
};

// What main's save flow sends as route_stop_label for ACTIVE.
const MAIN_STORED_LABEL = "Stop 2 · Test Customer";

function savedReadback(storedLabel: string | null): MobileV2MapLocationReadback {
  const parsed = parseMobileV2LocationPingReadback(
    [{ location_ping_id: "44444444-4444-4444-8444-444444444444", created: true }],
    {
      device_id: "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830",
      route_run_id: "22222222-2222-4222-8222-222222222222",
      route_stop_id: "33333333-3333-4333-8333-333333333333",
      lat: 24.71355,
      lng: 46.6753,
      accuracy_m: 9,
      speed_mps: null,
      heading_deg: null,
      captured_at: "2026-05-27T18:00:00.000Z",
      metadata: { route_stop_label: storedLabel },
    },
    "loc-key-1153",
  );
  return buildMobileV2RouteMapReadback(parsed, storedLabel, ACTIVE, catalog("en-SA"));
}

function renderMap(locale: Locale, locationReadback: MobileV2MapLocationReadback): void {
  render(
    React.createElement(MobileV2MapScreen, {
      theme: MOBILE_V2_THEMES.hivis,
      routeId: "TEST-ROUTE",
      pendingCount: 1,
      distanceLeftKm: 1,
      alerts: [],
      upcoming: [ACTIVE],
      active: ACTIVE,
      followEnabled: false,
      trafficEnabled: false,
      locationReadback,
      locale,
    }),
  );
}

afterEach(cleanup);

describe("stop detail location text and the saved stop label (#1153)", () => {
  test("the stop detail geocode readback uses the Arabic catalog", () => {
    const readback = buildMobileV2StopLocationReadback(ACTIVE, catalog("ar-SA"));
    expect(readback?.geocodeLine).toBe("تم التحقق - مركز المنطقة - مطابقة الحي");
    expect(readback?.coordinateLine).toBe("24.71355, 46.67530 - ±9 م");
  });

  test("the save error fallback is shown in Arabic", () => {
    expect(formatMobileV2RouteMapLocationError(new Error(""), catalog("en-SA"))).toBe("Unable to save location");
    const message = formatMobileV2RouteMapLocationError(new Error(""), catalog("ar-SA"));
    expect(message).toBe("تعذّر حفظ الموقع");
    renderMap("ar-SA", buildMobileV2RouteMapLocationError(message));
    expect(screen.getAllByText("تعذّر حفظ الموقع").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Unable to save location")).toHaveLength(0);
  });

  test.each(["en-SA", "ar-SA"] as const)("the stored route_stop_label is main's value with the display locale %s", (locale) => {
    // The save flow builds the stored label without a catalog, then shows the map in the display locale.
    const stored = buildMobileV2RouteStopStoredLabel(ACTIVE);
    const saved = savedReadback(stored);
    renderMap(locale, saved);
    expect(stored).toBe(MAIN_STORED_LABEL);
    expect(saved.routeStopLabel).toBe(MAIN_STORED_LABEL);
    expect(buildMobileV2RouteStopStoredLabel(null)).toBeNull();
  });

  test("the saved location label is built from the display catalog", () => {
    renderMap("en-SA", savedReadback(MAIN_STORED_LABEL));
    expect(screen.getAllByText("Stop 2 · Test Customer").length).toBeGreaterThan(0);
    cleanup();
    renderMap("ar-SA", savedReadback(MAIN_STORED_LABEL));
    // #2143: Latin words of this monospace line render in their own runs, so match the line's full text.
    expect(screen.getAllByText((own, el) => own !== "" && el?.textContent === "المحطة \u2068٢\u2069 · \u2068Test Customer\u2069").length).toBeGreaterThan(0);
    expect(screen.queryAllByText(MAIN_STORED_LABEL)).toHaveLength(0);
  });
});
