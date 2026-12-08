/** @jest-environment jsdom */
// #2177: every FieldOps V2 app bar control (Back, menu and the right-rail icon
// actions) renders a tap target of at least 44x44 CSS px (WCAG 2.2 SC 2.5.8,
// the FieldOps rule `mobile-a11y.touch-target-too-small`), with the glyph
// centred. hitSlop does not change the rendered box on web, so the box itself
// must be large enough. Negative margins keep each control's layout footprint
// at its pre-#2177 size, so the title does not move.
// Checked on the DOM that react-native-web renders, in English and Arabic.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MIN_TOUCH_TARGET_PX } from "../../../apps/fieldops/src/mobile-a11y-audit";
import { FxIconButton } from "../../../apps/fieldops/src/mobile-v2-primitives";
import { FxAppBar } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_DIMENSIONS, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
// As in mobile-v2-icon-accessible-name.test.ts: the Svg root renders through
// react-native-web; the shapes inside are not needed here.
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

type Locale = "en-SA" | "ar-SA";

// The app bar draws its lead glyphs at 22px; that is the lead's layout slot.
const LEAD_GLYPH_PX = 22;

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function inLocale(locale: Locale, child: React.ReactElement): void {
  render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  );
}

function px(value: string): number {
  return Number.parseFloat(value);
}

type Box = { readonly minWidth: number; readonly minHeight: number; readonly footprintX: number; readonly footprintY: number; readonly centred: boolean };

function box(name: string): Box {
  const style = screen.getByRole("button", { name }).style;
  const minWidth = px(style.minWidth);
  const minHeight = px(style.minHeight);
  const left = px(style.marginLeft || style.margin);
  const right = px(style.marginRight || style.margin);
  const top = px(style.marginTop || style.margin);
  const bottom = px(style.marginBottom || style.margin);
  return {
    minWidth,
    minHeight,
    footprintX: minWidth + left + right,
    footprintY: minHeight + top + bottom,
    centred: style.alignItems === "center" && style.justifyContent === "center",
  };
}

function expectTapTarget(name: string, slot: number): void {
  const measured = box(name);
  expect({ name, minWidth: measured.minWidth >= MIN_TOUCH_TARGET_PX }).toEqual({ name, minWidth: true });
  expect({ name, minHeight: measured.minHeight >= MIN_TOUCH_TARGET_PX }).toEqual({ name, minHeight: true });
  expect({ name, centred: measured.centred }).toEqual({ name, centred: true });
  // The surrounding layout still sees the old slot, so the title keeps its place.
  expect({ name, footprintX: measured.footprintX, footprintY: measured.footprintY }).toEqual({ name, footprintX: slot, footprintY: slot });
}

describe("FxAppBar tap targets (#2177)", () => {
  test("the rule's floor is 44 CSS px", () => {
    expect(MIN_TOUCH_TARGET_PX).toBe(44);
  });

  test.each([
    ["en-SA", EN_STRINGS.shell.back],
    ["ar-SA", AR_STRINGS.shell.back],
  ] as const)("%s: Back (%s) is at least 44x44 and keeps its 22px slot", (locale, back) => {
    inLocale(locale, React.createElement(FxAppBar, { title: "Synthetic title", onBack: () => undefined }));
    expectTapTarget(back, LEAD_GLYPH_PX);
  });

  test.each([
    ["en-SA", EN_STRINGS.shell.openMenu],
    ["ar-SA", AR_STRINGS.shell.openMenu],
  ] as const)("%s: the menu button (%s) is at least 44x44 and keeps its 22px slot", (locale, menu) => {
    inLocale(locale, React.createElement(FxAppBar, { title: "Synthetic title", onMenu: () => undefined }));
    expectTapTarget(menu, LEAD_GLYPH_PX);
  });

  test.each([
    ["en-SA", EN_STRINGS.actionAccessibility.openRouteMap],
    ["ar-SA", AR_STRINGS.actionAccessibility.openRouteMap],
  ] as const)("%s: a right-rail icon action (%s) is at least 44x44 and keeps its 36px slot", (locale, label) => {
    inLocale(
      locale,
      React.createElement(FxAppBar, {
        title: "Synthetic title",
        onMenu: () => undefined,
        right: React.createElement(FxIconButton, {
          icon: "map",
          iconSize: 20,
          slot: MOBILE_V2_DIMENSIONS.appBarActionSlot,
          color: MOBILE_V2_THEMES.hivis.ink,
          accessibilityLabel: label,
          onPress: () => undefined,
        }),
      }),
    );
    expectTapTarget(label, MOBILE_V2_DIMENSIONS.appBarActionSlot);
  });
});
