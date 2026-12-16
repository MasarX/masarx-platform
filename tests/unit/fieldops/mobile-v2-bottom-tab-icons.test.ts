/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_CAPS, MOBILE_V2_PREVIEW_NAV } from "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { getMobileV2IconSpec } from "../../../apps/fieldops/src/mobile-v2-icon-specs";
import { filterMobileV2Navigation, localizeMobileV2Navigation } from "../../../apps/fieldops/src/mobile-v2-navigation";
import { BottomTabs } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
// Keep the real FxIcon paths and react-native-web's style and ARIA conversion.
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: "circle",
    Path: "path",
    Rect: "rect",
  };
});

const icons = ["list", "route", "flag", "truck", "settings"] as const;
const storage = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

test.each([
  ["en", "en-SA", ["Tasks", "Route", "End of route", "Trips", "More"]],
  ["ar", "ar-SA", ["المهام", "المسار", "نهاية المسار", "الرحلات", "المزيد"]],
] as const)("driver tabs render five labelled, unmirrored icons in %s", (language, locale, labels) => {
  const visibleSections = filterMobileV2Navigation(localizeMobileV2Navigation(MOBILE_V2_PREVIEW_NAV, language), {
    activeRole: "driver",
    capabilities: MOBILE_V2_PREVIEW_CAPS,
  });
  render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: React.createElement(BottomTabs, {
        visibleSections,
        activeRole: "driver",
        activeItemId: "mobile-route",
        onPressTab: () => undefined,
      }),
    }),
  );

  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent)).toEqual(labels);
  tabs.forEach((tab, index) => {
    expect(tab.getAttribute("aria-label")).toBe(labels[index]);
    const graphics = tab.querySelectorAll("svg");
    expect(graphics).toHaveLength(1);
    const svg = graphics.item(0);
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.style.transform).toBe("");
    const path = getMobileV2IconSpec(icons[index])?.find((shape) => shape.kind === "path");
    expect(path).toBeDefined();
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(path?.d);
  });
});
