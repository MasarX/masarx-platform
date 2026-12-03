/** @jest-environment jsdom */
// #1440: the web build's browser theme-color follows the shell theme. The V2
// system chrome mapping gives each V2 theme its background, the one writer
// (MobileWebThemeColorHost) writes the page meta on web only, and the static
// first-paint values equal the light boot screen's page background token, so
// a cold load never flashes black. Rendered with the real V2 provider in
// mobile-web-theme-color-writer-1440.test.ts.

import { render } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { Platform } from "react-native";

import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { toMobileV2SystemChrome } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES, type MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileWebThemeColorHost } from "../../../apps/fieldops/src/mobile-web-theme-color";

jest.mock("react-native", () => ({ Platform: { OS: "web" } }));

const fieldopsDir = resolve(__dirname, "../../../apps/fieldops");
// The page background of the first painted screen: the sign-in and loading screens in the light app theme.
const bootPageBg = getTokensForTheme("light", "web").color.pageBg.toLowerCase();
const initialMeta = "#123456";

function themeColor(): string | null | undefined {
  return document.querySelector('meta[name="theme-color"]')?.getAttribute("content");
}

beforeEach(() => {
  (Platform as { OS: string }).OS = "web";
  document.head.innerHTML = `<meta name="theme-color" content="${initialMeta}" />`;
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

describe("web theme-color writer (#1440)", () => {
  it("sets the app theme colour and renders only its children", () => {
    const { container } = render(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.light.bg }));
    expect(themeColor()).toBe(MOBILE_V2_THEMES.light.bg);
    expect(container.innerHTML).toBe("");
  });

  it("writes nothing off web", () => {
    (Platform as { OS: string }).OS = "ios";
    render(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.light.bg }));
    expect(themeColor()).toBe(initialMeta);
  });

  it("is the only code that writes the theme-color", () => {
    const files = ["App.tsx", ...readdirSync(resolve(fieldopsDir, "src")).filter((file) => /\.tsx?$/.test(file)).map((file) => `src/${file}`)];
    const sources = files.filter((file) => readFileSync(resolve(fieldopsDir, file), "utf8").includes('meta[name="theme-color"]'));
    expect(sources).toEqual(["src/mobile-web-theme-color.ts"]);
  });
});

describe("first-paint values match the light boot screen (#1440)", () => {
  it("index.html theme-color is the boot screen's page background", () => {
    const html = readFileSync(resolve(fieldopsDir, "public/index.html"), "utf8");
    const metas = [...html.matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((match) => match[1]?.toLowerCase());
    expect(metas).toEqual([bootPageBg]);
  });

  it("manifest theme_color and background_color are the boot screen's page background", () => {
    const manifest = JSON.parse(readFileSync(resolve(fieldopsDir, "public/manifest.json"), "utf8"));
    expect(manifest.theme_color.toLowerCase()).toBe(bootPageBg);
    expect(manifest.background_color.toLowerCase()).toBe(bootPageBg);
  });
});
