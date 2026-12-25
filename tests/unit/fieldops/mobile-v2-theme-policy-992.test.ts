/** @jest-environment jsdom */

// #992: the V2 shell applies the tenant display policy to its theme and to
// the Display options, before and after a relaunch. A relaunch is a fresh
// provider mount over the same device storage, as the app does on start.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { act, render, waitFor } from "@testing-library/react";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  type MobileDisplayPolicy,
  normalizeMobileDisplayPolicy,
} from "../../../apps/fieldops/src/mobile-shell-display";
import { MOBILE_V2_KV_KEYS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MOBILE_V2_THEME_KEYS,
  MOBILE_V2_THEMES,
  type MobileV2ThemeKey,
} from "../../../apps/fieldops/src/mobile-v2-themes";

type ThemeContext = import("../../../apps/fieldops/src/mobile-v2-theme-context").MobileV2ThemeContextValue;

const mockNative = () => ({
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
    // With hoisted dependencies, the module-name mock covers the screens.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
});

/** Device storage that survives a relaunch, seeded with a saved theme. */
function deviceWithSavedTheme(theme: string): { storage: MobileStorageAdapter; saved: () => string | undefined } {
  const values = new Map<string, string>([[MOBILE_V2_KV_KEYS.theme, theme]]);
  return {
    storage: {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value); },
      removeItem: async (key) => { values.delete(key); },
    },
    saved: () => values.get(MOBILE_V2_KV_KEYS.theme),
  };
}

/** The tenant display policy, through the same normalizer App.tsx uses. */
function tenantPolicy(display: Record<string, unknown>): MobileDisplayPolicy {
  return normalizeMobileDisplayPolicy({ display });
}

/** Launch the V2 theme provider and wait until the saved preference has loaded. */
async function launch(storage: MobileStorageAdapter, displayPolicy: MobileDisplayPolicy) {
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const seen: { ctx: ThemeContext | null } = { ctx: null };
  function Probe(): null {
    seen.ctx = useMobileV2Theme();
    return null;
  }
  const view = render(
    React.createElement(MobileV2ThemeProvider, { storage, displayPolicy }, React.createElement(Probe)),
  );
  await waitFor(() => expect(seen.ctx?.isHydrated).toBe(true));
  const ctx = (): ThemeContext => {
    if (seen.ctx === null) throw new Error("Expected the V2 theme context");
    return seen.ctx;
  };
  return { ctx, close: () => view.unmount() };
}

/** The theme options the Display section shows, from the real More screen. */
function displayOptions(ctx: ThemeContext): MobileV2ThemeKey[] {
  const { MobileV2MoreScreen } =
    require("../../../apps/fieldops/src/mobile-v2-more-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const t = getStrings(resolveLocaleCode("en")).more;
  const tree = MobileV2MoreScreen({
    theme: ctx.theme,
    locale: "en",
    timeZone: null,
    activeThemeKey: ctx.themeKey,
    // The binding the V2 shell uses (pinned below).
    availableThemeKeys: ctx.availableThemeKeys ?? MOBILE_V2_THEME_KEYS,
    onSelectTheme: ctx.setTheme,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: () => undefined,
    online: true,
    outbox: [],
    userName: "Test Driver",
    userBadge: "T-0001",
  });
  const labels = collectLabels(tree);
  return MOBILE_V2_THEME_KEYS.filter((key) =>
    labels.includes(t.themeA11y.replace("{theme}", () => t.themeNames[key])),
  );
}

function collectLabels(node: React.ReactNode): string[] {
  if (Array.isArray(node)) return node.flatMap(collectLabels);
  if (!React.isValidElement<{ accessibilityLabel?: string; children?: React.ReactNode }>(node)) return [];
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return collectLabels((node.type as (props: unknown) => React.ReactNode)(node.props));
  const own = typeof node.props.accessibilityLabel === "string" ? [node.props.accessibilityLabel] : [];
  return [...own, ...collectLabels(node.props.children)];
}

function expectApplied(ctx: ThemeContext, key: MobileV2ThemeKey): void {
  expect(ctx.themeKey).toBe(key);
  expect(ctx.theme).toBe(MOBILE_V2_THEMES[key]);
  expect(ctx.prefs.theme).toBe(key);
}

describe("FieldOps V2 honours the tenant theme lock (#992)", () => {
  test("forced light: a saved Dark is not applied, before or after relaunch", async () => {
    const device = deviceWithSavedTheme("dark");
    const policy = tenantPolicy({ allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" });

    const first = await launch(device.storage, policy);
    expectApplied(first.ctx(), "light");
    expect(displayOptions(first.ctx())).toEqual(["light"]);
    await act(async () => first.ctx().setTheme("dark"));
    expectApplied(first.ctx(), "light");
    first.close();

    const relaunched = await launch(device.storage, policy);
    expectApplied(relaunched.ctx(), "light");
    expect(displayOptions(relaunched.ctx())).toEqual(["light"]);
    relaunched.close();
  });

  test("forced dark: a saved Hi-Vis is not applied, before or after relaunch", async () => {
    const device = deviceWithSavedTheme("hivis");
    const policy = tenantPolicy({ allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" });

    const first = await launch(device.storage, policy);
    expectApplied(first.ctx(), "dark");
    expect(displayOptions(first.ctx())).toEqual(["dark"]);
    first.close();

    const relaunched = await launch(device.storage, policy);
    expectApplied(relaunched.ctx(), "dark");
    expect(displayOptions(relaunched.ctx())).toEqual(["dark"]);
    relaunched.close();
  });

  test("driver's choice: the permitted V2 themes plus Hi-Vis, no System; Dark to Hi-Vis holds after relaunch", async () => {
    const device = deviceWithSavedTheme("dark");
    const policy = tenantPolicy({
      allow_theme_select: true,
      allowed_themes: ["system", "light", "dark"],
      default_theme: "system",
    });

    const first = await launch(device.storage, policy);
    expectApplied(first.ctx(), "dark");
    expect(first.ctx().availableThemeKeys).toEqual(["light", "dark", "hivis"]);
    expect(displayOptions(first.ctx())).toEqual(["light", "dark", "hivis"]);
    await act(async () => first.ctx().setTheme("hivis"));
    expectApplied(first.ctx(), "hivis");
    expect(device.saved()).toBe("hivis");
    first.close();

    const relaunched = await launch(device.storage, policy);
    expectApplied(relaunched.ctx(), "hivis");
    expect(displayOptions(relaunched.ctx())).toEqual(["light", "dark", "hivis"]);
    relaunched.close();
  });

  test("a saved value the policy does not permit falls back to the V2 default, not Dark", async () => {
    const device = deviceWithSavedTheme("dark");
    const policy = tenantPolicy({ allow_theme_select: true, allowed_themes: ["light"], default_theme: "light" });

    const first = await launch(device.storage, policy);
    expectApplied(first.ctx(), "hivis");
    expect(displayOptions(first.ctx())).toEqual(["light", "hivis"]);
    first.close();

    const relaunched = await launch(device.storage, policy);
    expectApplied(relaunched.ctx(), "hivis");
    expect(displayOptions(relaunched.ctx())).toEqual(["light", "hivis"]);
    relaunched.close();
  });

  test("the signed-in app passes its display policy through the V2 shell to the theme provider and Display", () => {
    const root = join(__dirname, "../../../apps/fieldops");
    const app = readFileSync(join(root, "App.tsx"), "utf8");
    const shell = readFileSync(join(root, "src/mobile-v2-preview-screen.tsx"), "utf8");
    expect(app.slice(app.indexOf("<MobileV2NativeShell"))).toMatch(/^<MobileV2NativeShell[^>]*?displayPolicy=\{displayPolicy\}/);
    expect(shell).toContain("<MobileV2ThemeProvider storage={storage} displayPolicy={props.displayPolicy}>");
    expect(shell).toContain("availableThemeKeys={ctx.availableThemeKeys ?? MOBILE_V2_THEME_KEYS}");
  });
});
