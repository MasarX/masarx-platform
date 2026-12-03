/** @jest-environment jsdom */

// #1471: the FieldOps V2 shell waits for the device policy, which carries the
// tenant display policy, before it mounts the V2 theme provider. Until then the
// provider would see no policy, offer every theme and show the saved one. When
// the policy fails, the driver is not blocked: only the product default theme
// shows until the policy loads. The shell hold, the display policy, the shell
// theme state and the native appearance effect are all run from App.tsx.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";
import * as ts from "typescript";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import {
  type MobileDisplayPolicy,
  type MobileThemeMode,
  normalizeMobileDisplayPolicy,
  resolveEffectiveTheme,
  toAppearanceColorScheme,
} from "../../../apps/fieldops/src/mobile-shell-display";

const APP_PATH = join(__dirname, "../../../apps/fieldops/App.tsx");
const APP = ts.createSourceFile(APP_PATH, readFileSync(APP_PATH, "utf8"), ts.ScriptTarget.Latest, true);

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

function run<T>(source: string, globals: Record<string, unknown>): T {
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(js, globals) as T;
}

function findNode<T extends ts.Node>(match: (node: ts.Node) => node is T, what: string): T {
  let hit: T | undefined;
  const visit = (node: ts.Node): void => {
    if (hit) return;
    if (match(node)) hit = node;
    else ts.forEachChild(node, visit);
  };
  visit(APP);
  if (!hit) throw new Error(`App.tsx: ${what} is missing`);
  return hit;
}

type PolicyQuery = { isLoading: boolean; isPending: boolean; isSuccess: boolean; data: unknown };

/** The condition that holds the session screen instead of the V2 gate, run from App.tsx. */
function loadShellHold(): (shellQuery: PolicyQuery, deviceQuery: PolicyQuery, authorizedThemeScope: boolean) => boolean {
  const gate = findNode(
    (node): node is ts.JsxOpeningElement => ts.isJsxOpeningElement(node) && node.tagName.getText(APP) === "FieldOpsV2Gate",
    "the FieldOpsV2Gate element",
  );
  let ret: ts.Node = gate;
  while (!ts.isReturnStatement(ret)) ret = ret.parent;
  const block = ret.parent as ts.Block;
  const hold = block.statements[block.statements.indexOf(ret as ts.ReturnStatement) - 1];
  if (!hold || !ts.isIfStatement(hold)) throw new Error("App.tsx: the hold before the V2 gate is missing");
  return run(
    `(mobileShellPolicyQuery, devicePolicyQuery, authorizedThemeScope) => Boolean(${hold.expression.getText(APP)})`,
    {},
  );
}

/** The display policy the shell hands to the V2 theme provider, run from App.tsx. */
function loadDisplayPolicy(): (authorizedThemeScope: boolean, devicePolicyQuery: PolicyQuery) => MobileDisplayPolicy {
  const memo = findNode(
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && node.name.getText(APP) === "displayPolicy" &&
      Boolean(node.initializer?.getText(APP).includes("devicePolicyQuery")),
    "the displayPolicy memo",
  );
  const asRecord = findNode(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "asRecord",
    "asRecord",
  );
  const factory = (memo.initializer as ts.CallExpression).arguments[0].getText(APP);
  return run(`${asRecord.getText(APP)}\n(authorizedThemeScope, devicePolicyQuery) => (${factory})()`, {
    normalizeMobileDisplayPolicy,
  });
}

function bootStatements(): readonly ts.Statement[] {
  return findNode(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "MobileThemeBoot",
    "MobileThemeBoot",
  ).body?.statements ?? [];
}

/** MobileThemeBoot's reported-theme state and theme choice, run from App.tsx. */
function loadShellThemeState(): (cacheReady: boolean, displayPolicy: MobileDisplayPolicy) => {
  selectedThemeMode: MobileThemeMode;
  setReportedThemeMode: (mode: MobileThemeMode | null) => void;
} {
  const statements = bootStatements();
  const end = statements.findIndex(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations[0].name.getText(APP) === "selectedThemeMode",
  );
  if (end < 0) throw new Error("App.tsx: MobileThemeBoot selectedThemeMode memo is missing");
  const body = statements.slice(0, end + 1).map((statement) => statement.getText(APP)).join("\n");
  return run(`(cacheReady, displayPolicy) => { ${body}\nreturn { selectedThemeMode, setReportedThemeMode }; }`, {
    React: { useState: React.useState, useMemo: React.useMemo },
    useColorScheme: () => null,
    resolveEffectiveTheme,
  });
}

/** MobileThemeBoot's native appearance effect, run from App.tsx. */
function loadShellAppearanceEffect(): (selectedThemeMode: MobileThemeMode) => void {
  const effect = bootStatements().find((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const callee = statement.expression.expression;
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "useEffect";
  });
  if (!effect) throw new Error("App.tsx: MobileThemeBoot appearance effect is missing");
  return run(`(selectedThemeMode) => { ${effect.getText(APP)} }`, {
    React: { useEffect: React.useEffect },
    Appearance: { setColorScheme: mockSetColorScheme },
    toAppearanceColorScheme,
    logDebugFailure: () => undefined,
  });
}

const shellHold = loadShellHold();
const displayPolicyFor = loadDisplayPolicy();
const useShellTheme = loadShellThemeState();
const useShellAppearance = loadShellAppearanceEffect();

const SHELL_READY: PolicyQuery = { isLoading: false, isPending: false, isSuccess: true, data: { value: { v2_enabled: true } } };
const LOADING: PolicyQuery = { isLoading: true, isPending: true, isSuccess: false, data: undefined };
/** Pending but not fetching: paused offline, or a disabled query. */
const PAUSED: PolicyQuery = { isLoading: false, isPending: true, isSuccess: false, data: undefined };
/** Failed after its retries: no longer pending, and no policy. */
const FAILED: PolicyQuery = { isLoading: false, isPending: false, isSuccess: false, data: undefined };
const FORCED_LIGHT: PolicyQuery = {
  isLoading: false,
  isPending: false,
  isSuccess: true,
  data: { value: { display: { allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" } } },
};

/** Device storage holding a saved V2 theme. */
function device(theme: string): MobileStorageAdapter {
  const values = new Map<string, string>([["mobile.v2.theme", theme]]);
  return {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => { values.set(key, value); },
    removeItem: async (key) => { values.delete(key); },
  };
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

/**
 * Mounts the shell's theme boot with the real V2 theme provider, as App.tsx
 * wires them, and records what it shows: the shell theme mode, whether the V2
 * shell is mounted, and each hydrated V2 theme with the themes it offers.
 */
function mountBoot(storage: MobileStorageAdapter, deviceQuery: PolicyQuery) {
  const { ThemeProvider } =
    require("../../../apps/fieldops/src/mobile-theme-context") as typeof import("../../../apps/fieldops/src/mobile-theme-context");
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const shown: MobileThemeMode[] = [];
  const rendered: string[] = [];
  const offered: (readonly string[] | undefined)[] = [];
  const mounted: boolean[] = [];

  function Probe(): null {
    const theme = useMobileV2Theme();
    if (theme.isHydrated) {
      rendered.push(theme.themeKey);
      offered.push(theme.availableThemeKeys);
    }
    return null;
  }
  function Boot(props: { readonly deviceQuery: PolicyQuery }): React.ReactElement {
    const displayPolicy = React.useMemo(() => displayPolicyFor(true, props.deviceQuery), [props.deviceQuery]);
    const shell = useShellTheme(true, displayPolicy);
    shown.push(shell.selectedThemeMode);
    useShellAppearance(shell.selectedThemeMode);
    const held = shellHold(SHELL_READY, props.deviceQuery, true);
    mounted.push(!held);
    const value = React.useMemo(
      () => ({
        appliedTheme: "light" as const,
        tokens: {} as never,
        mode: shell.selectedThemeMode,
        setMode: shell.setReportedThemeMode,
        legacyThemeStore: undefined,
      }),
      [shell.selectedThemeMode, shell.setReportedThemeMode],
    );
    return React.createElement(
      ThemeProvider,
      { value },
      held ? null : React.createElement(MobileV2ThemeProvider, { storage, displayPolicy }, React.createElement(Probe)),
    );
  }

  const view = render(React.createElement(Boot, { deviceQuery }));
  return {
    shown,
    rendered,
    offered,
    mounted,
    unmount: () => view.unmount(),
    load: (next: PolicyQuery) => view.rerender(React.createElement(Boot, { deviceQuery: next })),
  };
}

describe("FieldOps V2 waits for the device policy before showing a theme (#1471)", () => {
  test("the shell is held while the device policy is pending, and mounts once it has loaded", () => {
    expect(shellHold(LOADING, LOADING, false)).toBe(true);
    expect(shellHold(SHELL_READY, LOADING, true)).toBe(true);
    expect(shellHold(SHELL_READY, PAUSED, true)).toBe(true);
    expect(shellHold(SHELL_READY, FORCED_LIGHT, true)).toBe(false);
    // Outside the authorized scope the device query never runs; the V2 gate decides, with no endless hold.
    expect(shellHold(SHELL_READY, PAUSED, false)).toBe(false);
  });

  test("with a forced Light theme and a saved Dark theme, Dark is never rendered or reported", async () => {
    // The device policy is loading: the V2 shell, and so the saved theme, stay out.
    const { shown, rendered, mounted, unmount, load } = mountBoot(device("dark"), LOADING);
    await settle();
    expect(mounted).not.toContain(true);
    expect(rendered).toEqual([]);
    expect(shown).not.toContain("dark");

    // The tenant's forced Light arrives; the shell mounts and shows only Light.
    load(FORCED_LIGHT);
    await waitFor(() => expect(rendered).toContain("light"));
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("light"));
    await settle();
    expect(rendered).not.toContain("dark");
    expect(shown).not.toContain("dark");
    expect(mockSetColorScheme.mock.calls).not.toContainEqual(["dark"]);
    unmount();
  });

  test("when the device policy fails, the driver gets the default theme, never the saved Dark, until the forced Light loads", async () => {
    const { MOBILE_V2_DEFAULT_THEME } =
      require("../../../apps/fieldops/src/mobile-v2-themes") as typeof import("../../../apps/fieldops/src/mobile-v2-themes");
    const { toMobileShellThemeMode } =
      require("../../../apps/fieldops/src/mobile-v2-display-prefs") as typeof import("../../../apps/fieldops/src/mobile-v2-display-prefs");
    const defaultAppearance = toAppearanceColorScheme(toMobileShellThemeMode(MOBILE_V2_DEFAULT_THEME));

    // The policy failed after its retries: the driver is not blocked, and the
    // tenant may lock any theme, so only the product default shows.
    const { shown, rendered, offered, mounted, unmount, load } = mountBoot(device("dark"), FAILED);
    await waitFor(() => expect(rendered.length).toBeGreaterThan(0));
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith(defaultAppearance));
    await settle();
    expect(mounted).not.toContain(false);
    expect(new Set(rendered)).toEqual(new Set([MOBILE_V2_DEFAULT_THEME]));
    expect(offered).not.toContainEqual(expect.arrayContaining(["dark"]));
    expect(shown[shown.length - 1]).toBe(toMobileShellThemeMode(MOBILE_V2_DEFAULT_THEME));

    // The policy loads on a later try: the tenant's forced Light applies.
    load(FORCED_LIGHT);
    await waitFor(() => expect(rendered[rendered.length - 1]).toBe("light"));
    await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith("light"));
    await settle();
    expect(rendered).not.toContain("dark");
    expect(new Set(rendered)).toEqual(new Set([MOBILE_V2_DEFAULT_THEME, "light"]));
    expect(shown[shown.length - 1]).toBe("light");
    expect(new Set(mockSetColorScheme.mock.calls.map(([scheme]) => scheme))).toEqual(
      new Set([toAppearanceColorScheme("system"), defaultAppearance, "light"]),
    );
    unmount();
  });
});
