/** @jest-environment jsdom */

// #1470: the V2 shell can render before its signed-in cache is ready (on web,
// the cache starts only after the scope binds). The shell boot drops a theme
// report until then, so the V2 theme provider must report again once the cache
// is ready, or the shell keeps the tenant default instead of the driver's
// theme. The boot runs as written in App.tsx, up to its JSX; the provider is
// the real one.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { render, waitFor } from "@testing-library/react";
import * as ts from "typescript";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import {
  type MobileDisplayPolicy,
  type MobileThemeMode,
  normalizeMobileDisplayPolicy,
  resolveEffectiveTheme,
  toAppearanceColorScheme,
} from "../../../apps/fieldops/src/mobile-shell-display";

type ShellThemeContextValue = import("../../../apps/fieldops/src/mobile-theme-context").ThemeContextValue;
type V2ThemeContextValue = import("../../../apps/fieldops/src/mobile-v2-theme-context").MobileV2ThemeContextValue;

const FIELDOPS = join(__dirname, "../../../apps/fieldops");

const mockSetColorScheme = jest.fn();
const mockNative = () => ({
  Appearance: { setColorScheme: (scheme: string) => mockSetColorScheme(scheme) },
  I18nManager: { isRTL: false, allowRTL: () => undefined, forceRTL: () => undefined },
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the provider.
  }
});

beforeEach(() => mockSetColorScheme.mockClear());

type CacheStore = Pick<NonNullable<ShellThemeContextValue["legacyThemeStore"]>, "get" | "remove">;

/** MobileThemeBoot's hooks from App.tsx (every statement before its JSX return), with display-only helpers stubbed. */
function loadShellBoot(): (cacheStore: CacheStore, cacheReady: boolean, displayPolicy: MobileDisplayPolicy) => {
  themeContextValue: ShellThemeContextValue;
  selectedThemeMode: MobileThemeMode;
} {
  const appPath = join(FIELDOPS, "App.tsx");
  const app = ts.createSourceFile(appPath, readFileSync(appPath, "utf8"), ts.ScriptTarget.Latest, true);
  const boot = app.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "MobileThemeBoot",
  );
  const statements = boot?.body?.statements ?? [];
  if (statements.length === 0 || !ts.isReturnStatement(statements[statements.length - 1])) {
    throw new Error("MobileThemeBoot must end with its JSX return");
  }
  const body = statements.slice(0, -1).map((statement) => statement.getText(app)).join("\n");
  const hook = ts.transpileModule(
    `(cacheStore, cacheReady, displayPolicy) => { ${body}\nreturn { themeContextValue, selectedThemeMode }; }`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return runInNewContext(hook, {
    React: { useState: React.useState, useMemo: React.useMemo, useEffect: React.useEffect },
    useColorScheme: () => null,
    resolveEffectiveTheme,
    resolveAppliedFieldOpsTheme: (mode: MobileThemeMode) => (mode === "light" ? "light" : "dark"),
    getFieldOpsThemeTokens: () => ({}),
    getTokensForTheme: () => ({}),
    createFieldOpsStyles: () => ({}),
    Platform: { OS: "android" },
    Appearance: { setColorScheme: mockSetColorScheme },
    toAppearanceColorScheme,
    logDebugFailure: () => undefined,
  });
}

/** Device storage holding the driver's saved V2 theme. */
function device(theme: string): MobileStorageAdapter {
  const values = new Map<string, string>([["mobile.v2.theme", theme]]);
  return {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => { values.set(key, value); },
    removeItem: async (key) => { values.delete(key); },
  };
}

/** The app cache store, holding no old theme key. */
const cacheStore: CacheStore = { get: async () => null, remove: async () => undefined };

const LIGHT_DEFAULT = normalizeMobileDisplayPolicy({
  display: { allow_theme_select: true, allowed_themes: ["light", "dark"], default_theme: "light" },
});

/** The shell boot above the V2 theme provider, as App.tsx mounts them. */
function mountShell(storage: MobileStorageAdapter) {
  const { ThemeProvider } =
    require("../../../apps/fieldops/src/mobile-theme-context") as typeof import("../../../apps/fieldops/src/mobile-theme-context");
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const useShellBoot = loadShellBoot();
  const seen: { v2: V2ThemeContextValue | null; shell: MobileThemeMode | null } = { v2: null, shell: null };
  function Probe(): null {
    seen.v2 = useMobileV2Theme();
    return null;
  }
  function Boot(props: { readonly cacheReady: boolean }): React.ReactElement {
    const { themeContextValue, selectedThemeMode } = useShellBoot(cacheStore, props.cacheReady, LIGHT_DEFAULT);
    seen.shell = selectedThemeMode;
    return React.createElement(
      ThemeProvider,
      { value: themeContextValue },
      React.createElement(MobileV2ThemeProvider, { storage, displayPolicy: LIGHT_DEFAULT }, React.createElement(Probe)),
    );
  }
  const view = render(React.createElement(Boot, { cacheReady: false }));
  return {
    seen,
    setCacheReady: (cacheReady: boolean) => view.rerender(React.createElement(Boot, { cacheReady })),
    close: () => view.unmount(),
  };
}

describe("FieldOps V2 reports its theme again once the cache is ready (#1470)", () => {
  test("a theme reported before the cache is ready reaches the native appearance after it becomes ready", async () => {
    const shell = mountShell(device("dark"));
    await waitFor(() => expect(shell.seen.v2?.isHydrated).toBe(true));
    expect(shell.seen.v2?.themeKey).toBe("dark");
    // Not ready yet: the shell keeps the tenant default.
    expect(shell.seen.shell).toBe("light");
    expect(mockSetColorScheme).toHaveBeenLastCalledWith("light");

    shell.setCacheReady(true);
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("dark"));
    expect(shell.seen.shell).toBe("dark");
    shell.close();
  });

  test("after a sign-out and sign-in on the same mounted provider, the driver's theme comes back", async () => {
    const shell = mountShell(device("dark"));
    await waitFor(() => expect(shell.seen.v2?.isHydrated).toBe(true));
    shell.setCacheReady(true);
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("dark"));

    shell.setCacheReady(false);
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("light"));
    shell.setCacheReady(true);
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("dark"));
    expect(shell.seen.shell).toBe("dark");
    shell.close();
  });
});
