/** @jest-environment jsdom */

// #992: expose accessible selected state + testIDs on More/Display theme pills
// and effective V2 theme observability on the V2 shell (FxAppBar + FxFrame)
// so TalkBack and Android Detox can distinguish Light, Dark, and Hi-Vis across
// Preferences and Proof screens.

import { dirname } from "node:path";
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
  type MobileV2ThemeKey,
} from "../../../apps/fieldops/src/mobile-v2-themes";

type ThemeContext = import("../../../apps/fieldops/src/mobile-v2-theme-context").MobileV2ThemeContextValue;

interface MockElementProps {
  readonly testID?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityLabel?: string;
  readonly accessibilityState?: { readonly selected?: boolean; readonly disabled?: boolean };
  readonly onPress?: () => void;
  readonly children?: React.ReactNode;
}

const makeHost = (tag: string) =>
  function MockHost(props: MockElementProps): React.ReactElement {
    return React.createElement(
      "div",
      {
        "data-rn": tag,
        "data-testid": props.testID,
        "data-role": props.accessibilityRole,
        "aria-label": props.accessibilityLabel,
        "data-selected":
          props.accessibilityState?.selected === undefined
            ? undefined
            : String(props.accessibilityState.selected),
      },
      props.children,
    );
  };

const mockNative = () => ({
  AccessibilityInfo: { announceForAccessibility: () => undefined },
  I18nManager: { isRTL: false, allowRTL: () => undefined, forceRTL: () => undefined },
  Modal: makeHost("Modal"),
  Platform: { OS: "android", Version: 35 },
  Pressable: makeHost("Pressable"),
  ScrollView: makeHost("ScrollView"),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: makeHost("Text"),
  View: makeHost("View"),
});

const mockSafeArea = () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
});

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screens.
  }
  jest.doMock("react-native-safe-area-context", mockSafeArea);
  try {
    const paths = [dirname(require.resolve("../../../apps/fieldops/src/mobile-v2-shell"))];
    jest.doMock(require.resolve("react-native-safe-area-context", { paths }), mockSafeArea);
  } catch {
    // With hoisted dependencies, the module-name mock covers the shell.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
});

function deviceWithSavedTheme(theme: string): MobileStorageAdapter {
  const values = new Map<string, string>([[MOBILE_V2_KV_KEYS.theme, theme]]);
  return {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      values.set(key, value);
    },
    removeItem: async (key) => {
      values.delete(key);
    },
  };
}

function tenantPolicy(display: Record<string, unknown>): MobileDisplayPolicy {
  return normalizeMobileDisplayPolicy({ display });
}

function collectElementProps(node: React.ReactNode): MockElementProps[] {
  if (Array.isArray(node)) return node.flatMap(collectElementProps);
  if (!React.isValidElement<MockElementProps>(node)) return [];
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return collectElementProps((node.type as (props: unknown) => React.ReactNode)(node.props));
  return [node.props, ...collectElementProps(node.props.children)];
}

function moreScreenProps(ctx: ThemeContext, onSignOut?: () => void) {
  return {
    theme: ctx.theme,
    locale: "en",
    timeZone: null,
    activeThemeKey: ctx.themeKey,
    availableThemeKeys: ctx.availableThemeKeys ?? MOBILE_V2_THEME_KEYS,
    onSelectTheme: ctx.setTheme,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: () => undefined,
    online: true,
    outbox: [],
    userName: "Test Driver",
    userBadge: "T-0001",
    onSignOut,
  };
}

function renderMoreElementTree(ctx: ThemeContext, onSignOut?: () => void): MockElementProps[] {
  const { MobileV2MoreScreen } =
    require("../../../apps/fieldops/src/mobile-v2-more-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  return collectElementProps(MobileV2MoreScreen(moreScreenProps(ctx, onSignOut)));
}

async function mountProvider(
  storage: MobileStorageAdapter,
  displayPolicy: MobileDisplayPolicy,
  renderChild?: (ctx: ThemeContext) => React.ReactElement,
) {
  const { MobileV2ThemeProvider, useMobileV2Theme } =
    require("../../../apps/fieldops/src/mobile-v2-theme-context") as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
  const seen: { ctx: ThemeContext | null } = { ctx: null };
  function Probe(): React.ReactElement | null {
    const current = useMobileV2Theme();
    seen.ctx = current;
    return renderChild ? renderChild(current) : null;
  }
  const view = render(
    React.createElement(MobileV2ThemeProvider, { storage, displayPolicy }, React.createElement(Probe)),
  );
  await waitFor(() => expect(seen.ctx?.isHydrated).toBe(true));
  const ctx = (): ThemeContext => {
    if (seen.ctx === null) throw new Error("Expected the V2 theme context");
    return seen.ctx;
  };
  return { ctx, view };
}

describe("FieldOps V2 theme accessibility and shell observability (#992)", () => {
  test.each<MobileV2ThemeKey>(["light", "dark", "hivis"])(
    "More theme pills expose testID and accessibilityState.selected for active theme %s under permitted choice",
    async (activeKey) => {
      const storage = deviceWithSavedTheme(activeKey);
      const policy = tenantPolicy({
        allow_theme_select: true,
        allowed_themes: ["system", "light", "dark"],
        default_theme: "system",
      });

      const { ctx, view } = await mountProvider(storage, policy);
      const nodes = renderMoreElementTree(ctx(), () => undefined);
      const t = getStrings(resolveLocaleCode("en")).more;

      for (const key of MOBILE_V2_THEME_KEYS) {
        const pill = nodes.find((node) => node.testID === `mobile-v2-theme-option-${key}`);
        expect(pill).toBeDefined();
        expect(pill?.accessibilityRole).toBe("button");
        expect(pill?.accessibilityLabel).toBe(t.themeA11y.replace("{theme}", () => t.themeNames[key]));
        expect(pill?.accessibilityState).toEqual({ selected: key === activeKey });
      }

      const signOut = nodes.find((node) => node.testID === "mobile-v2-more-sign-out");
      expect(signOut).toBeDefined();
      expect(signOut?.accessibilityLabel).toBe(t.signOut);

      view.unmount();
    },
  );

  test.each<{
    readonly label: string;
    readonly saved: MobileV2ThemeKey;
    readonly policyDisplay: Record<string, unknown>;
    readonly expectedOptions: ReadonlyArray<MobileV2ThemeKey>;
    readonly expectedSelected: MobileV2ThemeKey;
  }>([
    {
      label: "forced light overrides saved dark",
      saved: "dark",
      policyDisplay: { allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" },
      expectedOptions: ["light"],
      expectedSelected: "light",
    },
    {
      label: "forced dark overrides saved hivis",
      saved: "hivis",
      policyDisplay: { allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" },
      expectedOptions: ["dark"],
      expectedSelected: "dark",
    },
    {
      label: "disallowed saved dark falls back to hivis under light-only permitted choice",
      saved: "dark",
      policyDisplay: { allow_theme_select: true, allowed_themes: ["light"], default_theme: "light" },
      expectedOptions: ["light", "hivis"],
      expectedSelected: "hivis",
    },
  ])(
    "More theme pills reflect policy-enforced selection when $label",
    async ({ saved, policyDisplay, expectedOptions, expectedSelected }) => {
      const storage = deviceWithSavedTheme(saved);
      const { ctx, view } = await mountProvider(storage, tenantPolicy(policyDisplay));
      const nodes = renderMoreElementTree(ctx());

      for (const key of MOBILE_V2_THEME_KEYS) {
        const pill = nodes.find((node) => node.testID === `mobile-v2-theme-option-${key}`);
        if (expectedOptions.includes(key)) {
          expect(pill?.accessibilityState).toEqual({ selected: key === expectedSelected });
        } else {
          expect(pill).toBeUndefined();
        }
      }

      view.unmount();
    },
  );

  test("FxAppBar, FxFrame, and mounted More controls expose effective V2 theme across light, dark, and hivis", async () => {
    const { MobileV2MoreScreen } =
      require("../../../apps/fieldops/src/mobile-v2-more-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
    const { ScreenShell } =
      require("../../../apps/fieldops/src/mobile-v2-shell") as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
    const storage = deviceWithSavedTheme("light");
    const policy = tenantPolicy({
      allow_theme_select: true,
      allowed_themes: ["system", "light", "dark"],
      default_theme: "system",
    });

    const { ctx, view } = await mountProvider(storage, policy, (current) =>
      React.createElement(
        ScreenShell,
        { title: "More" },
        React.createElement(MobileV2MoreScreen, moreScreenProps(current, () => undefined)),
      ),
    );

    expect(view.getByTestId("mobile-v2-shell-theme-light")).toBeTruthy();
    expect(view.getByTestId("mobile-v2-appbar-theme-light")).toBeTruthy();
    expect(view.getByTestId("mobile-v2-theme-option-light").getAttribute("data-selected")).toBe("true");
    expect(view.getByTestId("mobile-v2-theme-option-dark").getAttribute("data-selected")).toBe("false");
    expect(view.getByTestId("mobile-v2-theme-option-hivis").getAttribute("data-selected")).toBe("false");
    expect(view.getByTestId("mobile-v2-more-sign-out")).toBeTruthy();

    await act(async () => ctx().setTheme("dark"));
    expect(view.getByTestId("mobile-v2-shell-theme-dark")).toBeTruthy();
    expect(view.getByTestId("mobile-v2-appbar-theme-dark")).toBeTruthy();
    expect(view.queryByTestId("mobile-v2-appbar-theme-light")).toBeNull();
    expect(view.getByTestId("mobile-v2-theme-option-dark").getAttribute("data-selected")).toBe("true");
    expect(view.getByTestId("mobile-v2-theme-option-hivis").getAttribute("data-selected")).toBe("false");

    await act(async () => ctx().setTheme("hivis"));
    expect(view.getByTestId("mobile-v2-shell-theme-hivis")).toBeTruthy();
    expect(view.getByTestId("mobile-v2-appbar-theme-hivis")).toBeTruthy();
    expect(view.queryByTestId("mobile-v2-appbar-theme-dark")).toBeNull();
    expect(view.getByTestId("mobile-v2-theme-option-hivis").getAttribute("data-selected")).toBe("true");
    expect(view.getByTestId("mobile-v2-theme-option-dark").getAttribute("data-selected")).toBe("false");

    view.unmount();
  });

  test.each<{
    readonly label: string;
    readonly saved: MobileV2ThemeKey;
    readonly policyDisplay: Record<string, unknown>;
    readonly expectedTheme: MobileV2ThemeKey;
  }>([
    {
      label: "forced light overriding saved dark",
      saved: "dark",
      policyDisplay: { allow_theme_select: false, allowed_themes: ["light"], default_theme: "light" },
      expectedTheme: "light",
    },
    {
      label: "forced dark overriding saved hivis",
      saved: "hivis",
      policyDisplay: { allow_theme_select: false, allowed_themes: ["dark"], default_theme: "dark" },
      expectedTheme: "dark",
    },
    {
      label: "disallowed saved dark falling back to hivis",
      saved: "dark",
      policyDisplay: { allow_theme_select: true, allowed_themes: ["light"], default_theme: "light" },
      expectedTheme: "hivis",
    },
  ])(
    "FxAppBar and ScreenShell (including Proof hideAppBar) expose effective theme under $label",
    async ({ saved, policyDisplay, expectedTheme }) => {
      const { FxAppBar, ScreenShell } =
        require("../../../apps/fieldops/src/mobile-v2-shell") as typeof import("../../../apps/fieldops/src/mobile-v2-shell");
      const storage = deviceWithSavedTheme(saved);
      const policy = tenantPolicy(policyDisplay);

      const appBarMount = await mountProvider(storage, policy, () =>
        React.createElement(FxAppBar, { title: "More" }),
      );
      expect(appBarMount.view.getByTestId(`mobile-v2-appbar-theme-${expectedTheme}`)).toBeTruthy();
      expect(appBarMount.view.queryByTestId(`mobile-v2-appbar-theme-${saved}`)).toBeNull();
      appBarMount.view.unmount();

      // Proof/POD suppresses FxAppBar via hideAppBar={true}; FxFrame still exposes effective V2 theme.
      const proofShellMount = await mountProvider(storage, policy, () =>
        React.createElement(
          ScreenShell,
          { title: "Proof", hideAppBar: true },
          React.createElement("div", { "data-testid": "proof-body" }),
        ),
      );
      expect(proofShellMount.view.getByTestId(`mobile-v2-shell-theme-${expectedTheme}`)).toBeTruthy();
      expect(proofShellMount.view.queryByTestId(`mobile-v2-shell-theme-${saved}`)).toBeNull();
      expect(proofShellMount.view.queryByTestId(`mobile-v2-appbar-theme-${expectedTheme}`)).toBeNull();
      proofShellMount.view.unmount();
    },
  );
});
