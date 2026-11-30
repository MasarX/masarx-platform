/** @jest-environment jsdom */
// #1143: the bottom sheet backdrop and the route map take their text and
// names from the FieldOps catalogs, so Arabic users see and hear Arabic
// (WCAG 2.2 SC 3.1.2 and 4.1.2). Checked on the DOM that react-native-web
// renders, as in mobile-v2-icon-control-names.test.ts.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MobileV2BottomSheet } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet";
import { MobileV2MapScreen, type MobileV2MapStop } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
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

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

type Locale = "en-SA" | "ar-SA";

const theme = MOBILE_V2_THEMES.hivis;

function renderSheet(locale: Locale): void {
  render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: React.createElement(MobileV2BottomSheet, {
        theme,
        visible: true,
        onClose: () => undefined,
        title: "Synthetic sheet",
        children: null,
      }),
    }),
  );
}

// Synthetic stop with a geocode readback, so the map shows its location labels.
const ACTIVE: MobileV2MapStop = {
  id: "stop:test-1",
  seq: 1,
  customer: "Test Customer",
  address: "Test address",
  sla: "10:00",
  etaMin: 5,
  distanceKm: 1.2,
  cod: 0,
  geocodingStatus: "verified",
  geocodingAccuracy: "centroid",
  geocodingMatch: "district",
};

function renderMap(locale: Locale): void {
  render(
    React.createElement(MobileV2MapScreen, {
      theme,
      routeId: "TEST-ROUTE",
      pendingCount: 1,
      distanceLeftKm: 1,
      alerts: [],
      upcoming: [ACTIVE],
      active: ACTIVE,
      followEnabled: false,
      trafficEnabled: false,
      locale,
    }),
  );
}

describe("bottom sheet and route map text come from the catalogs (#1143)", () => {
  test("the bottom sheet backdrop is named from the display locale", () => {
    renderSheet("en-SA");
    expect(screen.getByRole("button", { name: "Dismiss sheet" })).toBeTruthy();
    cleanup();
    renderSheet("ar-SA");
    expect(screen.getByRole("button", { name: "إخفاء النافذة" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss sheet" })).toBeNull();
  });

  test("the map Save location and Open stop actions follow the display locale", () => {
    renderMap("en-SA");
    expect(screen.getByText("Save location")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open stop" })).toBeTruthy();
    cleanup();
    renderMap("ar-SA");
    expect(screen.getByText("حفظ الموقع")).toBeTruthy();
    expect(screen.getByRole("button", { name: "فتح المحطة" })).toBeTruthy();
    expect(screen.queryByText("Save location")).toBeNull();
  });

  test("the map geocode readback labels come from the Arabic catalog", () => {
    renderMap("ar-SA");
    expect(screen.getAllByText("تم التحقق - مركز المنطقة - مطابقة الحي").length).toBeGreaterThan(0);
  });
});
