/** @jest-environment jsdom */
// #1116: in a right-to-left layout FxIcon flips forward and back arrows and
// chevrons horizontally, so they point along the reading direction. Vertical
// and non-directional icons never flip, and nothing flips left to right.
// Checked on the DOM that react-native-web renders.
import * as React from "react";
import { render, within } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { FxIcon, type MobileV2IconName } from "../../../apps/fieldops/src/mobile-v2-icon";
import { MobileV2TasksScreen } from "../../../apps/fieldops/src/mobile-v2-tasks-screen";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
// As in mobile-v2-icon-accessible-name.test.ts: the Svg root renders through
// react-native-web, which turns its style into an inline DOM style. Paths keep
// their `d` so a test can tell which icon it found.
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: (props: { readonly d: string }) => web.unstable_createElement("path", { d: props.d }),
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-v2-fx-map", () => ({ MobileV2FxMap: () => null }));

const MIRRORED = "scaleX(-1)";
// The chevron-right path in mobile-v2-icon-specs.ts.
const CHEVRON_RIGHT_D = "M9 6l6 6-6 6";

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function inLocale(locale: "en-SA" | "ar-SA", child: React.ReactElement): HTMLElement {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
      children: child,
    }),
  ).container;
}

function iconTransform(locale: "en-SA" | "ar-SA", name: MobileV2IconName): string {
  const svg = inLocale(locale, React.createElement(FxIcon, { name })).querySelector("svg");
  expect(svg).not.toBeNull();
  return svg?.style.transform ?? "";
}

describe("FxIcon RTL mirroring (#1116)", () => {
  test.each(["chevron-right", "arrow-left"] as const)("ar-SA: %s is mirrored", (name) => {
    expect(iconTransform("ar-SA", name)).toBe(MIRRORED);
  });

  test.each(["chevron-down", "check"] as const)("ar-SA: %s is not mirrored", (name) => {
    expect(iconTransform("ar-SA", name)).toBe("");
  });

  test.each(["chevron-right", "arrow-left", "chevron-down", "check"] as const)("en-SA: %s is not mirrored", (name) => {
    expect(iconTransform("en-SA", name)).toBe("");
  });
});

function task(id: string, title: string, code: string): MobileV2Task {
  return {
    task_id: id,
    type: "delivery",
    title,
    sub: null,
    urgency: "today",
    cta: "Open",
    route: "/mobile/tasks",
    eta_iso: null,
    priority: 0,
    area: null,
    code,
    action: "open",
    tone: "neutral",
    meta: {},
  };
}

describe("Tasks row chevron follows the reading direction (#1116)", () => {
  test.each([
    ["ar-SA", "ar", "تسليم صندوقين إلى المستودع الشمالي", MIRRORED],
    ["en-SA", "en", "Deliver two boxes to the north warehouse", ""],
  ] as const)("%s: the row chevron transform is %j", (prefsLocale, screenLocale, title, transform) => {
    const container = inLocale(
      prefsLocale,
      React.createElement(MobileV2TasksScreen, {
        theme: MOBILE_V2_THEMES.hivis,
        locale: screenLocale,
        state: { kind: "ready", tasks: [task("task-1", title, "MX-20261130-000123")] },
        query: "",
        onQueryChange: () => undefined,
        onTaskPress: () => undefined,
      }),
    );
    const [row] = within(container).getAllByTestId("mobile-v2-task-row");
    const chevron = row.querySelector(`path[d="${CHEVRON_RIGHT_D}"]`)?.closest("svg");
    expect(chevron).toBeTruthy();
    expect((chevron as SVGSVGElement).style.transform).toBe(transform);
  });
});
