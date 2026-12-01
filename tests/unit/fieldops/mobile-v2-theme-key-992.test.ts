/** @jest-environment jsdom */

// #992: one theme preference key (mobile.v2.theme) and one pipeline. The V2
// theme provider reads the key, applies the tenant display policy and reports
// the theme to the shell, whose native appearance effect (the real one, read
// from App.tsx) calls Appearance.setColorScheme. A theme saved under the
// shell's old key carries over once. A relaunch is a fresh mount over the
// same device storage.

import { readFileSync, readdirSync } from "node:fs";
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

type ThemeContext = import("../../../apps/fieldops/src/mobile-v2-theme-context").MobileV2ThemeContextValue;

const FIELDOPS = join(__dirname, "../../../apps/fieldops");
const V2_KEY = "mobile.v2.theme";
const OLD_KEY = "theme_mode_v1";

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

/** MobileThemeBoot as parsed from App.tsx. */
function shellBoot() {
  const appPath = join(FIELDOPS, "App.tsx");
  const app = ts.createSourceFile(appPath, readFileSync(appPath, "utf8"), ts.ScriptTarget.Latest, true);
  const boot = app.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "MobileThemeBoot",
  );
  return { app, boot };
}

/** The shell boot's theme choice (its selectedThemeMode memo), run from App.tsx. */
function loadShellThemeSelection(): (
  cacheReady: boolean,
  reportedThemeMode: MobileThemeMode | null,
  displayPolicy: MobileDisplayPolicy,
) => MobileThemeMode {
  const { app, boot } = shellBoot();
  let factory: ts.Expression | undefined;
  for (const statement of boot?.body?.statements ?? []) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations[0];
    if (declaration.name.getText(app) !== "selectedThemeMode") continue;
    if (declaration.initializer && ts.isCallExpression(declaration.initializer)) factory = declaration.initializer.arguments[0];
  }
  if (!factory) throw new Error("MobileThemeBoot selectedThemeMode memo is missing");
  const select = ts.transpileModule(`(cacheReady, reportedThemeMode, displayPolicy) => (${factory.getText(app)})()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return runInNewContext(select, { resolveEffectiveTheme });
}

/** The shell boot's reported-theme state and theme choice, run from App.tsx up to its selectedThemeMode memo. */
function loadShellThemeState(): (cacheReady: boolean, displayPolicy: MobileDisplayPolicy) => {
  selectedThemeMode: MobileThemeMode;
  setReportedThemeMode: (mode: MobileThemeMode | null) => void;
} {
  const { app, boot } = shellBoot();
  const statements = boot?.body?.statements ?? [];
  const end = statements.findIndex(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations[0].name.getText(app) === "selectedThemeMode",
  );
  if (end < 0) throw new Error("MobileThemeBoot selectedThemeMode memo is missing");
  const body = statements.slice(0, end + 1).map((statement) => statement.getText(app)).join("\n");
  const hook = ts.transpileModule(
    `(cacheReady, displayPolicy) => { ${body}\nreturn { selectedThemeMode, setReportedThemeMode }; }`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return runInNewContext(hook, {
    React: { useState: React.useState, useMemo: React.useMemo },
    useColorScheme: () => null,
    resolveEffectiveTheme,
  });
}

/** The shell's native appearance effect, run from App.tsx without its native dependencies. */
function loadShellAppearanceEffect(): (selectedThemeMode: MobileThemeMode) => void {
  const { app, boot } = shellBoot();
  const effect = boot?.body?.statements.find((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const callee = statement.expression.expression;
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "useEffect";
  });
  if (!effect) throw new Error("MobileThemeBoot appearance effect is missing");
  const hook = ts.transpileModule(`(selectedThemeMode) => { ${effect.getText(app)} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return runInNewContext(hook, {
    React: { useEffect: React.useEffect },
    Appearance: { setColorScheme: mockSetColorScheme },
    toAppearanceColorScheme,
    logDebugFailure: () => undefined,
  });
}

const useShellAppearance = loadShellAppearanceEffect();

/** Device storage for the V2 key, which survives a relaunch. */
function device(theme?: string): { storage: MobileStorageAdapter; saved: () => string | undefined } {
  const values = new Map<string, string>(theme === undefined ? [] : [[V2_KEY, theme]]);
  return {
    storage: {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value); },
      removeItem: async (key) => { values.delete(key); },
    },
    saved: () => values.get(V2_KEY),
  };
}

/** The app cache store that held the shell's old theme key (values are JSON, as in kv_store). */
function oldStore(theme?: unknown) {
  const values = new Map<string, unknown>(theme === undefined ? [] : [[OLD_KEY, theme]]);
  const writes: string[] = [];
  const reads: string[] = [];
  return {
    store: {
      get: async (key: string) => { reads.push(key); return values.has(key) ? values.get(key) : null; },
      set: async (key: string, value: unknown) => { writes.push(key); values.set(key, value); },
      remove: async (key: string) => { values.delete(key); },
    },
    holdsOldKey: () => values.has(OLD_KEY),
    reads,
    writes,
  };
}

function tenantPolicy(display: Record<string, unknown>): MobileDisplayPolicy {
  return normalizeMobileDisplayPolicy({ display });
}

const FREE_CHOICE = tenantPolicy({
  allow_theme_select: true,
  allowed_themes: ["system", "light", "dark"],
  default_theme: "system",
});

/** Signed-in launch: the shell context above the V2 theme provider, as MobileThemeBoot mounts it. */
async function launch(
  storage: MobileStorageAdapter,
  legacy: ReturnType<typeof oldStore>["store"],
  displayPolicy: MobileDisplayPolicy,
) {
  const { ThemeProvider } =
    require("../../../apps/fieldops/src/mobile-theme-context") as typeof import("../../../apps/fieldops/src/mobile-theme-context");
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const seen: { ctx: ThemeContext | null } = { ctx: null };
  function Probe(): null {
    seen.ctx = useMobileV2Theme();
    return null;
  }
  function Shell(props: { readonly children: React.ReactNode }): React.ReactElement {
    const [reported, setReported] = React.useState<MobileThemeMode | null>(null);
    const mode = reported ?? "system";
    useShellAppearance(mode);
    const value = { appliedTheme: "dark" as const, tokens: {} as never, mode, setMode: setReported, legacyThemeStore: legacy };
    return React.createElement(ThemeProvider, { value }, props.children);
  }
  const view = render(
    React.createElement(
      Shell,
      null,
      React.createElement(MobileV2ThemeProvider, { storage, displayPolicy }, React.createElement(Probe)),
    ),
  );
  await waitFor(() => expect(seen.ctx?.isHydrated).toBe(true));
  const ctx = (): ThemeContext => {
    if (seen.ctx === null) throw new Error("Expected the V2 theme context");
    return seen.ctx;
  };
  return { ctx, close: () => view.unmount() };
}

async function expectNative(scheme: "light" | "dark"): Promise<void> {
  await waitFor(() => expect(mockSetColorScheme).toHaveBeenLastCalledWith(scheme));
}

describe("FieldOps V2 has one theme key and one pipeline (#992)", () => {
  test("choosing a theme in V2 Display reaches Appearance.setColorScheme with the mapped value", async () => {
    const phone = device();
    const app = await launch(phone.storage, oldStore().store, FREE_CHOICE);
    expect(app.ctx().themeKey).toBe("hivis");
    await expectNative("dark");

    await act(async () => app.ctx().setTheme("light"));
    await expectNative("light");
    await act(async () => app.ctx().setTheme("dark"));
    await expectNative("dark");
    await act(async () => app.ctx().setTheme("light"));
    await act(async () => app.ctx().setTheme("hivis"));
    await expectNative("dark");
    expect(phone.saved()).toBe("hivis");
    app.close();
  });

  test("under a forced policy, the forced theme reaches it", async () => {
    const forcedLight = tenantPolicy({ allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" });
    const first = await launch(device("dark").storage, oldStore().store, forcedLight);
    await expectNative("light");
    await act(async () => first.ctx().setTheme("dark"));
    await expectNative("light");
    first.close();

    const forcedDark = tenantPolicy({ allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" });
    const second = await launch(device("light").storage, oldStore().store, forcedDark);
    await expectNative("dark");
    second.close();
  });

  test("a theme under the old key carries over once; the second boot does not change it again", async () => {
    const phone = device();
    const old = oldStore("dark");

    const first = await launch(phone.storage, old.store, FREE_CHOICE);
    await waitFor(() => expect(first.ctx().themeKey).toBe("dark"));
    await expectNative("dark");
    expect(phone.saved()).toBe("dark");
    expect(old.holdsOldKey()).toBe(false);
    await act(async () => first.ctx().setTheme("light"));
    first.close();

    const relaunched = await launch(phone.storage, old.store, FREE_CHOICE);
    expect(relaunched.ctx().themeKey).toBe("light");
    await expectNative("light");
    expect(phone.saved()).toBe("light");
    relaunched.close();
  });

  test("a theme under the V2 key is kept, and a leftover old key is removed without changing it", async () => {
    const phone = device("hivis");
    const old = oldStore("light");

    const first = await launch(phone.storage, old.store, FREE_CHOICE);
    await waitFor(() => expect(old.holdsOldKey()).toBe(false));
    expect(first.ctx().themeKey).toBe("hivis");
    expect(phone.saved()).toBe("hivis");
    first.close();

    const relaunched = await launch(phone.storage, old.store, FREE_CHOICE);
    expect(relaunched.ctx().themeKey).toBe("hivis");
    relaunched.close();
  });

  test("an old System becomes the V2 default, or the forced theme under a policy that forbids it", async () => {
    const phone = device();
    const old = oldStore("system");
    const free = await launch(phone.storage, old.store, FREE_CHOICE);
    await waitFor(() => expect(old.holdsOldKey()).toBe(false));
    expect(free.ctx().themeKey).toBe("hivis");
    expect(phone.saved()).toBeUndefined();
    free.close();

    const forcedDark = tenantPolicy({ allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" });
    const lockedOld = oldStore("system");
    const locked = await launch(device().storage, lockedOld.store, forcedDark);
    await waitFor(() => expect(lockedOld.holdsOldKey()).toBe(false));
    expect(locked.ctx().themeKey).toBe("dark");
    await expectNative("dark");
    locked.close();
  });

  test("signed out, the shell uses the tenant policy default, not a reported theme", async () => {
    const selectShellTheme = loadShellThemeSelection();
    const forcedDark = tenantPolicy({ allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" });
    const lightDefault = tenantPolicy({ allow_theme_select: true, allowed_themes: ["light", "dark"], default_theme: "light" });
    expect(selectShellTheme(false, "light", forcedDark)).toBe("dark");
    expect(selectShellTheme(false, "dark", lightDefault)).toBe("light");
    expect(selectShellTheme(false, null, lightDefault)).toBe("light");
    expect(selectShellTheme(true, "dark", lightDefault)).toBe("dark");
    expect(selectShellTheme(true, null, forcedDark)).toBe("dark");

    function SignedOut(): null {
      useShellAppearance(selectShellTheme(false, "light", forcedDark));
      return null;
    }
    const view = render(React.createElement(SignedOut));
    await expectNative("dark");
    view.unmount();
  });

  test("a theme reported before a sign-out does not reach the next user's forced theme", async () => {
    const useShellTheme = loadShellThemeState();
    const forcedLight = tenantPolicy({ allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" });
    const shown: MobileThemeMode[] = [];
    let report: (mode: MobileThemeMode | null) => void = () => undefined;
    function Boot(props: { readonly cacheReady: boolean; readonly displayPolicy: MobileDisplayPolicy }): null {
      const shell = useShellTheme(props.cacheReady, props.displayPolicy);
      report = shell.setReportedThemeMode;
      shown.push(shell.selectedThemeMode);
      useShellAppearance(shell.selectedThemeMode);
      return null;
    }

    // User A's tenant allows Dark and A picks it.
    const view = render(React.createElement(Boot, { cacheReady: true, displayPolicy: FREE_CHOICE }));
    act(() => report("dark"));
    await expectNative("dark");

    // A signs out; user B, whose tenant forces Light, signs in on the same mounted boot.
    view.rerender(React.createElement(Boot, { cacheReady: false, displayPolicy: normalizeMobileDisplayPolicy(null) }));
    const signedOutCalls = mockSetColorScheme.mock.calls.length;
    const signedOutRenders = shown.length;
    view.rerender(React.createElement(Boot, { cacheReady: true, displayPolicy: forcedLight }));
    view.rerender(React.createElement(Boot, { cacheReady: true, displayPolicy: forcedLight }));
    await expectNative("light");
    expect(shown.slice(signedOutRenders)).toEqual(["light", "light"]);
    expect(mockSetColorScheme.mock.calls.slice(signedOutCalls)).not.toContainEqual(["dark"]);

    // B's own provider reports, and the shell takes that report.
    act(() => report("light"));
    expect(shown[shown.length - 1]).toBe("light");
    await expectNative("light");
    view.unmount();
  });

  test("the old key is no longer read or written, except by the one carry-over", async () => {
    const old = oldStore("dark");
    const app = await launch(device().storage, old.store, FREE_CHOICE);
    await waitFor(() => expect(old.holdsOldKey()).toBe(false));
    await act(async () => app.ctx().setTheme("light"));
    await act(async () => app.ctx().setTheme("hivis"));
    expect(old.writes).toEqual([]);
    expect(old.reads).toEqual([OLD_KEY]);
    app.close();

    const sources = [
      "App.tsx",
      ...readdirSync(join(FIELDOPS, "src"), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => join("src", file)),
    ];
    const holders = sources.filter((file) => readFileSync(join(FIELDOPS, file), "utf8").includes(OLD_KEY));
    expect(holders.map((file) => file.replace(/\\/g, "/"))).toEqual(["src/mobile-v2-display-prefs.ts"]);
    expect(readFileSync(join(FIELDOPS, "App.tsx"), "utf8")).not.toMatch(/KV_KEYS\.themeMode/);
  });

  test("the shell boot takes the reported theme and hands over the old key's store", () => {
    const app = readFileSync(join(FIELDOPS, "App.tsx"), "utf8");
    const boot = app.slice(app.indexOf("function MobileThemeBoot("), app.indexOf("type BootstrapAuthedProps"));
    expect(boot).toMatch(/cacheReady && reportedThemeMode !== null\s*\?\s*reportedThemeMode/);
    expect(boot).toContain("setMode: setReportedThemeMode,");
    expect(boot).toContain("legacyThemeStore: cacheReady ? cacheStore : undefined,");
    const provider = readFileSync(join(FIELDOPS, "src/mobile-v2-theme-context.tsx"), "utf8");
    expect(provider).toContain("React.useContext(ShellThemeContext)");
  });
});
