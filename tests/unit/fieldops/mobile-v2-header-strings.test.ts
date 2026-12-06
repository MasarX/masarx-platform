/** @jest-environment jsdom */
// #1760: the signed-in header's subtitles and chips come from the catalog, and
// their numbers follow the display locale: Arabic-Indic digits for ar-SA, Latin
// for ar-AE and English. The preview body runs with its real hooks; only its
// returned element tree is read (same harness as mobile-v2-tab-navigation-toast.test.ts).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as React from "react";
import { act, render } from "@testing-library/react";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const shellModule = "../../../apps/fieldops/src/mobile-v2-shell";
const themeContextModule = "../../../apps/fieldops/src/mobile-v2-theme-context";

type NavItem = { readonly id: string; readonly label: string };
type ShellProps = {
  readonly sub?: string;
  readonly tabs: {
    readonly activeItemId: string;
    readonly visibleSections: ReadonlyArray<{ readonly items: ReadonlyArray<NavItem> }>;
    readonly onPressTab: (item: NavItem) => void;
  };
};
type AnyElement = React.ReactElement<Record<string, unknown>>;

const mockTrees: AnyElement[] = [];
const mockLocale = { current: "en-SA" };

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

describe("FieldOps header subtitles follow the display locale (#1760)", () => {
  test.each([
    ["en-SA", /^[0-9]+ of [0-9]+ for /, /[٠-٩]/, "Settings · support tools"],
    ["ar-SA", /^[٠-٩]+ من [٠-٩]+ لدور /, /[0-9]/, "الإعدادات · أدوات الدعم"],
    ["ar-AE", /^[0-9]+ من [0-9]+ لدور /, /[٠-٩]/, "الإعدادات · أدوات الدعم"],
  ] as const)("%s: the Tasks counts and the More subtitle", (locale, tasksSub, otherDigits, moreSub) => {
    const view = renderPreview(locale);
    const tasks = latestShell();
    expect(tasks.tabs.activeItemId).toBe("mobile-tasks");
    expect(tasks.sub).toMatch(tasksSub);
    expect(tasks.sub).not.toMatch(otherDigits);

    openTab("mobile-more");
    expect(latestShell().sub).toBe(moreSub);
    view.unmount();
  });

  test("no header subtitle or chip is an English literal", () => {
    const source = readFileSync(resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    const region = (from: string, to: string): string => {
      const start = source.indexOf(from);
      const end = source.indexOf(to, start);
      expect({ from, found: start >= 0 && end > start }).toEqual({ from, found: true });
      return source.slice(start, end);
    };
    const header = [region("\n        sub={", "\n        onBack={"), region("\n        right={", "\n        online={online}")]
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    // Prose, as the i18n literal guard reads it: a capitalised word or two words.
    const prose = /^\s*[A-Z][a-z]|[A-Za-z]{2,}\s+[A-Za-z]/;
    const quoted = [...header.matchAll(/"([^"\n]*)"/g)].map((match) => match[1]).filter((text) => prose.test(text));
    const templates = [...header.matchAll(/`([^`]*)`/g)]
      .map((match) => match[1].replace(/\$\{[^}]*\}/g, " "))
      .filter((text) => /[A-Za-z]{2,}/.test(text));
    const jsxText = [...header.matchAll(/^\s*([A-Z][A-Za-z -]*)$/gm)].map((match) => match[1]);
    const rawStates = [...header.matchAll(/\$\{[^}]*\.state\}/g)].map((match) => match[0]);
    expect({ quoted, templates, jsxText, rawStates }).toEqual({ quoted: [], templates: [], jsxText: [], rawStates: [] });
  });

  test("vehicle readback state in the header subtitle is localized and never leaks raw server tokens", () => {
    const { formatMobileV2VehicleReadbackState } =
      require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");

    expect(formatMobileV2VehicleReadbackState("submitted", EN_STRINGS)).toBe("Submitted");
    expect(formatMobileV2VehicleReadbackState("submitted", AR_STRINGS)).toBe("تم الإرسال");
    expect(formatMobileV2VehicleReadbackState("approved", AR_STRINGS)).toBe("مقبولة");
    expect(formatMobileV2VehicleReadbackState("verified", AR_STRINGS)).toBe("تم التحقق");
    expect(formatMobileV2VehicleReadbackState("cleared", AR_STRINGS)).toBe("معتمدة");
    expect(formatMobileV2VehicleReadbackState("uploaded", AR_STRINGS)).toBe("تم الرفع");
    expect(formatMobileV2VehicleReadbackState("pending", AR_STRINGS)).toBe("قيد المراجعة");
    expect(formatMobileV2VehicleReadbackState("rejected", AR_STRINGS)).toBe("مرفوضة");

    for (const unknown of ["unexpected_server_state", "constructor", "__proto__", ""]) {
      expect(formatMobileV2VehicleReadbackState(unknown, EN_STRINGS)).toBe("Needs review");
      expect(formatMobileV2VehicleReadbackState(unknown, AR_STRINGS)).toBe("تحتاج إلى مراجعة");
    }
  });
});
