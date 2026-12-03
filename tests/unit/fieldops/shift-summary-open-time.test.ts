/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { getStrings } from "../../../apps/fieldops/src/i18n";
import { ThemeProvider } from "../../../apps/fieldops/src/mobile-theme-context";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { ShiftSummaryScreen } from "../../../apps/fieldops/src/screens/ShiftSummaryScreen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

test.each([
  ["en", /Dec 4, 2026.*1:15\s*AM/u],
  ["ar", /٤ ديسمبر ٢٠٢٦.*١:١٥\s*ص/u],
] as const)("shift summary shows the local date and time in %s", (locale, expected) => {
  const copy = getStrings(locale).more;
  const props = {
    shift: { openedAt: "2026-12-03T22:15:00Z" },
    locale,
    timeZone: "Asia/Riyadh",
    activeLabel: copy.activeShift,
    inactiveLabel: copy.noActiveShift,
    openedLabel: copy.shiftOpenedAt,
  };

  render(React.createElement(ThemeProvider, {
    value: { tokens: getTokensForTheme("light", "web"), appliedTheme: "light", mode: "light", setMode: () => undefined },
    children: React.createElement(ShiftSummaryScreen, props),
  }));

  expect(screen.getByTestId("mobile-driver-shift-status").textContent).toMatch(expected);
});
