/** @jest-environment jsdom */
// #1112 / #1555 GO follow-ups (items 1-5):
// 1. Arabic/English COD ledger subtitle plural forms (0, 1, 2, 3-10, 11-99, 100+).
// 2. ar-AE / ar-SA / ar / en numeral policy across money, counts, times and screens.
// 3. Unified amount + currency formatting (symbol, code, intl-code) and unified sign rendering.
// 4. End of Route (EOR) own unknown-state fallback instead of codLedgerCard.savedState.
// 5. Deprecated formatMobileV2Currency honours its `localized` option and optional `locale`.

import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsSubmittedTime,
  selectFieldOpsPluralCategory,
} from "../../../apps/fieldops/src/i18n";
import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import {
  formatMobileV2CodLedgerSubtitle,
  formatMobileV2Currency,
  formatMobileV2CurrencyCompact,
  formatMobileV2Eta,
  formatMobileV2Number,
  resolveMobileV2CurrencySymbol,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
  MobileV2SettlementsScreen,
} from "../../../apps/fieldops/src/mobile-v2-settlements-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")],
  }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [null, jest.fn()],
  }),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return {
    __esModule: true,
    default: Shape,
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const theme = MOBILE_V2_THEMES.light;
const ARABIC_INDIC = /[٠-٩]/;

afterEach(cleanup);

describe("Item 1: COD ledger subtitle CLDR plural forms", () => {
  test.each([
    [0, "zero"],
    [1, "one"],
    [2, "two"],
    [3, "few"],
    [7, "few"],
    [10, "few"],
    [11, "many"],
    [12, "many"],
    [99, "many"],
    [100, "other"],
    [101, "other"],
    [102, "other"],
    [103, "few"],
    [110, "few"],
    [111, "many"],
  ] as const)("selectFieldOpsPluralCategory maps Arabic %i to %s", (count, expected) => {
    expect(selectFieldOpsPluralCategory("ar", count)).toBe(expected);
    expect(selectFieldOpsPluralCategory("ar-SA", count)).toBe(expected);
    expect(selectFieldOpsPluralCategory("ar-AE", count)).toBe(expected);
  });

  test.each([
    [0, "لا توجد محطات تحصيل نقدي - المتوقع 0 SAR", "لا توجد محطات تحصيل نقدي - المتوقع ٠ SAR"],
    [1, "محطة تحصيل نقدي واحدة - المتوقع 100 SAR", "محطة تحصيل نقدي واحدة - المتوقع ١٠٠ SAR"],
    [2, "محطتا تحصيل نقدي - المتوقع 200 SAR", "محطتا تحصيل نقدي - المتوقع ٢٠٠ SAR"],
    [3, "3 محطات تحصيل نقدي - المتوقع 300 SAR", "٣ محطات تحصيل نقدي - المتوقع ٣٠٠ SAR"],
    [10, "10 محطات تحصيل نقدي - المتوقع 1,000 SAR", "١٠ محطات تحصيل نقدي - المتوقع ١٬٠٠٠ SAR"],
    [11, "11 محطة تحصيل نقدي - المتوقع 1,100 SAR", "١١ محطة تحصيل نقدي - المتوقع ١٬١٠٠ SAR"],
    [100, "100 محطة تحصيل نقدي - المتوقع 10,000 SAR", "١٠٠ محطة تحصيل نقدي - المتوقع ١٠٬٠٠٠ SAR"],
  ] as const)(
    "Arabic ledgerSubtitle uses the right plural form and numeral policy for %i stops",
    (count, expectedAe, expectedSa) => {
      const amountAe = formatMobileV2CurrencyCompact(count * 100, "SAR", {
        locale: "ar-AE",
        currencyDisplay: "code",
      });
      const amountSa = formatMobileV2CurrencyCompact(count * 100, "SAR", {
        locale: "ar-SA",
        currencyDisplay: "code",
      });
      const outAe = formatMobileV2CodLedgerSubtitle(count, amountAe, "ar-AE");
      const outSa = formatMobileV2CodLedgerSubtitle(count, amountSa, "ar-SA");
      expect(outAe).toBe(expectedAe);
      expect(outAe).not.toMatch(ARABIC_INDIC);
      expect(outSa).toBe(expectedSa);
      expect(formatMobileV2CodLedgerSubtitle(count, amountSa, "ar")).toBe(expectedSa);
    },
  );

  test.each([
    [0, "0 cash stops - 0 SAR expected"],
    [1, "1 cash stop - 100 SAR expected"],
    [2, "2 cash stops - 200 SAR expected"],
    [10, "10 cash stops - 1,000 SAR expected"],
    [11, "11 cash stops - 1,100 SAR expected"],
    [100, "100 cash stops - 10,000 SAR expected"],
  ] as const)("English ledgerSubtitle distinguishes singular 1 from plural %i", (count, expected) => {
    const amount = formatMobileV2CurrencyCompact(count * 100, "SAR", {
      locale: "en",
      currencyDisplay: "code",
    });
    expect(formatMobileV2CodLedgerSubtitle(count, amount, "en")).toBe(expected);
  });
});

describe("Item 2: ar-AE / ar-SA / ar / en numeral policy consistency", () => {
  test.each([
    ["en", "1,234.5 SAR", "1,234.5 SAR", "AED\u00a040.25", "1234", "1h 15m", "1:45 AM", false],
    ["ar-AE", "1,234.5 SAR", "1,234.5 SAR", "\u200f40.25\u00a0AED", "1234", "1 س 15 د", "1:45 ص", false],
    ["ar", "١٬٢٣٤٫٥ SAR", "١٬٢٣٤٫٥ SAR", "\u200f٤٠٫٢٥\u00a0AED", "١٢٣٤", "١ س ١٥ د", "١:٤٥ ص", true],
    ["ar-SA", "١٬٢٣٤٫٥ SAR", "١٬٢٣٤٫٥ SAR", "\u200f٤٠٫٢٥\u00a0AED", "١٢٣٤", "١ س ١٥ د", "١:٤٥ ص", true],
  ] as const)(
    "money, counts, ETA and time formatters obey the numeral policy for %s",
    (locale, symbolMoney, codeMoney, intlMoney, countStr, etaStr, timeStr, expectArabicDigits) => {
      const symbolOut = formatMobileV2CurrencyCompact(1234.5, "SAR", { locale });
      const codeOut = formatMobileV2CurrencyCompact(1234.5, "SAR", {
        locale,
        currencyDisplay: "code",
      });
      const intlOut = formatMobileV2CurrencyCompact(40.25, "AED", {
        locale,
        currencyDisplay: "intl-code",
      });
      const countOut = formatMobileV2Number(1234, locale);
      const etaOut = formatMobileV2Eta(75, locale);
      const timeOut = formatFieldOpsSubmittedTime("2026-03-08T06:45:00Z", locale, "America/New_York");

      expect(symbolOut).toBe(symbolMoney);
      expect(codeOut).toBe(codeMoney);
      expect(intlOut).toBe(intlMoney);
      expect(countOut).toBe(countStr);
      expect(etaOut).toBe(etaStr);
      expect(timeOut).toBe(timeStr);

      if (!expectArabicDigits) {
        for (const out of [symbolOut, codeOut, intlOut, countOut, etaOut, timeOut]) {
          expect(out).not.toMatch(ARABIC_INDIC);
        }
      }
    },
  );

  test("CashDrop keeps Latin digits in ar-AE and Arabic-Indic digits in ar-SA", () => {
    const base = {
      theme,
      currency: "SAR",
      expectedSar: 100,
      countedSar: 90,
      safeLocation: "",
      supervisorName: "Synthetic",
      photoCaptured: true,
      onCountedChange: jest.fn(),
      onSupervisorChange: jest.fn(),
      onSubmit: jest.fn(),
    };

    const ae = render(React.createElement(MobileV2CashDropScreen, { ...base, locale: "ar-AE" }));
    expect(screen.getByText("المبلغ المعدود")).toBeTruthy();
    const aeInput = screen.getByLabelText<HTMLInputElement>("المبلغ المعدود");
    expect(aeInput.value).toBe("90");
    expect(aeInput.value).not.toMatch(ARABIC_INDIC);
    expect(screen.getByText("المتوقع: \u2068100 SAR\u2069 · الفرق: \u2068\u200e-10\u2069")).toBeTruthy();
    expect(screen.getByRole("button", { name: "تعديل المبلغ المعدود بمقدار \u2068\u200e+10\u2069" })).toBeTruthy();
    expect(ae.container.textContent ?? "").not.toMatch(ARABIC_INDIC);
    ae.unmount();

    render(React.createElement(MobileV2CashDropScreen, { ...base, locale: "ar-SA" }));
    expect(screen.getByLabelText<HTMLInputElement>("المبلغ المعدود").value).toBe("٩٠");
    expect(screen.getByText("المتوقع: \u2068١٠٠ SAR\u2069 · الفرق: \u2068\u061c-١٠\u2069")).toBeTruthy();
  });

  test.each([
    ["en", "1,250 SAR", "+25 SAR", "-15 SAR", false],
    ["ar-AE", "1,250 SAR", "\u200e+25 SAR", "\u200e-15 SAR", false],
    ["ar-SA", "١٬٢٥٠ SAR", "\u061c+٢٥ SAR", "\u061c-١٥ SAR", true],
  ] as const)(
    "Settlements renders summary and row amounts with unified currency and sign in %s",
    (locale, expectedStr, posVarStr, negVarStr, expectArabicDigits) => {
      const { container } = render(
        React.createElement(MobileV2SettlementsScreen, {
          theme,
          locale,
          data: {
            ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
            summary: {
              count: 1,
              expectedAmount: 1250,
              collectedAmount: 1275,
              remittedAmount: 1275,
              varianceAmount: 25,
              currency: "SAR",
            },
            settlements: [
              {
                id: "settlement-1",
                title: "Synthetic batch",
                kind: "cod",
                scopeType: "driver_shift",
                status: "posted",
                expectedAmount: 1250,
                collectedAmount: 1235,
                remittedAmount: 1235,
                varianceAmount: -15,
                currency: "SAR",
                windowLabel: "Synthetic window",
                updatedAt: null,
              },
            ],
          },
        }),
      );
      const text = container.textContent ?? "";
      expect(text).toContain(expectedStr);
      expect(text).toContain(posVarStr);
      expect(text).toContain(negVarStr);
      if (!expectArabicDigits) expect(text).not.toMatch(ARABIC_INDIC);
    },
  );
});

describe("Item 3: unified currency symbol, sign rendering and EOR intl-code formatting", () => {
  test("resolveMobileV2CurrencySymbol resolves known symbols and trims unknown codes", () => {
    expect(resolveMobileV2CurrencySymbol("SAR")).toBe("SAR");
    expect(resolveMobileV2CurrencySymbol("  aed  ")).toBe("د.إ");
    expect(resolveMobileV2CurrencySymbol("usd")).toBe("$");
    expect(resolveMobileV2CurrencySymbol("ZZZ")).toBe("ZZZ");
    expect(resolveMobileV2CurrencySymbol("")).toBe("");
    expect(resolveMobileV2CurrencySymbol(null)).toBe("");
  });

  test.each([
    ["en", "+10 SAR", "-10 SAR", "0 SAR"],
    ["ar-AE", "\u200e+10 SAR", "\u200e-10 SAR", "0 SAR"],
    ["ar", "\u061c+١٠ SAR", "\u061c-١٠ SAR", "٠ SAR"],
    ["ar-SA", "\u061c+١٠ SAR", "\u061c-١٠ SAR", "٠ SAR"],
  ] as const)("formatMobileV2CurrencyCompact signDisplay exceptZero in %s", (locale, pos, neg, zero) => {
    expect(formatMobileV2CurrencyCompact(10, "SAR", { locale, signDisplay: "exceptZero" })).toBe(pos);
    expect(formatMobileV2CurrencyCompact(-10, "SAR", { locale, signDisplay: "exceptZero" })).toBe(neg);
    expect(formatMobileV2CurrencyCompact(0, "SAR", { locale, signDisplay: "exceptZero" })).toBe(zero);
    expect(formatMobileV2CurrencyCompact(-0, "SAR", { locale, signDisplay: "exceptZero" })).toBe(zero);
  });

  test.each([
    ["en", "+15 SAR", "+0.375"],
    ["ar-AE", "\u200e+15 SAR", "\u200e+0.375"],
    ["ar-SA", "\u061c+١٥ SAR", "\u061c+٠٫٣٧٥"],
  ] as const)(
    "COD ledger hero and handoff variances share Intl signDisplay in %s",
    (locale, heroVariance, handoffVariance) => {
      const { container } = render(
        React.createElement(MobileV2CodLedgerScreen, {
          theme,
          locale,
          timeZone: null,
          collected: 50,
          expected: 100,
          codTotals: [
            { currency: "AED", collected: 60, expected: 100, armedExpected: 60 },
            { currency: "SAR", collected: 55, expected: 120, armedExpected: 40 },
          ],
          stops: [],
          lastHandoff: {
            decisionLogId: "test-handoff",
            state: "variance",
            submittedAt: null,
            currency: "KWD",
            actualSar: 13.625,
            expectedSar: 13.25,
            varianceSar: 0.375,
          },
        }),
      );
      const text = container.textContent ?? "";
      expect(text).toContain(heroVariance);
      expect(text).toContain(handoffVariance);
      if (locale === "ar-AE") expect(text).not.toMatch(ARABIC_INDIC);
    },
  );

  test.each([
    ["en", "\u2068AED\u00a040.25\u2069", false],
    ["ar-AE", "\u2068\u200f40.25\u00a0AED\u2069", false],
    ["ar-SA", "\u2068\u200f٤٠٫٢٥\u00a0AED\u2069", true],
  ] as const)(
    "EOR per-currency cash uses unified intl-code formatting with numeral policy in %s",
    (locale, expectedCash, expectArabicDigits) => {
      const { container } = render(
        React.createElement(MobileV2EorScreen, {
          theme,
          locale,
          timeZone: null,
          summary: { delivered: 10, failed: 0, total: 10 },
          checklist: [{ id: "cash", icon: "cash", label: "Hand over COD cash", sub: "" }],
          cashByCurrency: [{ currency: "AED", declared: 40.25, counted: 40.25 }],
          checked: new Set<string>(),
          onToggle: () => {},
        }),
      );
      const text = container.textContent ?? "";
      expect(text).toContain(expectedCash);
      if (!expectArabicDigits) expect(text).not.toMatch(ARABIC_INDIC);
    },
  );
});

describe("Item 4: End of Route unknown-state fallback", () => {
  const summary = { delivered: 17, failed: 3, total: 21 };

  test.each([
    ["en", EN_STRINGS.eor.reconStateFallback, EN_STRINGS.codLedgerCard.savedState],
    ["ar", AR_STRINGS.eor.reconStateFallback, AR_STRINGS.codLedgerCard.savedState],
    ["ar-AE", AR_STRINGS.eor.reconStateFallback, AR_STRINGS.codLedgerCard.savedState],
    ["ar-SA", AR_STRINGS.eor.reconStateFallback, AR_STRINGS.codLedgerCard.savedState],
  ] as const)(
    "EOR uses its own unknown-state fallback in %s instead of codLedgerCard.savedState",
    (locale, expectedFallback, ledgerSavedState) => {
      expect(expectedFallback).not.toBe(ledgerSavedState);
      const { container } = render(
        React.createElement(MobileV2EorScreen, {
          theme,
          locale,
          timeZone: null,
          summary,
          checklist: [],
          checked: new Set<string>(),
          onToggle: () => {},
          lastRecon: {
            decisionLogId: "test-recon",
            state: "pending_review",
            submittedAt: null,
            parcelsCount: 5,
            mismatchCount: 0,
            cashDeclared: 0,
            cashCounted: 0,
            cashVariance: 0,
            walletStatus: "synced",
          },
        }),
      );
      const text = container.textContent ?? "";
      expect(text).toContain(expectedFallback);
      expect(text).not.toContain("pending_review");
      expect(text).not.toContain("Pending Review");
      // The subtitle must use EOR's fallback, not the ledger's savedState.
      expect(text).not.toContain(`${ledgerSavedState} ·`);
    },
  );
});

describe("Item 5: deprecated formatMobileV2Currency honours localized and locale options", () => {
  test("localized defaults to true (ar-SA) and respects explicit locale including ar-AE", () => {
    expect(formatMobileV2Currency(1240, "SAR")).toBe("١٬٢٤٠ SAR");
    expect(formatMobileV2Currency(1240, "SAR", { localized: true })).toBe("١٬٢٤٠ SAR");
    expect(formatMobileV2Currency(1240, "SAR", { localized: true, locale: "ar-SA" })).toBe("١٬٢٤٠ SAR");
    expect(formatMobileV2Currency(1240, "SAR", { localized: true, locale: "ar-AE" })).toBe("1,240 SAR");
    expect(formatMobileV2Currency(1240, "SAR", { localized: true, locale: "en" })).toBe("1,240 SAR");
  });

  test("localized:false forces unlocalized English compact output even with an Arabic locale", () => {
    expect(formatMobileV2Currency(1240, "SAR", { localized: false })).toBe("1,240 SAR");
    expect(formatMobileV2Currency(1240, "SAR", { localized: false, locale: "ar-SA" })).toBe("1,240 SAR");
    expect(formatMobileV2Currency(12.34567, "KWD", { localized: false })).toBe("12.34567 د.ك");
    expect(formatMobileV2Currency(12.34567, "KWD", { localized: true, locale: "ar-SA" })).toBe("١٢٫٣٤٥٦٧ د.ك");
  });
});
