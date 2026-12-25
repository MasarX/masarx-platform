/** @jest-environment jsdom */
// #2177: the signed-in app bar's real right-rail icon actions (Tasks scan,
// Route map) are FxIconButtons in the 36px app-bar action slot, so their tap
// box is at least 44x44 and grows only into the bar's gap and padding. The
// preview body runs with its real hooks; only its returned element tree is
// read (same harness as mobile-v2-header-strings.test.ts).

import { dirname } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";
import { AR_STRINGS, EN_STRINGS, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const primitivesModule = "../../../apps/fieldops/src/mobile-v2-primitives";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly right?: React.ReactNode;
  readonly tabs: {
    readonly activeItemId: string;
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type AnyElement = React.ReactElement<Record<string, unknown>>;
type Style = Readonly<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];
const mockLocale = { current: "en-SA" };

const mockNative = () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }), () => jest.requireActual("react"));
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  const paths = [dirname(require.resolve(previewModule))];
  for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
  jest.doMock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
  }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
    stopBackgroundLocationTracking: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
  }));
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    // One stable context value per locale, so effects keyed on it do not loop.
    const values = new Map<string, object>();
    const valueFor = (locale: string): object => {
      const known = values.get(locale);
      if (known !== undefined) return known;
      const direction = locale.startsWith("ar") ? "rtl" : "ltr";
      const prefs = { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction };
      const value = {
        isHydrated: true,
        themeKey: "hivis",
        theme: MOBILE_V2_THEMES.hivis,
        prefs,
        locale,
        direction,
        density: prefs.density,
        setTheme: () => undefined,
        setLocale: () => undefined,
        setDensity: () => undefined,
        reload: async () => undefined,
      };
      values.set(locale, value);
      return value;
    };
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      // Run the preview body's hooks here and keep its element tree.
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      mockTrees.push(renderBody(body.props));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) =>
        React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value: valueFor(mockLocale.current) as never },
          React.createElement(CapturePreviewBody, null, children),
        ),
    };
  });
});

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const tree = mockTrees.at(-1);
  const shell = React.Children.toArray(tree?.props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function renderPreview(locale: string): ReturnType<typeof render> {
  mockTrees.length = 0;
  mockLocale.current = locale;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  return render(React.createElement(MobileV2PreviewScreen));
}

function openTab(id: string): void {
  const item = latestShell().tabs.visibleSections.flatMap((section) => section.items).find((entry) => entry.id === id);
  if (item === undefined) throw new Error(`Expected the ${id} tab in the preview navigation`);
  act(() => latestShell().tabs.onPressTab(item));
}

/** A numeric style value; the key must be set on that style, so a wrong key or container fails here. */
function num(style: Style, key: string): number {
  expect({ key, type: typeof style[key] }).toEqual({ key, type: "number" });
  return style[key] as number;
}

/** The FxAppBar element tree the shell would draw around this right-rail action. */
function appBarWith(right: AnyElement): AnyElement {
  const { FxAppBar } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const captured: { bar?: AnyElement } = {};
  function Capture(): null {
    captured.bar = FxAppBar({ title: "Synthetic title", right }) as AnyElement;
    return null;
  }
  render(React.createElement(Capture)).unmount();
  if (captured.bar === undefined) throw new Error("Expected the app bar tree");
  return captured.bar;
}

function expectRightRailTapBox(label: string): void {
  const { FxIconButton } = require(primitivesModule) as typeof import("../../../apps/fieldops/src/mobile-v2-primitives");
  const { MIN_TOUCH_TARGET_PX } = require("../../../apps/fieldops/src/mobile-a11y-audit") as typeof import("../../../apps/fieldops/src/mobile-a11y-audit");
  const { MOBILE_V2_DIMENSIONS } = require("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
  const right = latestShell().right;
  if (!React.isValidElement(right)) throw new Error(`Expected a right-rail action for ${label}`);
  const action = right as AnyElement;
  expect(action.type).toBe(FxIconButton);
  expect(action.props.accessibilityLabel).toBe(label);
  expect(action.props.slot).toBe(MOBILE_V2_DIMENSIONS.appBarActionSlot);

  const pressable = FxIconButton(action.props as unknown as import("../../../apps/fieldops/src/mobile-v2-primitives").FxIconButtonProps) as AnyElement;
  const style = pressable.props.style as Style;
  const width = num(style, "minWidth");
  const marginStart = num(style, "marginStart");
  const marginEnd = num(style, "marginEnd");
  expect(width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  expect(num(style, "minHeight")).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  expect([style.alignItems, style.justifyContent]).toEqual(["center", "center"]);
  expect(Object.keys(style).filter((name) => name.startsWith("margin") && name !== "marginStart" && name !== "marginEnd")).toEqual([]);
  // Same slot as before #2177, so the title keeps its width.
  expect(width + marginStart + marginEnd).toBe(MOBILE_V2_DIMENSIONS.appBarActionSlot);
  // The action is the bar's last item: its start faces the bar's column gap
  // after the title, and its end the bar's side padding.
  const bar = appBarWith(action);
  const items = React.Children.toArray(bar.props.children as React.ReactNode).filter(React.isValidElement) as AnyElement[];
  expect(React.Children.toArray(items.at(-1)?.props.children as React.ReactNode)).toEqual([expect.objectContaining({ type: FxIconButton })]);
  const barStyle = bar.props.style as Style;
  expect(-marginStart).toBeLessThanOrEqual(num(barStyle, "columnGap"));
  expect(-marginEnd).toBeLessThanOrEqual(num(barStyle, "paddingHorizontal"));
}

describe.each([
  ["en-SA", EN_STRINGS],
  ["ar-SA", AR_STRINGS],
] as ReadonlyArray<readonly [string, FieldOpsStrings]>)("signed-in app bar right-rail actions in %s (#2177)", (locale, strings) => {
  test("Tasks scan and Route map are 44x44 boxes in the action slot", () => {
    const view = renderPreview(locale);
    expect(latestShell().tabs.activeItemId).toBe("mobile-tasks");
    expectRightRailTapBox(strings.tasksScreen.scanBarcode);

    openTab("mobile-route");
    expect(latestShell().tabs.activeItemId).toBe("mobile-route");
    expectRightRailTapBox(strings.actionAccessibility.openRouteMap);
    view.unmount();
  });
});
