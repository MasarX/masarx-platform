/** @jest-environment jsdom */
// #1440: the web build's browser theme-color follows the shell theme. The V2
// system chrome mapping gives each V2 theme its background, the one writer
// (MobileWebThemeColorHost) writes every theme-color meta on web only, and the
// static first-paint values (one per system colour scheme) equal the page
// background token of the boot screen in that scheme, so a cold load never
// shows a bar or page in the other scheme's colour. Rendered with the real V2
// provider in mobile-web-theme-color-writer-1440.test.ts.

import { render } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { Platform } from "react-native";

import { getFieldOpsThemeTokens, getTokensForTheme, resolveAppliedFieldOpsTheme } from "../../../apps/fieldops/src/mobile-theme";
import { toMobileV2SystemChrome } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES, type MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileWebThemeColorHost } from "../../../apps/fieldops/src/mobile-web-theme-color";

jest.mock("react-native", () => ({ Platform: { OS: "web" } }));

const fieldopsDir = resolve(__dirname, "../../../apps/fieldops");
type Scheme = "light" | "dark";
const SCHEMES: readonly Scheme[] = ["light", "dark"];
// The page background of the first painted screen in each system scheme: the sign-in and loading screens in the system app theme.
const bootPageBg = (scheme: Scheme) => getTokensForTheme(scheme, "web").color.pageBg.toLowerCase();
const initialMeta = { light: "#123456", dark: "#654321" };

function themeColors(): (string | null)[] {
  return Array.from(document.querySelectorAll('meta[name="theme-color"]')).map((meta) => meta.getAttribute("content"));
}

beforeEach(() => {
  (Platform as { OS: string }).OS = "web";
  document.head.innerHTML = SCHEMES.map(
    (scheme) => `<meta name="theme-color" media="(prefers-color-scheme: ${scheme})" content="${initialMeta[scheme]}" />`,
  ).join("");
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
  it("sets the app theme colour on every scheme's meta and renders only its children", () => {
    const { container } = render(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.hivis.bg }));
    expect(themeColors()).toEqual([MOBILE_V2_THEMES.hivis.bg, MOBILE_V2_THEMES.hivis.bg]);
    expect(container.innerHTML).toBe("");
  });

  it("writes nothing off web", () => {
    (Platform as { OS: string }).OS = "ios";
    const view = render(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.light.bg }));
    view.unmount();
    expect(themeColors()).toEqual([initialMeta.light, initialMeta.dark]);
  });

  it("unmounted (a crash screen in the system theme): each scheme's first-paint value returns", () => {
    const view = render(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.hivis.bg }));
    view.rerender(createElement(MobileWebThemeColorHost, { appThemeColor: MOBILE_V2_THEMES.dark.bg }));
    expect(themeColors()).toEqual([MOBILE_V2_THEMES.dark.bg, MOBILE_V2_THEMES.dark.bg]);
    view.unmount();
    expect(themeColors()).toEqual([initialMeta.light, initialMeta.dark]);
  });

  it("is the only code in the FieldOps app that writes the theme-color", () => {
    // Recursive: a writer in src/components or src/screens counts too.
    const src = (readdirSync(resolve(fieldopsDir, "src"), { recursive: true }) as string[])
      .map((file) => `src/${file.replace(/\\/g, "/")}`)
      .filter((file) => /\.[jt]sx?$/.test(file));
    expect(src).toEqual(expect.arrayContaining(["src/mobile-web-theme-color.ts", expect.stringMatching(/^src\/(components|screens)\//)]));
    const writers = ["App.tsx", ...src].filter((file) =>
      /name=\\?["']?theme-color|["']theme-color["']/.test(readFileSync(resolve(fieldopsDir, file), "utf8")),
    );
    expect(writers).toEqual(["src/mobile-web-theme-color.ts"]);
  });
});

describe("first-paint values match the boot screen in each system scheme (#1440)", () => {
  const html = readFileSync(resolve(fieldopsDir, "public/index.html"), "utf8");

  it("index.html has one theme-color per scheme, the boot screen's page background", () => {
    expect(html.match(/name="theme-color"/g)).toHaveLength(2);
    const metas = [...html.matchAll(/<meta name="theme-color" media="\(prefers-color-scheme: (light|dark)\)" content="([^"]+)"/g)]
      .map((match) => [match[1], match[2]?.toLowerCase()]);
    expect(metas).toEqual(SCHEMES.map((scheme) => [scheme, bootPageBg(scheme)]));
  });

  it("index.html paints the page body in each scheme's page background before JS runs", () => {
    const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    const [base, dark] = style.split("@media (prefers-color-scheme: dark)");
    const bodyBg = (css: string | undefined) => css?.match(/body \{[^}]*background-color: ([^;]+);/)?.[1]?.toLowerCase();
    expect(bodyBg(base)).toBe(bootPageBg("light"));
    expect(bodyBg(dark)).toBe(bootPageBg("dark"));
  });

  it.each(SCHEMES)("config-error screens on a %s device paint that scheme's first-paint value", (scheme) => {
    // App() renders the config-error screens and the crash screen outside MobileThemeBoot, in the system theme.
    const app = readFileSync(resolve(fieldopsDir, "App.tsx"), "utf8");
    expect(app).toMatch(/export default function App\(\) \{\s*const systemColorScheme = useColorScheme\(\);\s*const selectedThemeMode = "system";/);
    expect(getFieldOpsThemeTokens(resolveAppliedFieldOpsTheme("system", scheme), "web").color.pageBg.toLowerCase()).toBe(bootPageBg(scheme));
  });

  it("manifest theme_color and background_color are the light boot screen's page background (a manifest has no per-scheme value)", () => {
    const manifest = JSON.parse(readFileSync(resolve(fieldopsDir, "public/manifest.json"), "utf8"));
    expect(manifest.theme_color.toLowerCase()).toBe(bootPageBg("light"));
    expect(manifest.background_color.toLowerCase()).toBe(bootPageBg("light"));
  });
});
