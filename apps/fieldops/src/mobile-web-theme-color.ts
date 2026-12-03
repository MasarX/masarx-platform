// #1440: the web build's browser theme-color, the web side of the status bar.
// public/index.html holds the first-paint default (the default V2 theme); this
// keeps it on the theme the app shows.

import * as React from "react";
import { Platform } from "react-native";

/** Set the page's theme-color meta on web. Null leaves it to the other writer. */
export function useMobileWebThemeColor(color: string | null): void {
  React.useEffect(() => {
    if (Platform.OS !== "web" || color === null) return;
    globalThis.document?.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
  }, [color]);
}

/** The same, as an element a parent renders (App.tsx MobileThemeBoot). */
export function MobileWebThemeColor(props: { readonly color: string | null }): null {
  useMobileWebThemeColor(props.color);
  return null;
}
