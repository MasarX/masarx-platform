/** @jest-environment jsdom */
// #1968: FieldOps Outbox shell header title, localized active/queued +
// online/offline/syncing subtitle with locale digits, manual sync toasts,
// and live-route MobileV2SyncQueueScreen mount without onToggleConnectivity.
import { dirname } from "node:path";
import * as React from "react";
import { act, cleanup, render } from "@testing-library/react";

import {
  AR_STRINGS,
  EN_STRINGS,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_NAV_PAYLOAD } from "../../../apps/fieldops/src/fixtures/mobile-v2-nav-fixtures";
import type { MobileV2LocaleCode } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { parseMobileV2NavigationPayload } from "../../../apps/fieldops/src/mobile-v2-navigation";
import type { MobileV2Connectivity, MobileV2OutboxDisplayEntry } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import type { MobileV2SyncQueueScreenProps } from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";

const rpcModule = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

const NAV_WITH_OUTBOX = parseMobileV2NavigationPayload({
  apps: {
    mobile: {
      sections: [
        ...MOBILE_V2_PREVIEW_NAV_PAYLOAD.apps.mobile.sections,
        {
          id: "v2-outbox-test",
          label: "Outbox",
          items: [
            {
              id: "mobile-outbox",
              label: "Outbox",
              label_ar: "صندوق الصادر",
              href: "/mobile/outbox",
              capability: "tasks.read",
              icon: "sync",
            },
          ],
        },
      ],
    },
  },
});

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly title: string;
  readonly sub?: string;
  readonly toast: { readonly message: string; readonly kind?: string } | null;
  readonly onSyncPress: () => void;
  readonly children?: React.ReactNode;
};
type DrawerProps = { readonly onSelectItem: (item: NavItem) => void };
type AnyElement = React.ReactElement<Record<string, unknown>>;

interface BodyOverrides {
  readonly timeZone?: string | null;
  readonly connectivity?: MobileV2Connectivity;
  readonly outboxEntries?: ReadonlyArray<MobileV2OutboxDisplayEntry>;
  readonly onManualSync?: () => void | Promise<void>;
}

const mockTrees: AnyElement[] = [];
let activeLocale = "en-SA";
let bodyOverrides: BodyOverrides | undefined;

const mockNative = () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
});

beforeAll(() => {
  // The screen must share the renderer's React instance.
  jest.doMock(
    require.resolve("react", { paths: [dirname(require.resolve(previewModule))] }),
    () => jest.requireActual("react"),
  );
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
  jest.doMock(rpcModule, () => {
    const actual = jest.requireActual(rpcModule) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
    return {
      ...actual,
      useFieldopsNavigationRpc: (options: Parameters<typeof actual.useFieldopsNavigationRpc>[0]) => ({
        ...actual.useFieldopsNavigationRpc(options),
        data: NAV_WITH_OUTBOX,
      }),
    };
  });
  jest.doMock(themeContextModule, () => {
    const actual = jest.requireActual(themeContextModule) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    const { MOBILE_V2_THEMES } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const {
      MOBILE_V2_DEFAULT_DISPLAY_PREFS: basePrefs,
    } = jest.requireActual("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    function CapturePreviewBody({ children }: React.PropsWithChildren): null {
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the preview body");
      }
      const renderBody = body.type as (props: unknown) => AnyElement;
      const mergedProps = bodyOverrides === undefined ? body.props : { ...(body.props as object), ...bodyOverrides };
      mockTrees.push(renderBody(mergedProps));
      return null;
    }
    return {
      ...actual,
      MobileV2ThemeProvider: ({ children }: React.PropsWithChildren) => {
        const direction = resolveDirectionForLocale(resolveLocaleCode(activeLocale));
        const prefs = { ...basePrefs, locale: activeLocale as MobileV2LocaleCode, direction };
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
        return React.createElement(
          actual.__INTERNAL_MOBILE_V2_THEME.Context.Provider,
          { value },
          React.createElement(CapturePreviewBody, null, children),
        );
      },
    };
  });
});

afterEach(() => {
  cleanup();
  bodyOverrides = undefined;
  activeLocale = "en-SA";
  mockTrees.length = 0;
});

function latestChildren(): AnyElement[] {
  const tree = mockTrees.at(-1);
  if (tree === undefined) throw new Error("Expected a rendered preview body");
  return React.Children.toArray(tree.props.children as React.ReactNode).filter(
    (child): child is AnyElement => React.isValidElement(child),
  );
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

function findSyncQueueScreen(node: React.ReactNode): MobileV2SyncQueueScreenProps | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<Record<string, unknown>>(child)) continue;
    if (typeof child.type === "function" && child.type.name === "MobileV2SyncQueueScreen") {
      return child.props as unknown as MobileV2SyncQueueScreenProps;
    }
    const match = findSyncQueueScreen(child.props.children as React.ReactNode);
    if (match !== undefined) return match;
  }
  return undefined;
}

function renderOutboxShell(locale: string, overrides?: BodyOverrides): ReturnType<typeof render> {
  activeLocale = locale;
  bodyOverrides = overrides;
  mockTrees.length = 0;
  const { MobileV2PreviewScreen } = require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(React.createElement(MobileV2PreviewScreen));
  act(() => {
    latestDrawer().onSelectItem({ id: "mobile-outbox", label: "Outbox" });
  });
  return view;
}

describe("FieldOps V2 Outbox shell header, subtitle, mount and manual sync toasts (#1968)", () => {
  test.each([
    ["en-SA", EN_STRINGS.outbox, "2 to send, online"],
    ["ar-SA", AR_STRINGS.outbox, "تغييران للإرسال، متصل"],
    ["ar-AE", AR_STRINGS.outbox, "تغييران للإرسال، متصل"],
  ] as const)(
    "renders localized Outbox title, active+online subtitle and unwired-toggle-free mount in %s",
    (locale, copy, expectedSub) => {
      const view = renderOutboxShell(locale, {
        timeZone: "Asia/Riyadh",
        connectivity: { online: true, queueCount: 0, syncing: false },
        outboxEntries: [
          { id: "o-1", label: "Row 1", status: "queued", ageMin: 1 },
          { id: "o-2", label: "Row 2", status: "queued", ageMin: 2 },
        ],
      });

      const shell = latestShell();
      expect(shell.title).toBe(copy.title);
      expect(shell.sub).toBe(expectedSub);

      const screenProps = findSyncQueueScreen(shell.children);
      expect(screenProps).toBeDefined();
      expect(screenProps?.onToggleConnectivity).toBeUndefined();
      expect(screenProps?.locale).toBe(locale);
      expect(screenProps?.timeZone).toBe("Asia/Riyadh");
      expect(typeof screenProps?.onFlushNow).toBe("function");
      view.unmount();
    },
  );

  test.each([
    ["en-SA", "To send: 47, offline"],
    ["ar-SA", "للإرسال: ٤٧، غير متصل"],
    ["ar-AE", "للإرسال: 47، غير متصل"],
  ] as const)("renders localized queued+offline subtitle with locale digits in %s", (locale, expectedSub) => {
    const view = renderOutboxShell(locale, {
      connectivity: { online: false, queueCount: 47, syncing: false },
      outboxEntries: [],
    });

    expect(latestShell().sub).toBe(expectedSub);
    view.unmount();
  });

  test.each([
    ["en-SA", EN_STRINGS.outbox],
    ["ar-SA", AR_STRINGS.outbox],
  ] as const)("localizes preview and live manual sync toasts in %s", async (locale, copy) => {
    const previewView = renderOutboxShell(locale, {
      connectivity: { online: true, queueCount: 1, syncing: false },
      outboxEntries: [],
    });
    act(() => latestShell().onSyncPress());
    expect(latestShell().toast).toMatchObject({
      message: copy.manualSyncTriggeredToast,
      kind: "info",
    });
    previewView.unmount();

    let rejectSync: ((reason?: unknown) => void) | undefined;
    const onManualSync = jest.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSync = reject;
        }),
    );
    const liveView = renderOutboxShell(locale, {
      connectivity: { online: true, queueCount: 1, syncing: false },
      outboxEntries: [],
      onManualSync,
    });

    act(() => latestShell().onSyncPress());
    expect(latestShell().toast).toMatchObject({
      message: copy.syncingToast,
      kind: "info",
    });

    await act(async () => {
      rejectSync?.(new Error("network offline"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestShell().toast).toMatchObject({
      message: copy.syncFailedToast,
      kind: "danger",
    });
    liveView.unmount();
  });
});
