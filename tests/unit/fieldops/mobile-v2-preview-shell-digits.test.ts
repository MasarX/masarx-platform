/** @jest-environment jsdom */
// #1761: the preview shell shows its numbers with the display locale. The
// shell renders with its real hooks in `ar`, `ar-AE` and `en`, opens the COD
// ledger and reads the subtitle it gives the screen shell: the cash stop count
// and the expected amount (7 stops, 4,300 SAR in the showcase ledger). The
// digits are literals. The same shell renders the Today tab's fixture ETAs.
// The test reads the element tree without mounting the child screens.

import { dirname } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import type { MobileV2NavigationItem, MobileV2NavigationSection } from "../../../apps/fieldops/src/mobile-v2-navigation";
import type { MobileV2TodayScreenProps } from "../../../apps/fieldops/src/mobile-v2-today-screen";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const navigationFixtureModule = "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly children?: React.ReactNode;
  readonly sub?: string;
  readonly tabs: {
    readonly activeItemId: string;
    readonly visibleSections: ReadonlyArray<MobileV2NavigationSection>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];
let mockLocale = "en";

const mockNative = () => ({
  Platform: { OS: "android", Version: 35 }, Pressable: "Pressable", ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 }, Text: "Text", View: "View",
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
  jest.doMock("expo-crypto", () => ({ CryptoDigestAlgorithm: { SHA256: "SHA-256" }, digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)) }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({ SafeAreaProvider: ({ children }: React.PropsWithChildren) => children }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => ({ getItem: async () => null, setItem: async () => undefined }),
  }));
  jest.doMock(navigationFixtureModule, () => {
    const actual = jest.requireActual(navigationFixtureModule) as typeof import("../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures");
    // Supply the registered driver Today tab, which the showcase fixture omits.
    const today: MobileV2NavigationItem = {
      id: "mobile-today",
      label: "Today",
      labelAr: "اليوم",
      href: "/mobile/today",
      capability: "tasks.read",
      icon: "calendar",
      roles: ["driver"],
      defaultHome: false,
      disabledReason: null,
    };
    return {
      ...actual,
      MOBILE_V2_PREVIEW_NAV: actual.MOBILE_V2_PREVIEW_NAV.map((section) =>
        section.id === "v2-home" ? { ...section, items: [...section.items, today] } : section,
      ),
    };
  });
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    const value = {
      isHydrated: true, themeKey: "hivis" as const, theme: MOBILE_V2_THEMES.hivis,
      get prefs() { return { ...prefs, locale: mockLocale }; },
      get locale() { return mockLocale; },
      direction: prefs.direction, density: prefs.density,
      setTheme: () => undefined, setLocale: () => undefined, setDensity: () => undefined, reload: async () => undefined,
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
          { value },
          React.createElement(CapturePreviewBody, null, children),
        ),
    };
  });
});

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  const shell = React.Children.toArray(tree.props.children as React.ReactNode)
    .find((child): child is AnyElement => React.isValidElement(child) && child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

const ROWS = [
  ["en", EN_STRINGS.cashDrop.ledgerSubtitle, "7", "4,300 SAR"],
  ["ar-AE", AR_STRINGS.cashDrop.ledgerSubtitle, "7", "4,300 SAR"],
  ["ar", AR_STRINGS.cashDrop.ledgerSubtitle, "٧", "٤٬٣٠٠ SAR"],
] as const;

test.each(ROWS)("the COD ledger subtitle shows %s digits", (locale, subtitle, count, amount) => {
  mockLocale = locale;
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  act(() => latestShell().tabs.onPressTab({ id: "mobile-cod-ledger", label: "COD" }));
  expect(latestShell().sub).toBe(subtitle.replace("{count}", count).replace("{amount}", amount));
  view.unmount();
});

test.each([
  ["en", "Waiting: 3"],
  ["ar-AE", "في الانتظار: 3"],
  ["ar", "في الانتظار: ٣"],
] as const)("the hub pickup queue subtitle shows %s digits", (locale, subtitle) => {
  mockLocale = locale;
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  act(() => latestShell().tabs.onPressTab({ id: "mobile-hub-pickup", label: "Hub pickup" }));
  expect(latestShell().sub).toBe(subtitle);
  view.unmount();
});

function findTodayScreen(
  children: React.ReactNode,
  screen: React.ComponentType<MobileV2TodayScreenProps>,
): React.ReactElement<MobileV2TodayScreenProps> | undefined {
  for (const child of React.Children.toArray(children)) {
    if (!React.isValidElement<MobileV2TodayScreenProps & { children?: React.ReactNode }>(child)) continue;
    if (child.type === screen) return child;
    const nested = findTodayScreen(child.props.children, screen);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

test.each([
  ["en", "3:42 PM", "2:00 PM"],
  ["ar-AE", "3:42 م", "2:00 م"],
  ["ar", "٣:٤٢ م", "٢:٠٠ م"],
] as const)("the preview shell passes %s ETA digits to Today", (locale, finish, activeSla) => {
  mockLocale = locale;
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const { MobileV2TodayScreen } =
    require("../../../apps/fieldops/src/mobile-v2-today-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-today-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  const { tabs } = latestShell();
  const todayTab = tabs.visibleSections
    .flatMap((section) => section.items)
    .find((item) => item.id === "mobile-today");
  if (todayTab === undefined) throw new Error("Expected Today in the preview navigation");
  act(() => tabs.onPressTab(todayTab));
  const shell = latestShell();
  expect(shell.tabs.activeItemId).toBe(todayTab.id);
  const today = findTodayScreen(shell.children, MobileV2TodayScreen);
  if (today === undefined) throw new Error("Expected the Today screen");
  expect(today.props.etaFinish).toBe(finish);
  expect(today.props.activeStop?.sla).toBe(activeSla);
  view.unmount();
});
