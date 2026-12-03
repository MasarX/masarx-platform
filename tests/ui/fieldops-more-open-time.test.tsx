import * as React from "react";
import { render, screen } from "@testing-library/react";

import { getStrings } from "../../apps/fieldops/src/i18n";
import { MobileV2MoreScreen } from "../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
}, { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });

function renderShift(locale: "en" | "ar", openedAt: string) {
  const props = {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    timeZone: "Asia/Riyadh",
    activeThemeKey: "hivis" as const,
    availableThemeKeys: ["hivis"] as const,
    onSelectTheme: () => undefined,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: () => undefined,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "Driver",
    userBadge: "0001",
    driverShift: { activeOpsSessionId: "shift-1", openedAt, canStart: true, isMutating: false, readinessLabel: null },
  };
  render(React.createElement(MobileV2MoreScreen, props));
}

test.each([
  ["en", /Shift active since .*Dec 4, 2026.*1:15\s*AM/u],
  ["ar", /الوردية نشطة منذ \u2068٤ ديسمبر ٢٠٢٦.*١:١٥\s*ص\u2069/u],
] as const)("More shows the local shift start in %s", (locale, expected) => {
  renderShift(locale, "2026-12-03T22:15:00Z");
  expect(screen.getByText(expected)).toBeTruthy();
});

test("More still shows the active shift if the timestamp is invalid", () => {
  renderShift("en", "invalid timestamp");
  expect(screen.getByText(getStrings("en").more.activeShift, { exact: true })).toBeTruthy();
});
