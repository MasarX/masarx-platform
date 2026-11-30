/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { useEffect } from "react";
import { Appearance } from "react-native";
import * as ts from "typescript";
import { toAppearanceColorScheme, type MobileThemeMode } from "../../../apps/fieldops/src/mobile-shell-display";

jest.mock("react-native", () => ({ Appearance: { setColorScheme: jest.fn() } }));

const setColorScheme = jest.mocked(Appearance.setColorScheme);

function loadAppearanceEffect(): (mode: MobileThemeMode) => void {
  // Execute the bootstrap effect without loading the app's native dependencies.
  const appPath = resolve(__dirname, "../../../apps/fieldops/App.tsx");
  const app = ts.createSourceFile(appPath, readFileSync(appPath, "utf8"), ts.ScriptTarget.Latest, true);
  const boot = app.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "MobileThemeBoot",
  );
  const effect = boot?.body?.statements.find((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const callee = statement.expression.expression;
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "useEffect";
  });
  if (!effect) throw new Error("MobileThemeBoot appearance effect is missing");

  const hook = ts.transpileModule(`(selectedThemeMode) => { ${effect.getText(app)} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return runInNewContext(hook, { React: { useEffect }, Appearance, toAppearanceColorScheme, logDebugFailure: jest.fn() });
}

const useAppearanceTheme = loadAppearanceEffect();

beforeEach(() => {
  setColorScheme.mockClear();
});

test("applies the system appearance on clean launch", () => {
  renderHook(useAppearanceTheme, { initialProps: "system" });
  expect(setColorScheme.mock.calls).toEqual([["unspecified"]]);
});

test.each(["light", "dark"] as const)("restores the system appearance from %s", (mode) => {
  const { rerender } = renderHook<void, MobileThemeMode>(useAppearanceTheme, { initialProps: mode });
  rerender("system");
  expect(setColorScheme.mock.calls).toEqual([[mode], ["unspecified"]]);
});
