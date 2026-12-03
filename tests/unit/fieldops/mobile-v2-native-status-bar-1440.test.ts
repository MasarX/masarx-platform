// #1440: the V2 native status bar takes its icon style from the one V2
// theme-to-native mapping (toMobileShellThemeMode) that the appearance call
// uses. Light gets dark icons; Dark and Hi-Vis (black background) get light
// icons. The component is run from the preview screen source with its theme
// hook and expo-status-bar stubbed.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

import { toMobileShellThemeMode } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import type { MobileV2ThemeKey } from "../../../apps/fieldops/src/mobile-v2-themes";

type StatusBarProps = { style?: string };

function loadNativeStatusBar(themeKey: MobileV2ThemeKey): () => StatusBarProps {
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
  const render = runInNewContext(code, {
    React: { createElement: (_type: unknown, props: StatusBarProps) => props },
    StatusBar: "StatusBar",
    useMobileV2Theme: () => ({ isHydrated: true, themeKey }),
    toMobileShellThemeMode,
  });
  return () => render({});
}

describe("V2 native status bar style (#1440)", () => {
  it.each<[MobileV2ThemeKey, string]>([
    ["light", "dark"],
    ["dark", "light"],
    ["hivis", "light"],
  ])("%s theme gets %s status-bar icons", (themeKey, style) => {
    expect(loadNativeStatusBar(themeKey)().style).toBe(style);
  });
});
