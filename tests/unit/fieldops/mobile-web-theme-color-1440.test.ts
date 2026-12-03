/** @jest-environment jsdom */
// #1440: the web build's browser theme-color follows the shell theme. The V2
// system chrome mapping gives each V2 theme its background, the hook writes
// the page meta on web only, App.tsx MobileThemeBoot keeps it on the app theme
// until the V2 provider reports, and the static first-paint defaults match the
// default V2 theme (Hi-Vis).

import { render, renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { Platform } from "react-native";
import * as ts from "typescript";

import { toMobileV2SystemChrome } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_DEFAULT_THEME, MOBILE_V2_THEMES, type MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileWebThemeColor, useMobileWebThemeColor } from "../../../apps/fieldops/src/mobile-web-theme-color";

jest.mock("react-native", () => ({ Platform: { OS: "web" } }));

const fieldopsDir = resolve(__dirname, "../../../apps/fieldops");
const defaultBg = MOBILE_V2_THEMES[MOBILE_V2_DEFAULT_THEME].bg.toLowerCase();

function themeColor(): string | null | undefined {
  return document.querySelector('meta[name="theme-color"]')?.getAttribute("content");
}

beforeEach(() => {
  (Platform as { OS: string }).OS = "web";
  document.head.innerHTML = '<meta name="theme-color" content="#000000" />';
});

describe("V2 system chrome mapping (#1440)", () => {
  it.each<[MobileV2ThemeKey, "light" | "dark"]>([
    ["light", "dark"],
    ["dark", "light"],
    ["hivis", "light"],
  ])("%s theme: %s status-bar icons and its background as theme-color", (themeKey, statusBarStyle) => {
    expect(toMobileV2SystemChrome(themeKey)).toEqual({ statusBarStyle, webThemeColor: MOBILE_V2_THEMES[themeKey].bg });
  });
});

describe("web theme-color hook (#1440)", () => {
  it("sets the page theme-color and follows a theme change", () => {
    const { rerender } = renderHook((color: string | null) => useMobileWebThemeColor(color), {
      initialProps: MOBILE_V2_THEMES.light.bg,
    });
    expect(themeColor()).toBe(MOBILE_V2_THEMES.light.bg);
    rerender(MOBILE_V2_THEMES.dark.bg);
    expect(themeColor()).toBe(MOBILE_V2_THEMES.dark.bg);
  });

  it("leaves the theme-color alone for null", () => {
    renderHook(() => useMobileWebThemeColor(null));
    expect(themeColor()).toBe("#000000");
  });

  it("sets it from an element too, rendering nothing", () => {
    const { container } = render(createElement(MobileWebThemeColor, { color: MOBILE_V2_THEMES.hivis.bg }));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.hivis.bg);
    expect(container.innerHTML).toBe("");
  });

  it("writes nothing off web", () => {
    (Platform as { OS: string }).OS = "ios";
    renderHook(() => useMobileWebThemeColor(MOBILE_V2_THEMES.light.bg));
    expect(themeColor()).toBe("#000000");
  });
});

describe("MobileThemeBoot web theme-color (#1440)", () => {
  // Evaluate the color the boot passes to <MobileWebThemeColor> in App.tsx, without its native dependencies.
  function bootThemeColor(cacheReady: boolean, reportedThemeMode: string | null): string | null {
    const appPath = resolve(fieldopsDir, "App.tsx");
    const app = ts.createSourceFile(appPath, readFileSync(appPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const boot = app.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === "MobileThemeBoot",
    );
    let color: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(app) === "MobileWebThemeColor") {
        const attribute = node.attributes.properties.find(
          (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && property.name.getText(app) === "color",
        );
        if (attribute?.initializer && ts.isJsxExpression(attribute.initializer)) color = attribute.initializer.expression;
      }
      ts.forEachChild(node, visit);
    };
    if (boot) visit(boot);
    if (!color) throw new Error("MobileThemeBoot does not set the web theme-color");
    const code = ts.transpileModule(`(cacheReady, reportedThemeMode, themeContextValue) => (${color.getText(app)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return runInNewContext(code, {})(cacheReady, reportedThemeMode, { tokens: { color: { pageBg: "app-page-bg" } } });
  }

  it("follows the app theme while signed out or before the V2 provider reports", () => {
    expect(bootThemeColor(false, null)).toBe("app-page-bg");
    expect(bootThemeColor(true, null)).toBe("app-page-bg");
  });

  it("hands the theme-color to the V2 status bar once the V2 provider reports", () => {
    expect(bootThemeColor(true, "dark")).toBeNull();
  });
});

describe("first-paint defaults match the default V2 theme (#1440)", () => {
  it("index.html theme-color is the default theme background", () => {
    const html = readFileSync(resolve(fieldopsDir, "public/index.html"), "utf8");
    expect(html.match(/<meta name="theme-color" content="([^"]+)"/)?.[1].toLowerCase()).toBe(defaultBg);
  });

  it("manifest theme_color is the default theme background", () => {
    const manifest = JSON.parse(readFileSync(resolve(fieldopsDir, "public/manifest.json"), "utf8"));
    expect(manifest.theme_color.toLowerCase()).toBe(defaultBg);
  });
});
