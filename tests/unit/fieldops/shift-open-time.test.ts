/** @jest-environment jsdom */
// #911: both FieldOps shift cards show the shift start through the shared
// FieldOps time formatter, in the display zone, and fall back the same way.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { getStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { ThemeProvider } from "../../../apps/fieldops/src/mobile-theme-context";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { ShiftSummaryScreen } from "../../../apps/fieldops/src/screens/ShiftSummaryScreen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const OPENED_AT = "2026-12-03T22:15:00Z";
const noop = () => undefined;

function renderClassic(locale: LocaleCode, openedAt: string, timeZone: string | undefined) {
  const copy = getStrings(locale).more;
  render(React.createElement(ThemeProvider, {
    value: { tokens: getTokensForTheme("light", "web"), appliedTheme: "light", mode: "light", setMode: noop },
    children: React.createElement(ShiftSummaryScreen, {
      shift: { openedAt },
      locale,
      timeZone,
      activeLabel: copy.activeShift,
      inactiveLabel: copy.noActiveShift,
      openedLabel: copy.shiftOpenedAt,
    }),
  }));
}

function renderV2(locale: LocaleCode, openedAt: string, timeZone: string | undefined) {
  render(React.createElement(MobileV2MoreScreen, {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    timeZone: timeZone ?? null,
    activeThemeKey: "hivis",
    availableThemeKeys: ["hivis"],
    onSelectTheme: noop,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: noop,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "Driver",
    userBadge: "0001",
    driverShift: { activeOpsSessionId: "shift-1", openedAt, canStart: true, isMutating: false, readinessLabel: null },
  }));
}

// [case, locale, openedAt, zone, classic card text, V2 card text]
// 22:15 UTC on 3 Dec is 1:15 AM on 4 Dec in Riyadh.
const CASES = [
  ["display zone", "en", OPENED_AT, "Asia/Riyadh", "Opened Dec 4, 2026, 1:15 AM", "Shift active since Dec 4, 2026, 1:15 AM"],
  ["display zone", "ar", OPENED_AT, "Asia/Riyadh", "بدأت في ٤ ديسمبر ٢٠٢٦، ١:١٥ ص", "الوردية نشطة منذ ٤ ديسمبر ٢٠٢٦، ١:١٥ ص"],
  ["missing zone uses UTC", "en", OPENED_AT, undefined, "Opened Dec 3, 2026, 10:15 PM", "Shift active since Dec 3, 2026, 10:15 PM"],
  ["missing zone uses UTC", "ar", OPENED_AT, undefined, "بدأت في ٣ ديسمبر ٢٠٢٦، ١٠:١٥ م", "الوردية نشطة منذ ٣ ديسمبر ٢٠٢٦، ١٠:١٥ م"],
  ["invalid zone", "en", OPENED_AT, "Invalid/Zone", "Opened Unavailable", "Shift active since Unavailable"],
  ["invalid zone", "ar", OPENED_AT, "Invalid/Zone", "بدأت في غير متاح", "الوردية نشطة منذ غير متاح"],
  ["invalid instant", "en", "invalid timestamp", "Asia/Riyadh", "Opened Unavailable", "Shift active since Unavailable"],
  ["invalid instant", "ar", "invalid timestamp", "Asia/Riyadh", "بدأت في غير متاح", "الوردية نشطة منذ غير متاح"],
] as const;

test.each(CASES)("classic shift card: %s (%s)", (_case, locale, openedAt, timeZone, classic) => {
  renderClassic(locale, openedAt, timeZone);
  expect(screen.getByText(classic)).toBeTruthy();
});

test.each(CASES)("V2 shift card: %s (%s)", (_case, locale, openedAt, timeZone, _classic, v2) => {
  renderV2(locale, openedAt, timeZone);
  expect(screen.getByText(v2)).toBeTruthy();
});
