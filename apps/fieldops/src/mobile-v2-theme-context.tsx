// Mobile V2 ThemeProvider — wires the display-prefs module into a React
// context so any V2 screen can read the active theme tokens + locale +
// direction + density and request changes that persist via canonical KV.
//
// Pure state-update reducer logic lives in mobile-v2-display-prefs
// (reduceMobileV2DisplayPrefs); this file only adds the React surface.
//
// The theme is the driver's choice within the tenant display policy (#992);
// locale and density are user preferences. The provider falls back to the
// design defaults (hivis / en-SA / ltr / comfy) on first launch and on KV
// failure so a fresh install or a corrupted device never shows a broken
// shell.

import * as React from "react";
import { I18nManager, Platform, View } from "react-native";

import { FIELDOPS_WEB_TEXT_SIDE_VAR } from "./mobile-v2-text";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import type { MobileDisplayPolicy } from "./mobile-shell-display";
import { ThemeContext as ShellThemeContext } from "./mobile-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2DensityMode,
  type MobileV2DirectionMode,
  type MobileV2DisplayPrefs,
  type MobileV2LocaleCode,
  loadMobileV2DisplayPrefs,
  migrateMobileV2LegacyTheme,
  resolveMobileV2EffectiveTheme,
  resolveMobileV2ThemeChoices,
  saveMobileV2Density,
  saveMobileV2Locale,
  saveMobileV2Theme,
  toMobileShellThemeMode,
} from "./mobile-v2-display-prefs";
import {
  MOBILE_V2_THEME_KEYS,
  MOBILE_V2_THEMES,
  type MobileV2Theme,
  type MobileV2ThemeKey,
} from "./mobile-v2-themes";
import {
  mobileV2ThemeProviderReducer,
  type MobileV2ThemeProviderAction,
  type MobileV2ThemeProviderState,
} from "./mobile-v2-theme-reducer";

export interface MobileV2ThemeContextValue {
  /** True until the initial KV load resolves. */
  readonly isHydrated: boolean;
  /** Theme the shell applies: the saved one, within the tenant display policy. */
  readonly themeKey: MobileV2ThemeKey;
  /**
   * Themes Display offers under the tenant display policy (#992). The
   * provider always sets it; optional so hand-built values stay valid.
   */
  readonly availableThemeKeys?: ReadonlyArray<MobileV2ThemeKey>;
  /** Resolved frozen token bundle for the active theme. */
  readonly theme: MobileV2Theme;
  /** All four user preferences as a single frozen object. */
  readonly prefs: MobileV2DisplayPrefs;
  readonly locale: MobileV2LocaleCode;
  readonly direction: MobileV2DirectionMode;
  readonly density: MobileV2DensityMode;
  /** Set an offered theme; persists to canonical KV without blocking the UI. */
  readonly setTheme: (theme: MobileV2ThemeKey) => void;
  /** Set the locale; direction is recomputed unless explicitly pinned later. */
  readonly setLocale: (locale: MobileV2LocaleCode) => void;
  readonly setDensity: (density: MobileV2DensityMode) => void;
  /** Force-reload preferences from KV (used by sign-in / sign-out flows). */
  readonly reload: () => Promise<void>;
}

const MobileV2ThemeContext = React.createContext<MobileV2ThemeContextValue | null>(null);

export interface MobileV2ThemeProviderProps {
  /** Storage adapter from createFieldOpsStorage(). */
  readonly storage: MobileStorageAdapter;
  /** Optional initial prefs override (used by tests + Storybook). */
  readonly initialPrefs?: MobileV2DisplayPrefs;
  /** Tenant display policy resolved by App.tsx; omitted, every V2 theme is offered. */
  readonly displayPolicy?: MobileDisplayPolicy;
  readonly children: React.ReactNode;
}

export function MobileV2ThemeProvider(props: MobileV2ThemeProviderProps): React.ReactElement {
  const initial: MobileV2ThemeProviderState = {
    isHydrated: props.initialPrefs !== undefined,
    prefs: props.initialPrefs ?? MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  };
  // React 19 / @types/react@19 removed the single-generic `useReducer<Reducer<S,A>>`
  // overload that the prior signature relied on. Drop the explicit generics
  // and let TS infer from the reducer fn — it's already strongly typed via
  // mobileV2ThemeProviderReducer's signature.
  const [state, dispatch] = React.useReducer(mobileV2ThemeProviderReducer, initial);

  const loadFromStorage = React.useCallback(async (): Promise<void> => {
    const loaded = await loadMobileV2DisplayPrefs(props.storage);
    dispatch({ kind: "hydrate", prefs: loaded });
  }, [props.storage]);

  // #992: the shell boot hands over its old theme store, once signed in, and
  // takes the applied theme for the native appearance.
  const shell = React.useContext(ShellThemeContext);
  const legacyThemeStore = shell?.legacyThemeStore;
  const reportShellTheme = shell?.setMode;

  React.useEffect(() => {
    if (props.initialPrefs !== undefined) return;
    let cancelled = false;
    void (async () => {
      if (legacyThemeStore) await migrateMobileV2LegacyTheme(props.storage, legacyThemeStore);
      const loaded = await loadMobileV2DisplayPrefs(props.storage);
      if (!cancelled) dispatch({ kind: "hydrate", prefs: loaded });
    })();
    return () => {
      cancelled = true;
    };
  }, [props.storage, props.initialPrefs, legacyThemeStore]);

  // P1 audit fix: wire I18nManager.forceRTL from the user's direction
  // preference. Without this, Arabic / Urdu locales render the wrong-side
  // chevrons + mirrored row layouts even though the user explicitly
  // selected an RTL locale via display prefs. These flags apply on the
  // next app start; until then the root view below carries the direction.
  React.useEffect(() => {
    const wantRtl = state.prefs.direction === "rtl";
    if (I18nManager.isRTL !== wantRtl) {
      try {
        I18nManager.allowRTL(true);
        I18nManager.forceRTL(wantRtl);
      } catch {
        // Best-effort; react-native-web's I18nManager is a no-op, so web
        // takes its direction from the root `dir` below instead.
      }
    }
  }, [state.prefs.direction]);

  // #1119: on web, the document element carries the direction and language
  // too, so Modal portals under <body> mirror and the page language is right.
  const { direction, locale } = state.prefs;
  React.useEffect(() => {
    if (Platform.OS !== "web") return;
    const root = globalThis.document?.documentElement;
    if (!root) return;
    root.dir = direction;
    root.lang = locale;
    root.style.setProperty(FIELDOPS_WEB_TEXT_SIDE_VAR, direction === "rtl" ? "right" : "left");
  }, [direction, locale]);

  const { displayPolicy } = props;
  const availableThemeKeys = React.useMemo(
    () => (displayPolicy === undefined ? MOBILE_V2_THEME_KEYS : resolveMobileV2ThemeChoices(displayPolicy)),
    [displayPolicy],
  );
  const themeKey = resolveMobileV2EffectiveTheme(state.prefs.theme, availableThemeKeys);
  const prefs = React.useMemo(
    () => (themeKey === state.prefs.theme ? state.prefs : Object.freeze({ ...state.prefs, theme: themeKey })),
    [state.prefs, themeKey],
  );

  // Policy first, then the shell's native appearance call (#992). The shell
  // drops a report until its signed-in cache is ready and hands over its store
  // then, so a new store means report again (#1470).
  React.useEffect(() => {
    if (state.isHydrated) void reportShellTheme?.(toMobileShellThemeMode(themeKey));
  }, [state.isHydrated, themeKey, reportShellTheme, legacyThemeStore]);

  const setTheme = React.useCallback(
    (theme: MobileV2ThemeKey) => {
      if (!availableThemeKeys.includes(theme)) return;
      dispatch({ kind: "patch", patch: { theme } });
      void saveMobileV2Theme(props.storage, theme);
    },
    [props.storage, availableThemeKeys],
  );

  const setLocale = React.useCallback(
    (locale: MobileV2LocaleCode) => {
      dispatch({ kind: "patch", patch: { locale } });
      void saveMobileV2Locale(props.storage, locale);
    },
    [props.storage],
  );

  const setDensity = React.useCallback(
    (density: MobileV2DensityMode) => {
      dispatch({ kind: "patch", patch: { density } });
      void saveMobileV2Density(props.storage, density);
    },
    [props.storage],
  );

  const value: MobileV2ThemeContextValue = React.useMemo(
    () => ({
      isHydrated: state.isHydrated,
      themeKey,
      availableThemeKeys,
      theme: MOBILE_V2_THEMES[themeKey],
      prefs,
      locale: prefs.locale,
      direction: prefs.direction,
      density: prefs.density,
      setTheme,
      setLocale,
      setDensity,
      reload: loadFromStorage,
    }),
    [state.isHydrated, themeKey, availableThemeKeys, prefs, setTheme, setLocale, setDensity, loadFromStorage],
  );

  // #1119: react-native-web flips a subtree from a View's `dir` and `lang`:
  // it sets the DOM attributes and the locale context its logical styles
  // read. React Native's View types omit both props, hence the spread.
  const children =
    Platform.OS === "web" ? (
      <View {...({ dir: direction, lang: locale } as object)} style={WEB_DIRECTION_ROOT_STYLE}>
        {props.children}
      </View>
    ) : (
      // forceRTL above applies on the next start only; this turns the layout now.
      <View style={direction === "rtl" ? NATIVE_RTL_ROOT_STYLE : NATIVE_LTR_ROOT_STYLE}>{props.children}</View>
    );

  return <MobileV2ThemeContext.Provider value={value}>{children}</MobileV2ThemeContext.Provider>;
}

const WEB_DIRECTION_ROOT_STYLE = { flex: 1 } as const;
const NATIVE_LTR_ROOT_STYLE = { flex: 1, direction: "ltr" } as const;
const NATIVE_RTL_ROOT_STYLE = { flex: 1, direction: "rtl" } as const;

/**
 * Read the current Mobile V2 theme context. Throws when called outside the
 * provider so a missing wrapper is loud rather than silently rendering with
 * the wrong tokens.
 */
export function useMobileV2Theme(): MobileV2ThemeContextValue {
  const value = React.useContext(MobileV2ThemeContext);
  if (value === null) {
    throw new Error(
      "useMobileV2Theme must be used inside a MobileV2ThemeProvider. Wrap the app root with MobileV2ThemeProvider.",
    );
  }
  return value;
}

/**
 * #600: the route list density and its toggle. The driver's in-session
 * toggle wins; the showcase otherwise uses its sample density; live mode
 * otherwise follows the stored preference on every render, so one that
 * loads after the first render still applies.
 */
export function useMobileV2RouteDensity(
  showcaseDensity: MobileV2DensityMode | null,
): readonly [MobileV2DensityMode, () => void] {
  const preference = useMobileV2Theme().density;
  const [toggled, setToggled] = React.useState<MobileV2DensityMode | null>(null);
  const density = toggled ?? showcaseDensity ?? preference;
  return [density, () => setToggled(density === "compact" ? "comfy" : "compact")];
}

/**
 * Same as useMobileV2Theme but returns null outside a provider. Useful for
 * components that may render in either V1 or V2 surfaces during the
 * migration phase.
 */
export function useOptionalMobileV2Theme(): MobileV2ThemeContextValue | null {
  return React.useContext(MobileV2ThemeContext);
}

// Exposed for advanced consumers (e.g. a Tweaks panel) that need access to
// the underlying React Context object without going through the hook.
export const __INTERNAL_MOBILE_V2_THEME = Object.freeze({
  Context: MobileV2ThemeContext,
});
