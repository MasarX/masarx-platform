/** @jest-environment jsdom */
// #1440: one writer sets the web theme-color from the active theme. The app
// theme holds it until the V2 status bar (run from the preview screen source)
// reports its hydrated V2 theme through the real V2 theme provider; the V2
// theme then holds it, whatever the app theme does, until the V2 shell
// unmounts. Nothing is written while the V2 theme loads.

import * as React from "react";
import { act, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { MobileDisplayPolicy } from "../../../apps/fieldops/src/mobile-shell-display";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { MOBILE_V2_KV_KEYS, toMobileV2SystemChrome } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MobileV2ThemeProvider,
  useMobileV2Theme,
  type MobileV2ThemeContextValue,
} from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES, type MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileWebThemeColorHost, useReportMobileWebThemeColor } from "../../../apps/fieldops/src/mobile-web-theme-color";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

const appLight = getTokensForTheme("light", "web").color.pageBg;
const appDark = getTokensForTheme("dark", "web").color.pageBg;

type StatusBarProps = { readonly selectedThemeMode?: string; readonly appliedTheme?: string };

// The real MobileV2NativeStatusBar, compiled from the preview screen source with only expo-status-bar stubbed.
const V2StatusBar: React.FC<StatusBarProps> = (() => {
  const path = resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx");
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const component = source.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "MobileV2NativeStatusBar",
  );
  if (!component) throw new Error("MobileV2NativeStatusBar is missing");
  const code = ts.transpileModule(`(${component.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    fileName: "status-bar.tsx",
  }).outputText;
  return runInNewContext(code, {
    React,
    StatusBar: () => null,
    useMobileV2Theme,
    toMobileV2SystemChrome,
    useReportMobileWebThemeColor,
  });
})();

function storage(savedTheme: MobileV2ThemeKey | null, loading = false): MobileStorageAdapter {
  return {
    getItem: (key) => (loading ? new Promise<null>(() => undefined) : Promise.resolve(key === MOBILE_V2_KV_KEYS.theme ? savedTheme : null)),
    setItem: async () => undefined,
    removeItem: async () => undefined,
  };
}

let v2Theme: MobileV2ThemeContextValue | null = null;
function ThemeProbe(): null {
  v2Theme = useMobileV2Theme();
  return null;
}

function shell(appThemeColor: string, v2?: { storage: MobileStorageAdapter; displayPolicy?: MobileDisplayPolicy }) {
  return React.createElement(MobileWebThemeColorHost, {
    appThemeColor,
    children: v2
      ? React.createElement(MobileV2ThemeProvider, {
          storage: v2.storage,
          displayPolicy: v2.displayPolicy,
          children: [
            React.createElement(V2StatusBar, { key: "bar", selectedThemeMode: "system", appliedTheme: "light" }),
            React.createElement(ThemeProbe, { key: "probe" }),
          ],
        })
      : null,
  });
}

function themeColor(): string | null | undefined {
  return document.querySelector('meta[name="theme-color"]')?.getAttribute("content");
}

// Render, then let the V2 provider's storage load settle.
async function mount(element: React.ReactElement) {
  const settle = () => new Promise((done) => setTimeout(done, 0));
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(element);
    await settle();
  });
  return {
    rerender: async (next: React.ReactElement) =>
      act(async () => {
        view!.rerender(next);
        await settle();
      }),
  };
}

beforeEach(() => {
  v2Theme = null;
  document.head.innerHTML = '<meta name="theme-color" content="#123456" />';
});

describe("web theme-color, one writer (#1440)", () => {
  it("boot: the app theme sets it before any V2 shell and follows an app theme change", async () => {
    const view = await mount(shell(appLight));
    expect(themeColor()).toBe(appLight);
    await view.rerender(shell(appDark));
    expect(themeColor()).toBe(appDark);
  });

  it.each<MobileV2ThemeKey>(["light", "dark", "hivis"])("the hydrated V2 %s theme sets its background", async (themeKey) => {
    await mount(shell(appLight, { storage: storage(themeKey) }));
    expect(themeColor()).toBe(MOBILE_V2_THEMES[themeKey].bg);
  });

  it("theme change: follows the driver's V2 theme choice", async () => {
    await mount(shell(appLight, { storage: storage("light") }));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.light.bg);
    await act(async () => v2Theme!.setTheme("hivis"));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.hivis.bg);
  });

  it("an app theme change does not overwrite the V2 theme, as while the app cache loads", async () => {
    const view = await mount(shell(appLight, { storage: storage("hivis") }));
    await view.rerender(shell(appDark, { storage: storage("hivis") }));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.hivis.bg);
  });

  it("V2 shell unmount while signed in: the bar returns to the app theme", async () => {
    const v2 = { storage: storage("hivis") };
    const view = await mount(shell(appLight, v2));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.hivis.bg);
    await view.rerender(shell(appLight));
    expect(themeColor()).toBe(appLight);
  });

  it("V2 theme loading: nothing is written until it hydrates", async () => {
    const view = await mount(shell(appLight));
    const loading = { storage: storage(null, true) };
    await view.rerender(shell(appLight, loading));
    await view.rerender(shell(appDark, loading));
    expect(v2Theme!.isHydrated).toBe(false);
    expect(themeColor()).toBe(appLight);
  });

  it("forced tenant theme: the bar shows the forced theme, not the saved one", async () => {
    const forcedDark: MobileDisplayPolicy = {
      enabled: true,
      allowedLocales: ["en", "ar"],
      defaultLocale: "en",
      allowLocaleSelect: true,
      allowedThemes: ["dark"],
      defaultTheme: "dark",
      allowThemeSelect: false,
      allowDirectionOverride: false,
    };
    await mount(shell(appLight, { storage: storage("light"), displayPolicy: forcedDark }));
    expect(v2Theme!.themeKey).toBe("dark");
    expect(themeColor()).toBe(MOBILE_V2_THEMES.dark.bg);
  });
});
