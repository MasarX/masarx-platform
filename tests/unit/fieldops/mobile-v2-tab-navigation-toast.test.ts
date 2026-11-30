/** @jest-environment jsdom */
// #1093: plain tab navigation raises no toast. The shell heading (FxAppBar,
// accessibilityRole="header") carries the destination title, so the test checks
// the selected tab and the heading title after a switch. An action that needs
// feedback keeps its toast. The preview body runs with its real hooks; only its
// returned element tree is read, so no screen is mounted.

import { dirname } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly title: string;
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly onSyncPress: () => void;
  readonly tabs: {
    readonly activeItemId: string;
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type DrawerProps = { readonly onSelectItem: (item: NavItem) => void };
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];

const mockNative = () => ({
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
    const { MOBILE_V2_DEFAULT_DISPLAY_PREFS: prefs } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    const value = {
      isHydrated: true,
      themeKey: "hivis" as const,
      theme: MOBILE_V2_THEMES.hivis,
      prefs,
      locale: prefs.locale,
      direction: prefs.direction,
      density: prefs.density,
      setTheme: () => undefined,
      setLocale: () => undefined,
      setDensity: () => undefined,
      reload: async () => undefined,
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

function latestChildren(): AnyElement[] {
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  return React.Children.toArray(tree.props.children as React.ReactNode)
    .filter((child): child is AnyElement => React.isValidElement(child));
}

function latestShell(): ShellProps {
  const { ScreenShell } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const shell = latestChildren().find((child) => child.type === ScreenShell);
  if (shell === undefined) throw new Error("Expected the screen shell");
  return shell.props as unknown as ShellProps;
}

function latestDrawer(): DrawerProps {
  const { AppDrawer } = require(shellModule) as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
  const drawer = latestChildren().find((child) => child.type === AppDrawer && "onSelectItem" in child.props);
  if (drawer === undefined) throw new Error("Expected the navigation drawer");
  return drawer.props as unknown as DrawerProps;
}

function renderPreview(): ReturnType<typeof render> {
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  return render(React.createElement(MobileV2PreviewScreen));
}

describe("FieldOps V2 tab navigation feedback", () => {
  test.each(["tab bar", "drawer"] as const)(
    "switching tabs from the %s updates the selected tab and heading with no toast",
    (entry) => {
      const view = renderPreview();
      const before = latestShell();
      expect(before.tabs.activeItemId).toBe("mobile-tasks");
      expect(before.title).not.toBe("My route");
      expect(before.toast).toBeNull();
      const route = before.tabs.visibleSections.flatMap((section) => section.items).find((item) => item.id === "mobile-route");
      if (route === undefined) throw new Error("Expected the Route tab in the preview navigation");

      act(() => {
        if (entry === "tab bar") before.tabs.onPressTab(route);
        else latestDrawer().onSelectItem(route);
      });

      const after = latestShell();
      expect(after.tabs.activeItemId).toBe("mobile-route");
      expect(after.title).toBe("My route");
      expect(after.toast).toBeNull();
      view.unmount();
    },
  );

  test("an action that needs feedback still raises its toast", () => {
    const view = renderPreview();
    expect(latestShell().toast).toBeNull();

    act(() => latestShell().onSyncPress());

    expect(latestShell().toast).toMatchObject({ message: "Manual sync triggered", kind: "info" });
    view.unmount();
  });
});
