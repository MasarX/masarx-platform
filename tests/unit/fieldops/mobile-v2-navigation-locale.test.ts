/** @jest-environment jsdom */
// #1072: FieldOps V2 navigation shows each ui_navigation item in the display
// language. The navigation mapper picks `label_ar` for Arabic and `label` for
// English, falling back to `label` when `label_ar` is empty; the shell renders
// what the mapper returns.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  localizeMobileV2Navigation,
  parseMobileV2NavigationPayload,
} from "../../../apps/fieldops/src/mobile-v2-navigation";
import { BottomTabs } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";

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
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

// The shape api.ui_navigation_v1('mobile') returns.
const PAYLOAD = {
  app: "mobile",
  sections: [
    {
      id: "v2-home",
      label: "Home",
      label_ar: "الرئيسية",
      items: [
        { id: "mobile-tasks", label: "Tasks", label_ar: "المهام", href: "/mobile/tasks", capability: "tasks.read", default_home: true },
        { id: "mobile-pickups", label: "Pickups", label_ar: "  ", href: "/mobile/pickups", capability: "pickups.read" },
      ],
    },
  ],
};

function labels(locale: "en" | "ar"): string[] {
  return localizeMobileV2Navigation(parseMobileV2NavigationPayload(PAYLOAD), locale).flatMap((section) => [
    section.label,
    ...section.items.map((item) => item.label),
  ]);
}

describe("FieldOps V2 navigation labels follow the display language (#1072)", () => {
  test("Arabic shows label_ar for sections and items", () => {
    expect(labels("ar").slice(0, 2)).toEqual(["الرئيسية", "المهام"]);
  });

  test("English shows label", () => {
    expect(labels("en")).toEqual(["Home", "Tasks", "Pickups"]);
  });

  test("Arabic falls back to label when label_ar is empty", () => {
    expect(labels("ar")[2]).toBe("Pickups");
  });

  test("the bottom tabs render the Arabic label in Arabic", () => {
    render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale: "ar-SA", direction: localeDirectionDefault("ar-SA") },
        children: React.createElement(BottomTabs, {
          visibleSections: localizeMobileV2Navigation(parseMobileV2NavigationPayload(PAYLOAD), "ar"),
          activeRole: "driver",
          activeItemId: "mobile-tasks",
          onPressTab: () => undefined,
        }),
      }),
    );
    expect(screen.getByText("المهام")).toBeTruthy();
    expect(screen.queryByText("Tasks")).toBeNull();
  });
});
