/** @jest-environment jsdom */
// On a phone, forceRTL turns the layout on the next start only. The root view
// carries the direction, so a language change turns the open app at once.
import * as React from "react";
import { act, render } from "@testing-library/react";

import { MOBILE_V2_DEFAULT_DISPLAY_PREFS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2ThemeProvider, useMobileV2Theme } from "../../../apps/fieldops/src/mobile-v2-theme-context";

const mockForceRtl = jest.fn();
const mockRootStyles: Array<{ direction?: string }> = [];

jest.mock("react-native", () => ({
  I18nManager: { isRTL: false, allowRTL: jest.fn(), forceRTL: (rtl: boolean) => mockForceRtl(rtl) },
  Platform: { OS: "ios" },
  View: ({ style, children }: { style: { direction?: string }; children: unknown }) => {
    mockRootStyles.push(style);
    return children;
  },
}));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

test("a language change turns the native layout without a restart", () => {
  const storage = { getItem: async () => null, setItem: jest.fn(async () => undefined), removeItem: async () => undefined };
  let setLocale: ((locale: "ar-SA" | "en-SA") => void) | undefined;
  function Probe(): null {
    setLocale = useMobileV2Theme().setLocale;
    return null;
  }
  const providerProps = { storage, initialPrefs: MOBILE_V2_DEFAULT_DISPLAY_PREFS } as React.ComponentProps<typeof MobileV2ThemeProvider>;
  render(React.createElement(MobileV2ThemeProvider, providerProps, React.createElement(Probe)));
  expect(mockRootStyles.at(-1)?.direction).toBe("ltr");
  act(() => setLocale?.("ar-SA"));
  expect(mockRootStyles.at(-1)?.direction).toBe("rtl");
  expect(mockForceRtl).toHaveBeenLastCalledWith(true);
  expect(storage.setItem).toHaveBeenCalledWith("mobile.v2.locale", "ar-SA");
});
