/** @jest-environment jsdom */
// #1131: an FxIcon without a label is decorative. It must be hidden from
// assistive technology and must never add its internal icon name to the
// accessible name of the control around it (WCAG 2.2 SC 1.1.1 and 4.1.2).
// Icon-only controls carry a translated name on the control itself.
// Checked on the DOM that react-native-web renders, in English and Arabic.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { FxIcon } from "../../../apps/fieldops/src/mobile-v2-icon";
import { FxAppBar } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2StopScreen, type MobileV2StopDetail } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
// react-native-svg's web build renders each element through react-native-web's
// createElement (src/web/WebShape.ts), which turns accessibility props into ARIA.
// Jest loads the package's native entry, so the Svg root is rendered the same way
// here. The shapes inside carry no accessibility props.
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

const stop: MobileV2StopDetail = Object.freeze({
  id: "50fa256f-58e9-4071-a8f8-54be6743210f",
  seq: 1,
  customerInitials: "PV",
  customerName: "Preview Recipient",
  trackingCode: "FIXTURE-TRACKING",
  stopType: "delivery",
  hazards: [],
  etaMinutes: 0,
  distanceKm: 0,
  window: "10:00",
  addressLines: ["Preview address"],
  parcels: [{ id: "box-1", code: "TEST-BOX-01", status: "pending" }],
  proofChecklist: [],
  timeline: [],
});

function inLocale(locale: "en-SA" | "ar-SA", child: React.ReactElement): void {
  render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  );
}

describe("FxIcon accessibility on web (#1131)", () => {
  test("an unlabelled icon is hidden from assistive technology and has no name", () => {
    const { container } = render(React.createElement(FxIcon, { name: "menu" }));
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.hasAttribute("aria-label")).toBe(false);
  });

  test("a labelled icon keeps its label and stays exposed", () => {
    const { container } = render(React.createElement(FxIcon, { name: "scan", accessibilityLabel: "Scan a parcel" }));
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-label")).toBe("Scan a parcel");
    expect(svg?.hasAttribute("aria-hidden")).toBe(false);
  });
});

describe("control accessible names exclude icon names (#1131)", () => {
  test.each([
    ["en-SA", "Start delivery"],
    ["ar-SA", "بدء التسليم"],
  ] as const)("stop detail primary action in %s is named exactly %s", (locale, name) => {
    render(React.createElement(MobileV2StopScreen, { theme: MOBILE_V2_THEMES.hivis, stop, locale, onPodSubmit: () => undefined }));
    const button = screen.getByRole("button", { name });
    expect(button.textContent).toBe(name);
  });

  test.each([
    ["en-SA", "Back", "Open menu"],
    ["ar-SA", "رجوع", "فتح القائمة"],
  ] as const)("icon-only app bar buttons in %s are named %s and %s", (locale, back, menu) => {
    inLocale(locale, React.createElement(FxAppBar, { title: "Synthetic title", onBack: () => undefined }));
    expect(screen.getByRole("button", { name: back })).toBeTruthy();
    inLocale(locale, React.createElement(FxAppBar, { title: "Synthetic title", onMenu: () => undefined }));
    expect(screen.getByRole("button", { name: menu })).toBeTruthy();
  });
});

// Runs last: it swaps the react-native mock for a native platform.
describe("FxIcon accessibility on native (#1131)", () => {
  test("an unlabelled icon uses the native hiding props; a labelled one keeps its label", () => {
    // jest.isolateModules is not enough: the web mock above stays cached in the
    // shared mock registry, which wins over a doMock inside it. Reset first, as
    // tests/unit/fieldops/mobile-storage.test.ts does.
    jest.resetModules();
    jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }), { virtual: true });
    const native = require("../../../apps/fieldops/src/mobile-v2-icon") as typeof import("../../../apps/fieldops/src/mobile-v2-icon");
    const hidden = native.FxIcon({ name: "menu" });
    expect(hidden?.props).toMatchObject({
      accessibilityElementsHidden: true,
      importantForAccessibility: "no-hide-descendants",
    });
    expect(hidden?.props).not.toHaveProperty("accessibilityLabel");
    const labelled = native.FxIcon({ name: "scan", accessibilityLabel: "Scan a parcel" });
    expect(labelled?.props).toMatchObject({ accessibilityLabel: "Scan a parcel" });
    expect(labelled?.props).not.toHaveProperty("accessibilityElementsHidden");
  });
});
