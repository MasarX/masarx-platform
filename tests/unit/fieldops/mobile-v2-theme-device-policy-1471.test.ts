/** @jest-environment jsdom */

// Run the FieldOps boot policy and hold from App.tsx with the V2 theme provider.
// The boot harness leaves unrelated sign-in and offline storage setup out of scope.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query";
import * as ts from "typescript";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { resolvePolicyRow } from "../../../apps/fieldops/src/mobile-policy-row";
import { boundedMobileRead } from "../../../apps/fieldops/src/mobile-request-timeout";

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

type PolicyQuery = {
  isLoading: boolean;
  isPending: boolean;
  isFetched: boolean;
  failureCount: number;
  data: unknown;
};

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

const SHELL_READY: PolicyQuery = { isLoading: false, isPending: false, isFetched: true, failureCount: 0, data: { value: { v2_enabled: true } } };
const LOADING: PolicyQuery = { isLoading: true, isPending: true, isFetched: false, failureCount: 0, data: undefined };
const DISABLED: PolicyQuery = { ...LOADING, isLoading: false };
const FAILED: PolicyQuery = { isLoading: false, isPending: false, isFetched: true, failureCount: 2, data: undefined };
const FORCED_LIGHT: PolicyQuery = {
  isLoading: false,
  isPending: false,
  isFetched: true,
  failureCount: 0,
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
  await act(() => Promise.resolve());
}

/**
 * Mounts the shell's theme boot with the real V2 theme provider, as App.tsx
 * wires them, and records what it shows: the shell theme mode, whether the V2
 * shell is mounted, and each hydrated V2 theme with the themes it offers.
 */
function useMockQuery(query: PolicyQuery): PolicyQuery {
  return query;
}

function mountBoot<T>(
  storage: MobileStorageAdapter,
  initial: T,
  useDeviceQuery: (input: T) => PolicyQuery,
  wrapper?: React.ComponentType<React.PropsWithChildren>,
) {
  const { ThemeProvider } =
    require("../../../apps/fieldops/src/mobile-theme-context") as typeof import("../../../apps/fieldops/src/mobile-theme-context");
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const shown: MobileThemeMode[] = [];
  const rendered: string[] = [];
  const offered: (readonly string[] | undefined)[] = [];
  const mounted: boolean[] = [];
  const probeMounts = jest.fn();

  function Probe(): null {
    const theme = useMobileV2Theme();
    React.useEffect(() => { probeMounts(); }, []);
    if (theme.isHydrated) {
      rendered.push(theme.themeKey);
      offered.push(theme.availableThemeKeys);
    }
    return null;
  }
  function Boot({ input }: { readonly input: T }): React.ReactElement {
    const deviceQuery = useDeviceQuery(input);
    const displayPolicy = React.useMemo(() => displayPolicyFor(true, deviceQuery), [deviceQuery]);
    const shell = useShellTheme(true, displayPolicy);
    shown.push(shell.selectedThemeMode);
    useShellAppearance(shell.selectedThemeMode);
    const held = shellHold(SHELL_READY, deviceQuery, true);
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

  const view = render(React.createElement(Boot, { input: initial }), { wrapper });
  return {
    shown,
    rendered,
    offered,
    mounted,
    probeMounts,
    unmount: () => view.unmount(),
    load: (input: T) => view.rerender(React.createElement(Boot, { input })),
  };
}

describe("FieldOps V2 waits for the device policy before showing a theme (#1471)", () => {
  test("the shell is held while the device policy is pending, and mounts once it has loaded", () => {
    expect(shellHold(LOADING, LOADING, false)).toBe(true);
    expect(shellHold(SHELL_READY, LOADING, true)).toBe(true);
    expect(shellHold(SHELL_READY, { ...LOADING, failureCount: 1 }, true)).toBe(false);
    expect(shellHold(SHELL_READY, { ...LOADING, isFetched: true }, true)).toBe(false);
    expect(shellHold(SHELL_READY, FORCED_LIGHT, true)).toBe(false);
    // Outside the authorized scope the device query never runs; the V2 gate decides, with no endless hold.
    expect(shellHold(SHELL_READY, DISABLED, false)).toBe(false);
  });

  test("with a forced Light theme and a saved Dark theme, Dark is never rendered or reported", async () => {
    // The device policy is loading: the V2 shell, and so the saved theme, stay out.
    const { shown, rendered, mounted, unmount, load } = mountBoot(device("dark"), LOADING, useMockQuery);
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
    const { shown, rendered, offered, mounted, unmount, load } = mountBoot(device("dark"), FAILED, useMockQuery);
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

const listeners = new Set<(state: string) => void>();
const appState = {
  currentState: "active",
  addEventListener(_event: string, listener: (state: string) => void) {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
};

function changeAppState(state: string) {
  appState.currentState = state;
  for (const listener of listeners) listener(state);
}

type Network = { state: object; online: boolean };
const ONLINE: Network = { state: {}, online: true };
const OFFLINE: Network = { state: {}, online: false };
const TIMEOUT_MS = 300;

function loadDevicePolicyQuery(rpc: unknown): (network: Network) => PolicyQuery {
  const deviceQuery = findNode(
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && node.name.getText(APP) === "devicePolicyQuery",
    "the FieldOps V2 devicePolicyQuery",
  );
  const statement = deviceQuery.parent.parent as ts.VariableStatement;
  const { statements } = statement.parent as ts.Block;
  const start = statements.indexOf(statement);
  const end = statements.findIndex((node, index) => index > start && ts.isVariableStatement(node) &&
    node.declarationList.declarations[0].name.getText(APP) === "displayPolicy");
  if (end < 0) throw new Error("App.tsx: device policy hooks have no displayPolicy consumer");
  const code = statements.slice(start, end).map(node => node.getText(APP)).join("\n");
  return run(`(network) => { ${code}\nreturn devicePolicyQuery; }`, {
    React,
    useQuery,
    resolvePolicyRow,
    boundedMobileRead,
    authorizedThemeScope: true,
    devicePolicyScopeReady: true,
    client: { rpc },
    AppState: appState,
    Platform: { OS: "android" },
    publicConfig: { devicePolicyTimeoutMs: TIMEOUT_MS },
    mobileShellPolicyContext: {},
    stableStringify: JSON.stringify,
  });
}

const createQueryClient = run<() => QueryClient>(
  findNode((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "createQueryClient",
  "the FieldOps query client").getText(APP) + "\ncreateQueryClient",
  { QueryClient },
);

type RpcResult = { data: unknown; error: { message: string } | null };
const RPC_ERROR = { data: null, error: { message: "Network unavailable" } };
const RPC_LIGHT = { data: [FORCED_LIGHT.data], error: null };

function mountPolicyRead(read: () => Promise<RpcResult>, initial = ONLINE) {
  const signals: AbortSignal[] = [];
  const rpc = jest.fn(() => {
    const result = read();
    return Object.assign(result, {
      abortSignal: (signal: AbortSignal) => {
        signals.push(signal);
        return result;
      },
    });
  });
  const queryClient = createQueryClient();
  function Provider({ children }: React.PropsWithChildren) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children);
  }
  const shell = mountBoot(device("dark"), initial, loadDevicePolicyQuery(rpc), Provider);
  return { ...shell, rpc, signals };
}

async function advance(ms = 0) {
  await act(async () => { await jest.advanceTimersByTimeAsync(ms); });
}

describe("FieldOps V2 device policy request recovery", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    appState.currentState = "active";
  });

  afterEach(() => {
    cleanup();
    onlineManager.setOnline(true);
    jest.useRealTimers();
  });

  test("a stalled offline request is aborted at the configured bound and the shell mounts with locked Hi-Vis", async () => {
    onlineManager.setOnline(false);
    const read = new Promise<RpcResult>(() => {});
    const shell = mountPolicyRead(() => read, OFFLINE);
    await advance(TIMEOUT_MS - 1);
    expect(shell.mounted).not.toContain(true);
    await advance(2);
    expect(shell.rpc).toHaveBeenCalledTimes(1);
    expect(shell.signals[0]?.aborted).toBe(true);
    expect(shell.mounted).toContain(true);
    expect(shell.rendered).toContain("hivis");
    expect(shell.rendered).not.toContain("dark");
    expect(shell.offered).not.toContainEqual(expect.arrayContaining(["dark"]));
    shell.unmount();
  });

  test.each(["foreground", "reconnect"])("after a failed read, %s applies forced Light without remounting", async (event) => {
    const read = jest.fn<Promise<RpcResult>, []>()
      .mockResolvedValueOnce(RPC_ERROR)
      .mockResolvedValueOnce(RPC_ERROR)
      .mockResolvedValue(RPC_LIGHT);
    const shell = mountPolicyRead(read, event === "reconnect" ? OFFLINE : ONLINE);
    await advance(1_001);
    expect(shell.rpc).toHaveBeenCalledTimes(2);
    expect(shell.rendered).toContain("hivis");
    const firstRecoveryRender = shell.mounted.length;

    act(() => {
      if (event === "foreground") {
        changeAppState("background");
        changeAppState("active");
      } else {
        shell.load(ONLINE);
      }
    });
    await advance(2);
    expect(shell.rpc).toHaveBeenCalledTimes(3);
    expect(shell.rendered[shell.rendered.length - 1]).toBe("light");
    expect(shell.rendered).not.toContain("dark");
    expect(shell.mounted.slice(firstRecoveryRender)).not.toContain(false);
    expect(shell.probeMounts).toHaveBeenCalledTimes(1);
    shell.unmount();
  });

  test("recovery backs off once and stops retrying after the limit", async () => {
    const shell = mountPolicyRead(() => Promise.resolve(RPC_ERROR), OFFLINE);
    await advance(999);
    expect(shell.rpc).toHaveBeenCalledTimes(1);
    await advance(2);
    expect(shell.rpc).toHaveBeenCalledTimes(2);

    act(() => shell.load(ONLINE));
    await advance(999);
    expect(shell.rpc).toHaveBeenCalledTimes(3);
    await advance(2);
    expect(shell.rpc).toHaveBeenCalledTimes(4);
    await advance(30_000);
    expect(shell.rpc).toHaveBeenCalledTimes(4);
    expect(shell.rendered[shell.rendered.length - 1]).toBe("hivis");
    shell.unmount();
  });
});
