// #1440: the V2 system chrome takes its style from the one V2 theme mapping
// (toMobileV2SystemChrome), built on the theme-to-native mapping the appearance
// call uses. Light gets dark icons; Dark and Hi-Vis (black background) get
// light icons. On web the browser theme-color follows the V2 theme once it
// loads. The component is run from the preview screen source with its theme
// hook, theme-color report hook and expo-status-bar stubbed.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

import { toMobileV2SystemChrome } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_THEMES, type MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";

type StatusBarProps = { style?: string };

function renderNativeStatusBar(themeKey: MobileV2ThemeKey, isHydrated = true) {
  const path = join(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx");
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
  const webThemeColors: Array<string | null> = [];
  const render = runInNewContext(code, {
    React: { createElement: (_type: unknown, props: StatusBarProps) => props },
    StatusBar: "StatusBar",
    useMobileV2Theme: () => ({ isHydrated, themeKey }),
    toMobileV2SystemChrome,
    useReportMobileWebThemeColor: (color: string | null) => webThemeColors.push(color),
  });
  const props: StatusBarProps = render({ selectedThemeMode: "light", appliedTheme: "light" });
  return { style: props.style, webThemeColors };
}

describe("V2 native status bar style (#1440)", () => {
  it.each<[MobileV2ThemeKey, string]>([
    ["light", "dark"],
    ["dark", "light"],
    ["hivis", "light"],
  ])("%s theme gets %s status-bar icons", (themeKey, style) => {
    expect(renderNativeStatusBar(themeKey).style).toBe(style);
  });

  it.each<MobileV2ThemeKey>(["light", "dark", "hivis"])(
    "%s theme sets the web theme-color to its background once loaded",
    (themeKey) => {
      expect(renderNativeStatusBar(themeKey).webThemeColors).toEqual([MOBILE_V2_THEMES[themeKey].bg]);
    },
  );

  it("leaves the web theme-color to the app shell until the V2 theme loads", () => {
    const { style, webThemeColors } = renderNativeStatusBar("hivis", false);
    expect(style).toBe("dark");
    expect(webThemeColors).toEqual([null]);
  });
});
