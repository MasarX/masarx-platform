/** @jest-environment jsdom */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock("react-native-svg", () => {
  const ReactActual = jest.requireActual("react");
  const Svg = (props: Record<string, unknown>) => ReactActual.createElement("svg", props);
  const Primitive = (props: Record<string, unknown>) => ReactActual.createElement("span", props);
  return { __esModule: true, default: Svg, Circle: Primitive, Path: Primitive, Rect: Primitive };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import { ScreenShell } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { getStrings } from "../../../apps/fieldops/src/i18n";

function ThrowingChild({ shouldThrow, label = "Screen body ready" }: { shouldThrow: boolean; label?: string }) {
  if (shouldThrow) throw new Error("Request returned 503");
  return <div>{label}</div>;
}

describe("FieldOps ScreenShell error boundary isolation", () => {
  test("isolates child render crashes, keeps app bar mounted, localizes in Arabic, and recovers on retry or screen switch", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let shouldThrow = true;
      const Body = () => <ThrowingChild shouldThrow={shouldThrow} />;

      const { rerender } = render(
        <MobileV2ThemeProvider initialPrefs={{ theme: "hivis", locale: "ar", direction: "rtl", density: "comfortable" }}>
          <ScreenShell title="المهام">
            <Body />
          </ScreenShell>
        </MobileV2ThemeProvider>
      );

      // App bar title remains visible while the screen body renders the localized fallback.
      expect(screen.getByText("المهام")).toBeTruthy();
      const alert = screen.getByTestId("mobile-v2-screen-error-boundary");
      expect(alert.textContent).toContain(getStrings("ar").errorBoundary.server.title);
      expect(alert.textContent).toContain(getStrings("ar").errorBoundary.server.body);

      shouldThrow = false;
      fireEvent.click(screen.getByTestId("mobile-v2-screen-error-retry"));
      expect(screen.getByText("Screen body ready")).toBeTruthy();

      // Crash again, then navigate to another screen title to verify automatic resetKey recovery.
      shouldThrow = true;
      rerender(
        <MobileV2ThemeProvider initialPrefs={{ theme: "hivis", locale: "ar", direction: "rtl", density: "comfortable" }}>
          <ScreenShell title="المهام">
            <ThrowingChild shouldThrow />
          </ScreenShell>
        </MobileV2ThemeProvider>
      );
      expect(screen.getByTestId("mobile-v2-screen-error-boundary")).toBeTruthy();

      rerender(
        <MobileV2ThemeProvider initialPrefs={{ theme: "hivis", locale: "ar", direction: "rtl", density: "comfortable" }}>
          <ScreenShell title="المسار">
            <ThrowingChild shouldThrow={false} label="Route screen ready" />
          </ScreenShell>
        </MobileV2ThemeProvider>
      );
      expect(screen.getByText("Route screen ready")).toBeTruthy();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
