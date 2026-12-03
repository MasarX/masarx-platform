// #1440: the web build's browser theme-color, the web side of the status bar.
// public/index.html and manifest.json hold the first-paint value, the page
// background of the light boot screen. After that, MobileWebThemeColorHost in
// App.tsx MobileThemeBoot is the only writer: it shows the app theme, or the
// V2 theme while the V2 status bar is mounted and reports it.

import * as React from "react";
import { Platform } from "react-native";

/** undefined: no V2 status bar mounted; null: mounted, its theme still loading. */
type ReportedColor = string | null | undefined;

const ReportContext = React.createContext<(color: ReportedColor) => void>(() => undefined);

/** The one theme-color writer: the app theme unless the V2 status bar reports its own. */
export function MobileWebThemeColorHost(props: {
  readonly appThemeColor: string;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const [reported, setReported] = React.useState<ReportedColor>(undefined);
  const color = reported === undefined ? props.appThemeColor : reported;
  React.useEffect(() => {
    // null: the V2 theme is loading, so the bar keeps its colour rather than flash.
    if (Platform.OS !== "web" || color === null) return;
    globalThis.document?.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
  }, [color]);
  return React.createElement(ReportContext.Provider, { value: setReported }, props.children);
}

/**
 * The V2 status bar reports its theme colour, or null while its theme loads.
 * Unmounting hands the bar back to the app theme.
 */
export function useReportMobileWebThemeColor(color: string | null): void {
  const report = React.useContext(ReportContext);
  React.useEffect(() => {
    report(color);
    return () => report(undefined);
  }, [report, color]);
}
