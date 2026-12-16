/** @jest-environment jsdom */
// #302 (PR #2127 re-check NO_GO at 6f6347ba): the loader cut-off is a localized
// 12-hour clock with an Arabic day period ("٧:٣٠ ص", "7:30 ص"), so it must follow
// the screen's direction. A forced-LTR run (FxLtrText, dir="ltr") lays "7:30 ص"
// out as "ص 7:30" for an Arabic reader. DESIGN.md: "Never force `direction: ltr`".
// Both cases use only interfaces that existed at 6f6347ba and fail there because
// the cut-off sits in FxLtrText.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { resolveDirectionForLocale, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { formatMobileV2WallClock } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MobileV2LoaderTodayScreen } from "../../../apps/fieldops/src/mobile-v2-loader-today-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Path: Shape, Rect: Shape, G: Shape };
});

const APP_SRC = resolve(__dirname, "../../../apps/fieldops/src");
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

afterEach(cleanup);

describe("loader cut-off clock follows the screen direction (#2127 re-check finding 1)", () => {
  test.each([
    ["ar-AE", /^7:30\s/],
    ["ar-SA", /^٧:٣٠\s/],
    ["ar", /^٧:٣٠\s/],
  ] as const)("%s renders the cut-off in the RTL run, not a forced-LTR one", (locale, clockShape) => {
    render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: {
          ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
          locale: locale as MobileV2LocaleCode,
          direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
        },
        children: React.createElement(MobileV2LoaderTodayScreen, {
          theme: MOBILE_V2_THEMES.light,
          locale,
          waveLabel: "",
          cutOff: "07:30",
          coldChainCount: 0,
          liveRoutes: 0,
          totalParcels: 0,
          scannedParcels: 0,
          driversWaiting: 0,
          quickActions: [],
          drivers: [],
        }),
      }),
    );

    const clock = formatMobileV2WallClock("07:30", locale);
    // The localized clock carries the Arabic day period after the time.
    expect(clock).toMatch(clockShape);
    expect(clock).toMatch(/[صم]$/);
    const node = Array.from(document.body.querySelectorAll<HTMLElement>("*")).find(
      (el) => el.childElementCount === 0 && el.textContent === clock,
    );
    expect(node).toBeDefined();
    // No forced-LTR wrapper; the run sits in the screen's RTL tree (its own
    // dir may be "auto", which resolves to RTL from the Arabic day period).
    expect(node?.getAttribute("dir")).not.toBe("ltr");
    expect(node?.closest('[dir="ltr"]') ?? null).toBeNull();
    expect(node?.closest('[dir="rtl"]') ?? null).not.toBeNull();
  });
});

describe("forced-LTR runs on the six warehouse screens hold only ids, codes and numbers", () => {
  const SCREENS = [
    "mobile-v2-bay-board-screen.tsx",
    "mobile-v2-bay-detail-screen.tsx",
    "mobile-v2-inbound-dock-screen.tsx",
    "mobile-v2-loader-manifest-screen.tsx",
    "mobile-v2-loader-today-screen.tsx",
    "mobile-v2-manifest-detail-screen.tsx",
  ] as const;

  test.each(SCREENS)("%s puts no clock or catalog text inside FxLtrText", (file) => {
    const source = readFileSync(join(APP_SRC, file), "utf8");
    const runs = Array.from(source.matchAll(/<FxLtrText\b[\s\S]*?<\/FxLtrText>/g)).map((match) => match[0]);
    const withText = runs.filter((run) =>
      /formatMobileV2WallClock|formatFieldOpsTemplate|createFieldOpsTimeFormatter|\bstrings\.|\bcopy\./.test(run),
    );
    expect(withText).toEqual([]);
  });
});
