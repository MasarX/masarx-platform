// Mobile V2 display preferences — user-controlled (theme, locale, direction,
// density) persisted in canonical KV. Locale and density are user
// preferences; the theme is the driver's choice within the tenant display
// policy (#992, resolveMobileV2ThemeChoices below).
//
// Coexists with mobile-shell-display.ts which serves V1 screens (light/dark
// only). V2 introduces a third "hivis" theme and the design's locale catalog
// (en-SA / ar-SA / ur-PK) plus an explicit density axis (comfy/compact).
//
// All loaders fail-safe: corrupt or missing KV values resolve to design
// defaults so a stale device never shows a broken shell.

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { KeyValueStore } from "@masarx/mobile-core";

import { type MobileDisplayPolicy, type MobileThemeMode, resolveEffectiveTheme } from "./mobile-shell-display";
import {
  MOBILE_V2_DEFAULT_THEME,
  MOBILE_V2_THEME_KEYS,
  MOBILE_V2_THEMES,
  resolveMobileV2ThemeKey,
  type MobileV2ThemeKey,
} from "./mobile-v2-themes";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type MobileV2LocaleCode = "en-SA" | "ar-SA" | "ur-PK";
export type MobileV2DirectionMode = "ltr" | "rtl";
export type MobileV2DensityMode = "comfy" | "compact";

export interface MobileV2DisplayPrefs {
  readonly theme: MobileV2ThemeKey;
  readonly locale: MobileV2LocaleCode;
  readonly direction: MobileV2DirectionMode;
  readonly density: MobileV2DensityMode;
}

export const MOBILE_V2_LOCALE_CODES: ReadonlyArray<MobileV2LocaleCode> = Object.freeze([
  "en-SA",
  "ar-SA",
  "ur-PK",
]);

export const MOBILE_V2_DEFAULT_LOCALE: MobileV2LocaleCode = "en-SA";
export const MOBILE_V2_DEFAULT_DENSITY: MobileV2DensityMode = "comfy";

export const MOBILE_V2_DEFAULT_DISPLAY_PREFS: MobileV2DisplayPrefs = Object.freeze({
  theme: MOBILE_V2_DEFAULT_THEME,
  locale: MOBILE_V2_DEFAULT_LOCALE,
  direction: "ltr",
  density: MOBILE_V2_DEFAULT_DENSITY,
});

// ---------------------------------------------------------------------------
// KV keys (canonical; namespaced under mobile.v2.* to avoid V1 collision)
// ---------------------------------------------------------------------------

export const MOBILE_V2_KV_KEYS = Object.freeze({
  theme: "mobile.v2.theme",
  locale: "mobile.v2.locale",
  density: "mobile.v2.density",
} as const);

/**
 * #992: the shell's old theme key in the app cache store. Nothing reads or
 * writes it except migrateMobileV2LegacyTheme, which carries it over once.
 */
export const MOBILE_V2_LEGACY_THEME_KEY = "theme_mode_v1";

// ---------------------------------------------------------------------------
// Normalizers (pure, fail-safe)
// ---------------------------------------------------------------------------

function normalizeString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Return canonical locale code from a candidate (case-insensitive). */
export function resolveMobileV2LocaleCode(candidate: unknown): MobileV2LocaleCode {
  const trimmed = normalizeString(candidate);
  if (trimmed !== null) {
    const lowered = trimmed.toLowerCase();
    for (const code of MOBILE_V2_LOCALE_CODES) {
      if (code.toLowerCase() === lowered) {
        return code;
      }
    }
  }
  return MOBILE_V2_DEFAULT_LOCALE;
}

/**
 * Resolve direction from a candidate, falling back to the locale's natural
 * direction. RTL locales: ar-SA, ur-PK. LTR locales: en-SA.
 */
export function resolveMobileV2Direction(input: {
  readonly value: unknown;
  readonly locale: MobileV2LocaleCode;
}): MobileV2DirectionMode {
  const trimmed = normalizeString(input.value);
  if (trimmed !== null) {
    const lowered = trimmed.toLowerCase();
    if (lowered === "ltr" || lowered === "rtl") return lowered;
  }
  return localeDirectionDefault(input.locale);
}

/** Direction implied by a locale (Arabic and Urdu subtags are RTL; others are LTR). */
export function localeDirectionDefault(locale: string): MobileV2DirectionMode {
  const primary = typeof locale === "string" ? locale.trim().toLowerCase().split(/[-_]/, 1)[0] : "";
  if (primary === "ar" || primary === "ur") return "rtl";
  return "ltr";
}

export function resolveMobileV2Density(candidate: unknown): MobileV2DensityMode {
  const trimmed = normalizeString(candidate);
  if (trimmed !== null) {
    const lowered = trimmed.toLowerCase();
    if (lowered === "comfy" || lowered === "compact") return lowered;
  }
  return MOBILE_V2_DEFAULT_DENSITY;
}

// ---------------------------------------------------------------------------
// Tenant display policy (#992)
// ---------------------------------------------------------------------------

/**
 * The V2 themes the tenant display policy offers, in Display order. A locked
 * policy offers only its forced theme, from the shell's own resolver. A free
 * choice offers the permitted light and dark, plus Hi-Vis, which has no policy
 * value; "system" has no V2 theme and is ignored (Design decision on #992).
 */
export function resolveMobileV2ThemeChoices(
  policy: MobileDisplayPolicy,
): ReadonlyArray<MobileV2ThemeKey> {
  if (!policy.enabled || !policy.allowThemeSelect) {
    const forced = resolveEffectiveTheme({ storedValue: null, policy });
    return Object.freeze([forced === "system" ? MOBILE_V2_DEFAULT_THEME : forced]);
  }
  const permitted: ReadonlyArray<string> = policy.allowedThemes;
  return Object.freeze(
    MOBILE_V2_THEME_KEYS.filter((key) => key === "hivis" || permitted.includes(key)),
  );
}

/**
 * The theme the shell applies: the saved one when offered, else the V2
 * default when offered (a free choice), else the forced theme.
 */
export function resolveMobileV2EffectiveTheme(
  saved: MobileV2ThemeKey,
  choices: ReadonlyArray<MobileV2ThemeKey>,
): MobileV2ThemeKey {
  if (choices.includes(saved)) return saved;
  return choices.includes(MOBILE_V2_DEFAULT_THEME) ? MOBILE_V2_DEFAULT_THEME : choices[0];
}

/** The shell theme mode for the native appearance: Hi-Vis is dark-based. */
export function toMobileShellThemeMode(theme: MobileV2ThemeKey): MobileThemeMode {
  return theme === "light" ? "light" : "dark";
}

/**
 * System chrome for a V2 theme (#1440), the one mapping for the native status
 * bar and the web browser bar: icons from the native appearance mode above,
 * the browser theme-color from the theme's window background.
 */
export function toMobileV2SystemChrome(theme: MobileV2ThemeKey): {
  readonly statusBarStyle: "light" | "dark";
  readonly webThemeColor: string;
} {
  return {
    statusBarStyle: toMobileShellThemeMode(theme) === "dark" ? "light" : "dark",
    webThemeColor: MOBILE_V2_THEMES[theme].bg,
  };
}

// ---------------------------------------------------------------------------
// Legacy theme key carry-over (#992)
// ---------------------------------------------------------------------------

/**
 * Carry a theme saved under the shell's old key into the V2 key, once. A saved
 * V2 theme wins. A legacy light or dark carries over. A legacy "system" has no
 * V2 theme, so nothing is written and the V2 default or the forced theme
 * applies. The old key is removed only after that, so a failed step is retried
 * on the next launch, and a second run finds nothing to do.
 */
export async function migrateMobileV2LegacyTheme(
  storage: MobileStorageAdapter,
  legacy: Pick<KeyValueStore, "get" | "remove">,
): Promise<void> {
  try {
    const saved = await legacy.get(MOBILE_V2_LEGACY_THEME_KEY);
    if (saved === null || saved === undefined) return;
    if ((saved === "light" || saved === "dark") && (await storage.getItem(MOBILE_V2_KV_KEYS.theme)) === null) {
      await storage.setItem(MOBILE_V2_KV_KEYS.theme, saved);
    }
    await legacy.remove(MOBILE_V2_LEGACY_THEME_KEY);
  } catch {
    // Retried on the next launch; the saved V2 theme or the V2 default applies meanwhile.
  }
}

// ---------------------------------------------------------------------------
// KV load / save (uses MobileStorageAdapter from @masarx/auth/mobile)
// ---------------------------------------------------------------------------

/**
 * Load all display preferences from KV. Any unset / corrupt value resolves
 * to its design default. Always returns a frozen prefs object; never throws.
 */
export async function loadMobileV2DisplayPrefs(
  storage: MobileStorageAdapter,
): Promise<MobileV2DisplayPrefs> {
  const [themeRaw, localeRaw, densityRaw] = await Promise.all([
    safeGet(storage, MOBILE_V2_KV_KEYS.theme),
    safeGet(storage, MOBILE_V2_KV_KEYS.locale),
    safeGet(storage, MOBILE_V2_KV_KEYS.density),
  ]);
  const theme = resolveMobileV2ThemeKey(themeRaw);
  const locale = resolveMobileV2LocaleCode(localeRaw);
  const direction = localeDirectionDefault(locale);
  const density = resolveMobileV2Density(densityRaw);
  return Object.freeze({ theme, locale, direction, density });
}

/**
 * Persist a single preference. Returns void; KV failures are swallowed (the
 * caller already reflects the change in memory and the next load just falls
 * back to the design default if persistence failed).
 */
export async function saveMobileV2Theme(
  storage: MobileStorageAdapter,
  theme: MobileV2ThemeKey,
): Promise<void> {
  await safeSet(storage, MOBILE_V2_KV_KEYS.theme, theme);
}

export async function saveMobileV2Locale(
  storage: MobileStorageAdapter,
  locale: MobileV2LocaleCode,
): Promise<void> {
  await safeSet(storage, MOBILE_V2_KV_KEYS.locale, locale);
}

export async function saveMobileV2Density(
  storage: MobileStorageAdapter,
  density: MobileV2DensityMode,
): Promise<void> {
  await safeSet(storage, MOBILE_V2_KV_KEYS.density, density);
}

/** Convenience: persist all prefs in one call. */
export async function saveMobileV2DisplayPrefs(
  storage: MobileStorageAdapter,
  prefs: MobileV2DisplayPrefs,
): Promise<void> {
  await Promise.all([
    saveMobileV2Theme(storage, prefs.theme),
    saveMobileV2Locale(storage, prefs.locale),
    saveMobileV2Density(storage, prefs.density),
  ]);
}

/**
 * Apply a partial change to a current prefs object. Recomputes direction
 * from the (possibly new) locale unless the caller pinned it explicitly.
 */
export function reduceMobileV2DisplayPrefs(
  current: MobileV2DisplayPrefs,
  patch: Partial<MobileV2DisplayPrefs>,
): MobileV2DisplayPrefs {
  const nextTheme = patch.theme !== undefined ? resolveMobileV2ThemeKey(patch.theme) : current.theme;
  const nextLocale =
    patch.locale !== undefined ? resolveMobileV2LocaleCode(patch.locale) : current.locale;
  const nextDensity =
    patch.density !== undefined ? resolveMobileV2Density(patch.density) : current.density;
  const nextDirection =
    patch.direction !== undefined
      ? resolveMobileV2Direction({ value: patch.direction, locale: nextLocale })
      : patch.locale !== undefined && patch.direction === undefined
        ? localeDirectionDefault(nextLocale)
        : current.direction;
  return Object.freeze({
    theme: nextTheme,
    locale: nextLocale,
    direction: nextDirection,
    density: nextDensity,
  });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function safeGet(storage: MobileStorageAdapter, key: string): Promise<string | null> {
  try {
    return await storage.getItem(key);
  } catch {
    return null;
  }
}

async function safeSet(storage: MobileStorageAdapter, key: string, value: string): Promise<void> {
  try {
    await storage.setItem(key, value);
  } catch {
    // Persistence is best-effort; an in-memory update has already happened.
  }
}
