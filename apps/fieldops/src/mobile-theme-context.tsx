import * as React from "react";
import type { KeyValueStore } from "@masarx/mobile-core";
import type { AppliedTheme, ThemeMode, ThemeTokens } from "./mobile-theme";

export type ThemeContextValue = {
  tokens: ThemeTokens;
  appliedTheme: AppliedTheme;
  mode: ThemeMode;
  /** Sets the shell mode; the V2 theme provider reports the theme it applies (#992). */
  setMode: (mode: ThemeMode) => void | Promise<void>;
  /** #992: the signed-in store holding the shell's old theme key, carried over once by the V2 provider. */
  legacyThemeStore?: Pick<KeyValueStore, "get" | "remove">;
};

export const ThemeContext = React.createContext<ThemeContextValue | null>(null);
ThemeContext.displayName = "FieldOpsThemeContext";

export type ThemeProviderProps = {
  value: ThemeContextValue;
  children: React.ReactNode;
};

export function ThemeProvider({ value, children }: ThemeProviderProps) {
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = React.useContext(ThemeContext);
  if (value === null) {
    throw new Error("useTheme() must be called inside a <ThemeProvider> (mobile-theme-context).");
  }
  return value;
}

export function useThemedStyles<T>(factory: (tokens: ThemeTokens) => T): T {
  const { tokens } = useTheme();
  return React.useMemo(() => factory(tokens), [factory, tokens]);
}
