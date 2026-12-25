/** @jest-environment jsdom */
// The FieldOps V2 shell toast sat over the bottom tab bar (#1091) and then over
// the sticky actions above it ("Start delivery", "Can't deliver"). It now sits at
// the top of the content area, below the app bar and clear of both.
// React Native is replaced by host components that render their props as data
// attributes (as in mobile-v2-tasks-row-layout.test.ts).
import * as React from "react";
import { render } from "@testing-library/react";

import type { MobileV2NavigationSection } from "../../../apps/fieldops/src/mobile-v2-navigation";
import { MOBILE_V2_SPACING, MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

// The shell must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

type Style = Record<string, unknown>;
type Insets = { top: number; right: number; bottom: number; left: number };
type HostProps = {
  readonly children?: unknown;
  readonly style?: unknown;
  readonly accessibilityRole?: string;
  readonly pointerEvents?: string;
};

const mockState: { insets: Insets; direction: "ltr" | "rtl" } = {
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
  direction: "ltr",
};

function flattenStyle(style: unknown): Style {
  if (typeof style === "function") return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return style !== null && typeof style === "object" ? { ...(style as Style) } : {};
}

function host(name: string) {
  return function NativeHost({ children, style, accessibilityRole, pointerEvents }: HostProps): React.ReactElement {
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

describe("FieldOps V2 shell toast placement", () => {
  test.each([["ltr", true], ["rtl", true], ["ltr", false]] as const)("%s, tabs %p: the toast sits at the top of the content, away from bottom actions", (direction, withTabs) => {
    mockState.insets = { top: 47, right: 0, bottom: 34, left: 0 };
    mockState.direction = direction;
    const { ScreenShell } = require("../../../apps/fieldops/src/mobile-v2-shell") as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
    const { container } = render(React.createElement(ScreenShell, {
      title: LABELS[direction][0],
      tabs: withTabs
        ? { visibleSections: sections(direction), activeRole: "driver", activeItemId: "mobile-tasks", onPressTab: () => undefined }
        : undefined,
      toast: { id: "t1", message: "Saved", kind: "success" },
      onDismissToast: () => undefined,
      children: React.createElement("div", { "data-testid": "content" }),
    }));

    const wrapper = container.querySelector('[data-role="alert"]')?.closest('[data-pe="none"]');
    const style = styleOf(wrapper);
    expect(style).toMatchObject({
      position: "absolute",
      top: MOBILE_V2_SPACING.lg,
      // Logical insets mirror in RTL; physical ones would not.
      insetInlineStart: MOBILE_V2_SPACING["4xl"],
      insetInlineEnd: MOBILE_V2_SPACING["4xl"],
    });
    expect(style.bottom).toBeUndefined();
    // Positioned against the content area, so it starts below the app bar.
    expect(wrapper?.parentElement).toBe(container.querySelector('[data-testid="content"]')?.parentElement);
    expect(container.querySelectorAll('[data-role="tablist"]')).toHaveLength(withTabs ? 1 : 0);
  });
});
