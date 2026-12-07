/** @jest-environment jsdom */
// #1112 and #302: FieldOps V2 amounts and ETAs follow the app language, not the
// device. English output stays exactly as before; Arabic gets Arabic digits,
// Arabic ETA units and the record's own currency symbol.
import * as React from "react";
import { render } from "@testing-library/react";

import { formatMobileV2CurrencyCompact, formatMobileV2Eta } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MobileV2TodayScreen, type MobileV2TodayScreenProps } from "../../../apps/fieldops/src/mobile-v2-today-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TripNavScreen } from "../../../apps/fieldops/src/mobile-v2-trip-nav-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const theme = MOBILE_V2_THEMES.light;
const LATIN_DIGIT = /[0-9]/;

describe("amounts follow the app locale", () => {
  test("English output is unchanged, with or without a locale", () => {
    for (const locale of [undefined, "en"]) {
      expect(formatMobileV2CurrencyCompact(1240, "SAR", { locale })).toBe("1,240 SAR");
      expect(formatMobileV2CurrencyCompact(1840, "SAR", { grouped: false, locale })).toBe("1840 SAR");
      expect(formatMobileV2CurrencyCompact(50, "ZZZ", { locale })).toBe("50 ZZZ");
    }
  });

  // On main the value ignores the app locale (raw digits or the device's), so each fails there.
  test("Arabic uses Arabic digits and the record's currency", () => {
    expect(formatMobileV2CurrencyCompact(100, "AED", { locale: "ar" })).toBe("١٠٠ د.إ");
    expect(formatMobileV2CurrencyCompact(320, "SAR", { grouped: false, locale: "ar-SA" })).toBe("٣٢٠ SAR");
    const grouped = formatMobileV2CurrencyCompact(1240, "SAR", { locale: "ar" });
    expect(grouped).toMatch(/^١.?٢٤٠ SAR$/u);
    expect(grouped).not.toMatch(LATIN_DIGIT);
  });
});

describe("ETAs follow the app locale", () => {
  test("English output is unchanged, with or without a locale", () => {
    for (const locale of [undefined, "en"]) {
      expect(formatMobileV2Eta(0, locale)).toBe("Now");
      expect(formatMobileV2Eta(Number.NaN, locale)).toBe("Now");
      expect(formatMobileV2Eta(45, locale)).toBe("45m");
      expect(formatMobileV2Eta(60, locale)).toBe("1h 0m");
      expect(formatMobileV2Eta(184, locale)).toBe("3h 4m");
    }
  });

  // On main the formatter returns English "Now", "h" and "m" for every locale.
  test("Arabic uses the catalog words and units with Arabic digits", () => {
    expect(formatMobileV2Eta(0, "ar")).toBe("الآن");
    expect(formatMobileV2Eta(45, "ar")).toBe("٤٥ د");
    expect(formatMobileV2Eta(75, "ar-SA")).toBe("١ س ١٥ د");
  });
});

describe("screens pass the app locale", () => {
  const today: MobileV2TodayScreenProps = {
    theme,
    locale: "ar",
    done: 1,
    total: 2,
    pending: 1,
    failed: 0,
    slaRisk: 0,
    etaFinish: "١٧:٠٠",
    distanceKm: null,
    codExpected: 1240,
    codCurrency: "SAR",
    blockers: [],
    activeStop: {
      id: "stop-1",
      seq: 1,
      customer: "مستلم تجريبي",
      address: "عنوان تجريبي",
      sla: "١٠:٣٠",
      cod: 100,
      codCurrency: "AED",
      fragile: false,
    },
  };

  // On main Today has no locale and shows "1,240 ﷼" and "100 د.إ".
  test("Today shows Arabic amounts in the record's currency", () => {
    const { container } = render(React.createElement(MobileV2TodayScreen, today));
    const text = container.textContent ?? "";
    expect(text).toContain(formatMobileV2CurrencyCompact(1240, "SAR", { locale: "ar" }));
    expect(text).toContain("١٠٠ د.إ");
    expect(text).not.toContain("1,240");
    expect(text).not.toContain("100 د.إ");
  });

  // On main trip navigation shows "1h 15m" whatever the locale.
  test("trip navigation shows an Arabic ETA", () => {
    const { container } = render(
      React.createElement(MobileV2TripNavScreen, {
        theme,
        locale: "ar",
        trip: {
          id: "trip-1",
          vehicle: "مركبة تجريبية",
          destName: "مركز تجريبي",
          etaMin: 75,
          distanceKm: 12,
          plannedArrive: "١٠:٣٠",
          nextInstructionPrimary: "انعطف يميناً",
          nextInstructionSecondary: "بعد ٢٠٠ م",
        },
      }),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("١ س ١٥ د");
    expect(text).not.toContain("1h 15m");
  });
});
