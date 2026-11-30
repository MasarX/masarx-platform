/** @jest-environment jsdom */
// #1139: icon-only FieldOps V2 controls take their accessible names from the
// FieldOps catalogs, so Arabic users hear Arabic names (WCAG 2.2 SC 1.1.1,
// 4.1.2 and 3.1.2), and no name is built from an internal icon name.
// Checked on the DOM that react-native-web renders, as in
// mobile-v2-icon-accessible-name.test.ts.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MobileV2BottomSheet } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet";
import { MobileV2MapScreen } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2PreviewGallery } from "../../../apps/fieldops/src/mobile-v2-preview-gallery";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  MOBILE_V2_KV_KEYS,
  localeDirectionDefault,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
// Same web rendering of the Svg root as mobile-v2-icon-accessible-name.test.ts.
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
jest.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { readonly children?: unknown }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
// The gallery imports camera screens; none of them renders here.
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, async () => null],
}));

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

type Locale = "en-SA" | "ar-SA";

function inLocale(locale: Locale, child: React.ReactElement): void {
  render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  );
}

const theme = MOBILE_V2_THEMES.hivis;

describe("icon-only control names come from the catalogs (#1139)", () => {
  test("the shared bottom sheet close button is named from the display locale", () => {
    const sheet = React.createElement(MobileV2BottomSheet, {
      theme,
      visible: true,
      onClose: () => undefined,
      title: "Synthetic sheet",
      children: null,
    });
    inLocale("en-SA", sheet);
    expect(screen.getByRole("button", { name: "Close sheet" })).toBeTruthy();
    inLocale("ar-SA", sheet);
    expect(screen.getByRole("button", { name: "إغلاق النافذة" })).toBeTruthy();
  });

  test("the map follow-location button is named from the display locale", () => {
    const props = {
      theme,
      routeId: "TEST-ROUTE",
      pendingCount: 0,
      distanceLeftKm: 0,
      alerts: [],
      upcoming: [],
      active: null,
      followEnabled: false,
      trafficEnabled: false,
    };
    render(React.createElement(MobileV2MapScreen, { ...props, locale: "en-SA" }));
    expect(screen.getByRole("button", { name: "Follow my location" })).toBeTruthy();
    render(React.createElement(MobileV2MapScreen, { ...props, locale: "ar-SA" }));
    expect(screen.getByRole("button", { name: "تتبع موقعي" })).toBeTruthy();
  });

  test("the gallery app bar action is named from the catalog, never from its icon name", async () => {
    window.localStorage.setItem(MOBILE_V2_KV_KEYS.locale, "ar-SA");
    window.history.replaceState(null, "", "/?screen=map");
    try {
      render(React.createElement(MobileV2PreviewGallery));
      // The gallery's map entry carries a `list` icon action.
      expect(await screen.findByRole("button", { name: "فتح قائمة المسار" })).toBeTruthy();
      expect(screen.queryAllByRole("button", { name: /\b(?:scan|map|list|settings) action\b/i })).toHaveLength(0);
    } finally {
      window.localStorage.removeItem(MOBILE_V2_KV_KEYS.locale);
      window.history.replaceState(null, "", "/");
    }
  });
});
