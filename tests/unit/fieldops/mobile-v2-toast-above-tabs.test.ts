/** @jest-environment jsdom */
// #1091: the FieldOps V2 shell toast sat 24 px above the frame's bottom edge,
// over the bottom tab bar and the bottom safe area. It now clears both by the
// same 24 px gap, and keeps 24 px above the safe area when no tab bar shows.
// React Native is replaced by host components that render their props as data
// attributes (as in mobile-v2-tasks-row-layout.test.ts). The test lays the shell
// out from those props: the frame fills the viewport and pads its bottom by the
// inset, the tab bar is the last in-flow child, and the absolute toast is placed
// from the frame's outer bottom edge. The tab bar height is summed from its
// rendered styles and reported to any onLayout handler, as a device would.
import * as React from "react";
import { act, render } from "@testing-library/react";

import type { MobileV2NavigationSection } from "../../../apps/fieldops/src/mobile-v2-navigation";
import { MOBILE_V2_SPACING, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

// The shell must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

type Style = Record<string, unknown>;
type Insets = { top: number; right: number; bottom: number; left: number };
type LayoutHandler = (event: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } }) => void;
type HostProps = {
  readonly children?: unknown;
  readonly style?: unknown;
  readonly accessibilityRole?: string;
  readonly pointerEvents?: string;
  readonly onLayout?: LayoutHandler;
};

const mockState: { insets: Insets; direction: "ltr" | "rtl"; layoutHandlers: LayoutHandler[] } = {
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
  direction: "ltr",
  layoutHandlers: [],
};

function flattenStyle(style: unknown): Style {
  if (typeof style === "function") return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style !== null && typeof style === "object" ? { ...(style as Style) } : {};
}

function host(name: string) {
  return function NativeHost({ children, style, accessibilityRole, pointerEvents, onLayout }: HostProps): React.ReactElement {
    if (onLayout !== undefined) mockState.layoutHandlers.push(onLayout);
    const content = typeof children === "function" ? (children as (state: { pressed: boolean }) => unknown)({ pressed: false }) : children;
    return React.createElement(
      "div",
      { "data-host": name, "data-role": accessibilityRole, "data-pe": pointerEvents, "data-style": JSON.stringify(flattenStyle(style)) },
      content as React.ReactNode,
    );
  };
}

const mockNative = () => ({
  Modal: host("Modal"),
  Platform: { OS: "web", select: (o: Record<string, unknown>) => o.web ?? o.default },
  Pressable: host("Pressable"),
  ScrollView: host("ScrollView"),
  StyleSheet: { create: (styles: object) => styles, flatten: flattenStyle, hairlineWidth: 1 },
  Text: host("Text"),
  View: host("View"),
});

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the shell.
  }
  jest.doMock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => mockState.insets }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({
    FxIcon: ({ size }: { readonly size: number }) => React.createElement("div", { "data-host": "Icon", "data-size": size }),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-primitives", () => ({ FxButton: () => null, FxChip: () => null, FxRow: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-theme-context", () => ({
    useMobileV2Theme: () => ({
      theme: MOBILE_V2_THEMES.hivis,
      direction: mockState.direction,
      locale: mockState.direction === "rtl" ? "ar-SA" : "en-SA",
    }),
  }));
});

const LABELS: Readonly<Record<"ltr" | "rtl", ReadonlyArray<string>>> = {
  ltr: ["Tasks", "Route", "End of route", "Trips", "More"],
  rtl: ["المهام", "المسار", "نهاية المسار", "الرحلات", "المزيد"],
};
const TAB_IDS = ["mobile-tasks", "mobile-route", "mobile-eor", "mobile-trips", "mobile-more"] as const;

function sections(direction: "ltr" | "rtl"): ReadonlyArray<MobileV2NavigationSection> {
  return [{
    id: "main",
    label: "Main",
    items: TAB_IDS.map((id, i) => ({
      id,
      label: LABELS[direction][i],
      href: `/${id}`,
      capability: `cap.${id}`,
      icon: "menu" as const,
      defaultHome: id === "mobile-tasks",
      roles: null,
      disabledReason: null,
    })),
  }];
}

function styleOf(element: Element | null | undefined): Style {
  return JSON.parse(element?.getAttribute("data-style") ?? "{}") as Style;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

// Tab bar height from its rendered styles: tallest tab (padding, icon, gap,
// label line) plus the bar's top border. Unset line heights use 1.2 × font size.
function tabBarHeight(tablist: Element): number {
  const tabs = Array.from(tablist.querySelectorAll('[data-role="tab"]'));
  expect(tabs).toHaveLength(TAB_IDS.length);
  const tallest = Math.max(...tabs.map((tab) => {
    const s = styleOf(tab);
    const icon = Number(tab.querySelector('[data-host="Icon"]')?.getAttribute("data-size") ?? 0);
    // The label is the tab's own Text child; the badge count sits inside the icon box.
    const label = styleOf(Array.from(tab.children).find((child) => child.getAttribute("data-host") === "Text"));
    const line = num(label.lineHeight) || num(label.fontSize) * 1.2;
    return num(s.paddingTop) + icon + num(s.rowGap) + line + num(s.paddingBottom);
  }));
  return tallest + num(styleOf(tablist).borderTopWidth);
}

type Viewport = { readonly width: number; readonly height: number };
type Layout = { readonly toastBottomEdge: number; readonly tabTopEdge: number | null; readonly toastStyle: Style };

function layOut(viewport: Viewport, direction: "ltr" | "rtl", insetBottom: number, withTabs: boolean): Layout {
  mockState.insets = { top: 47, right: 0, bottom: insetBottom, left: 0 };
  mockState.direction = direction;
  mockState.layoutHandlers = [];
  const { ScreenShell } = require("../../../apps/fieldops/src/mobile-v2-shell") as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const view = render(React.createElement(ScreenShell, {
    title: direction === "rtl" ? "المهام" : "Tasks",
    tabs: withTabs
      ? { visibleSections: sections(direction), activeRole: "driver", activeItemId: "mobile-tasks", onPressTab: () => undefined }
      : undefined,
    toast: { id: "t1", message: direction === "rtl" ? "تم الحفظ" : "Saved", kind: "success" },
    onDismissToast: () => undefined,
    children: React.createElement("div"),
  }));
  const frame = view.container.firstElementChild;
  expect(num(styleOf(frame).paddingBottom)).toBe(insetBottom);
  const frameContentBottom = viewport.height - num(styleOf(frame).paddingBottom);

  let tabTopEdge: number | null = null;
  const tablist = view.container.querySelector('[data-role="tablist"]');
  if (withTabs) {
    expect(tablist).not.toBeNull();
    const height = tabBarHeight(tablist as Element);
    act(() => {
      for (const handler of mockState.layoutHandlers) {
        handler({ nativeEvent: { layout: { x: 0, y: frameContentBottom - height, width: viewport.width, height } } });
      }
    });
    tabTopEdge = frameContentBottom - height;
  } else {
    expect(tablist).toBeNull();
  }

  const alert = view.container.querySelector('[data-role="alert"]');
  const wrapper = alert?.closest('[data-pe="none"]');
  expect(wrapper).not.toBeNull();
  const toastStyle = styleOf(wrapper);
  expect(toastStyle.position).toBe("absolute");
  const result = { toastBottomEdge: viewport.height - num(toastStyle.bottom), tabTopEdge, toastStyle };
  view.unmount();
  return result;
}

const VIEWPORTS: ReadonlyArray<readonly [string, Viewport]> = [
  ["390x844", { width: 390, height: 844 }],
  ["1440x900", { width: 1440, height: 900 }],
];
const GAP = MOBILE_V2_SPACING["6xl"];

describe("FieldOps V2 shell toast placement (#1091)", () => {
  const cases = VIEWPORTS.flatMap(([size, viewport]) =>
    (["ltr", "rtl"] as const).flatMap((direction) => [0, 34].map((inset) => [size, direction, inset, viewport] as const)));

  test.each(cases)("%s %s, bottom inset %p: the toast's bottom edge is above the tab bar's top edge", (_size, direction, inset, viewport) => {
    const { toastBottomEdge, tabTopEdge, toastStyle } = layOut(viewport, direction, inset, true);
    expect(tabTopEdge).not.toBeNull();
    expect(toastBottomEdge).toBeLessThan(tabTopEdge as number);
    expect((tabTopEdge as number) - toastBottomEdge).toBe(GAP);
    // Logical insets mirror in RTL; physical ones would not.
    expect(toastStyle.insetInlineStart).toBe(MOBILE_V2_SPACING["4xl"]);
    expect(toastStyle.insetInlineEnd).toBe(MOBILE_V2_SPACING["4xl"]);
    expect(toastStyle.left).toBeUndefined();
    expect(toastStyle.right).toBeUndefined();
  });

  test.each([0, 34])("without a tab bar, bottom inset %p: the toast keeps its 24 px offset above the safe area", (inset) => {
    const { toastBottomEdge, tabTopEdge } = layOut({ width: 390, height: 844 }, "ltr", inset, false);
    expect(tabTopEdge).toBeNull();
    expect(844 - inset - toastBottomEdge).toBe(GAP);
  });
});
