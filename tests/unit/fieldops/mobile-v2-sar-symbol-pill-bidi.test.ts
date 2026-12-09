/** @jest-environment jsdom */
// #2063: FieldOps Arabic COD Ledger & Cash Drop must never emit missing-glyph
// U+FDFC (﷼) tofu boxes for SAR, and Arabic expected-amount pills must keep
// natural RTL label/colon/value bidi order instead of reversing under LTR.

import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import {
  formatMobileV2Currency,
  formatMobileV2CurrencyCompact,
  isolateFieldOpsValue,
  resolveMobileV2CurrencySymbol,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { FxChip, FxNumberPad, resolveFxChipDirection } from "../../../apps/fieldops/src/mobile-v2-primitives";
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
const U_FDFC = "\ufdfc";

afterEach(cleanup);

describe("#2063: SAR currency display never emits missing-glyph U+FDFC", () => {
  test("resolveMobileV2CurrencySymbol maps SAR to font-safe SAR and preserves other currency symbols", () => {
    expect(resolveMobileV2CurrencySymbol("SAR")).toBe("SAR");
    expect(resolveMobileV2CurrencySymbol(" sar ")).toBe("SAR");
    expect(resolveMobileV2CurrencySymbol("SAR")).not.toContain(U_FDFC);

    expect(resolveMobileV2CurrencySymbol("AED")).toBe("د.إ");
    expect(resolveMobileV2CurrencySymbol("USD")).toBe("$");
    expect(resolveMobileV2CurrencySymbol("EUR")).toBe("€");
    expect(resolveMobileV2CurrencySymbol("GBP")).toBe("£");
    expect(resolveMobileV2CurrencySymbol("KWD")).toBe("د.ك");
    expect(resolveMobileV2CurrencySymbol("BHD")).toBe("د.ب");
    expect(resolveMobileV2CurrencySymbol("QAR")).toBe("ر.ق");
    expect(resolveMobileV2CurrencySymbol("OMR")).toBe("ر.ع.");
  });

  test.each(["en", "ar", "ar-SA", "ar-AE"] as const)(
    "formatMobileV2CurrencyCompact and formatMobileV2Currency never emit U+FDFC for SAR in %s",
    (locale) => {
      const outputs = [
        formatMobileV2CurrencyCompact(1240, "SAR", { locale }),
        formatMobileV2CurrencyCompact(1240, "SAR", { locale, grouped: false }),
        formatMobileV2CurrencyCompact(1240, "SAR", { locale, exact: true }),
        formatMobileV2CurrencyCompact(1240, "SAR", { locale, currencyDisplay: "code" }),
        formatMobileV2CurrencyCompact(1240, "SAR", { locale, currencyDisplay: "intl-code" }),
        formatMobileV2CurrencyCompact(-10, "SAR", { locale, signDisplay: "exceptZero" }),
        formatMobileV2CurrencyCompact(10, "SAR", { locale, signDisplay: "exceptZero" }),
        formatMobileV2Currency(1240, "SAR", { localized: true, locale }),
        formatMobileV2Currency(1240, "SAR", { localized: false, locale }),
      ];
      for (const out of outputs) {
        expect(out).toContain("SAR");
        expect(out).not.toContain(U_FDFC);
      }
    },
  );

  test("FxNumberPad default suffix uses font-safe SAR and never U+FDFC", () => {
    const { container } = render(
      React.createElement(FxNumberPad, {
        theme,
        value: "1240",
        onChange: jest.fn(),
      }),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("SAR");
    expect(text).not.toContain(U_FDFC);
  });

  test("Arabic Cash Drop and COD Ledger screens render SAR consistently with zero U+FDFC", () => {
    const cashDrop = render(
      React.createElement(MobileV2CashDropScreen, {
        theme,
        locale: "ar-SA",
        currency: "SAR",
        expectedSar: 1240,
        countedSar: 1240,
        safeLocation: "خزنة المركز",
        supervisorName: "",
        lastDrop: {
          decisionLogId: "dec-12345678",
          state: "balanced",
          expectedSar: 1240,
          actualSar: 1240,
          varianceSar: 0,
          currency: "SAR",
          submittedAt: null,
        },
        onCountedChange: jest.fn(),
        onSupervisorChange: jest.fn(),
        onSubmit: jest.fn(),
      }),
    );

    const cashText = cashDrop.container.textContent ?? "";
    expect(cashText).not.toContain(U_FDFC);
    expect(screen.getByText("\u2068SAR\u2069")).toBeTruthy();
    expect(screen.getByText("\u2068١٬٢٤٠ SAR\u2069 · مطابق")).toBeTruthy();
    expect(screen.getAllByText("المتوقع: \u2068١٬٢٤٠ SAR\u2069 · الفرق: \u2068\u061c+٠\u2069")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "إرسال إيداع النقد · \u2068١٬٢٤٠ SAR\u2069" })).toBeTruthy();
    cashDrop.unmount();

    const ledger = render(
      React.createElement(MobileV2CodLedgerScreen, {
        theme,
        locale: "ar-SA",
        timeZone: null,
        collected: 1240,
        expected: 1240,
        armedExpected: 1240,
        currency: "SAR",
        stops: [
          { id: "STP-1", seq: 1, customer: "عميل تجريبي", amount: 1240, currency: "SAR", state: "paid" },
        ],
        lastHandoff: {
          decisionLogId: "dec-12345678",
          state: "balanced",
          expectedSar: 1240,
          actualSar: 1240,
          varianceSar: 0,
          currency: "SAR",
          submittedAt: null,
        },
      }),
    );

    const ledgerText = ledger.container.textContent ?? "";
    expect(ledgerText).not.toContain(U_FDFC);
    expect(screen.getAllByText("١٬٢٤٠ SAR")).toHaveLength(3);
  });

  test("EOR fallback subtitle parses grouped thousands and multi-currency SAR without splitting at thousands comma", () => {
    const view = render(
      React.createElement(MobileV2EorScreen, {
        theme,
        locale: "ar-SA",
        timeZone: null,
        currency: "SAR",
        summary: { delivered: 10, failed: 0, total: 10 },
        checklist: [
          { id: "cash", icon: "cash", label: "Hand over COD cash", sub: "1,240 SAR collected" },
        ],
        checked: new Set<string>(),
        onToggle: jest.fn(),
      }),
    );
    const singleText = view.container.textContent ?? "";
    expect(singleText).toContain("تم تحصيل \u2068\u200f١٬٢٤٠٫٠٠\u00a0SAR\u2069");
    expect(singleText).not.toContain("1,240 SAR collected");
    expect(singleText).not.toContain(U_FDFC);

    view.rerender(
      React.createElement(MobileV2EorScreen, {
        theme,
        locale: "ar-SA",
        timeZone: null,
        currency: "SAR",
        summary: { delivered: 10, failed: 0, total: 10 },
        checklist: [
          { id: "cash", icon: "cash", label: "Hand over COD cash", sub: "100 AED, 1,240 SAR collected" },
        ],
        checked: new Set<string>(),
        onToggle: jest.fn(),
      }),
    );
    const multiText = view.container.textContent ?? "";
    expect(multiText).toContain("تم تحصيل \u2068\u200f١٠٠٫٠٠\u00a0AED\u2069");
    expect(multiText).toContain("تم تحصيل \u2068\u200f١٬٢٤٠٫٠٠\u00a0SAR\u2069");
    expect(multiText).not.toContain(U_FDFC);
  });
});

describe("#2063: Cash Drop & COD Ledger Arabic expected-amount pill bidi order", () => {
  test("resolveFxChipDirection keeps Arabic-leading prose RTL and numeric/English labels LTR", () => {
    const arCashDropPill = AR_STRINGS.cashDrop.expectedAmount.replace("{amount}", () =>
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(1240, "SAR", { locale: "ar-SA" })),
    );
    const enCashDropPill = EN_STRINGS.cashDrop.expectedAmount.replace("{amount}", () =>
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(1240, "SAR", { locale: "en" })),
    );

    expect(arCashDropPill).toBe("المبلغ المتوقع: \u2068١٬٢٤٠ SAR\u2069");
    expect(enCashDropPill).toBe("\u20681,240 SAR\u2069 expected");

    expect(resolveFxChipDirection(arCashDropPill)).toBe("rtl");
    expect(resolveFxChipDirection([" ", "\u2068", "المبلغ المتوقع: ", "\u2068١٬٢٤٠ SAR\u2069"])).toBe("rtl");
    expect(resolveFxChipDirection("لم تُسجَّل العملة")).toBe("rtl");
    expect(resolveFxChipDirection("تحصيل ٣٢٠ SAR")).toBe("rtl");
    expect(resolveFxChipDirection(enCashDropPill)).toBe("ltr");
    expect(resolveFxChipDirection([120, " SAR"])).toBe("ltr");
    expect(resolveFxChipDirection("١٬٢٤٠ SAR")).toBe("ltr");
    expect(resolveFxChipDirection("١٢٠ د.إ")).toBe("ltr");
    expect(resolveFxChipDirection("+١٨ SAR")).toBe("ltr");
    expect(resolveFxChipDirection(arCashDropPill, "ltr")).toBe("ltr");
    expect(resolveFxChipDirection(enCashDropPill, "rtl")).toBe("rtl");
  });

  test("FxChip renders Arabic Cash Drop expected-amount pill with dir='rtl' and isolated amount", () => {
    const arPill = AR_STRINGS.cashDrop.expectedAmount.replace("{amount}", () =>
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(1240, "SAR", { locale: "ar-SA" })),
    );
    const enPill = EN_STRINGS.cashDrop.expectedAmount.replace("{amount}", () =>
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(1240, "SAR", { locale: "en" })),
    );

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FxChip, { theme, tone: "warning", icon: "cash", dense: true, mono: true }, arPill),
        React.createElement(FxChip, { theme, tone: "warning", icon: "cash", dense: true, mono: true }, enPill),
      ),
    );

    // #2143: the Latin currency code of this monospace chip renders in its own run, so match the chip text in full.
    const arNode = screen.getByText((own, el) => own !== "" && el?.textContent === arPill);
    expect(arNode.getAttribute("dir")).toBe("rtl");
    expect(arNode.textContent).toBe("المبلغ المتوقع: \u2068١٬٢٤٠ SAR\u2069");
    expect(arNode.textContent).not.toContain(U_FDFC);

    const enNode = screen.getByText(enPill);
    expect(enNode.getAttribute("dir")).toBe("ltr");
    expect(enNode.textContent).toBe("\u20681,240 SAR\u2069 expected");
  });

  test("preview shell isolates both Cash Drop and COD Ledger header expected-amount pills", () => {
    const previewSource = fs
      .readFileSync(path.resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    expect(previewSource).toContain(
      'strings.cashDrop.expectedAmount.replace("{amount}", () =>\n        isolateFieldOpsValue(formatMobileV2CurrencyCompact(liveCashDrop.expectedSar, liveCashDropCurrency, { locale: ctx.locale })),',
    );
    expect(previewSource).toContain(
      'strings.cashDrop.expectedAmount.replace("{amount}", () => isolateFieldOpsValue(liveCodLedgerExpectedLabel))',
    );
  });
});
