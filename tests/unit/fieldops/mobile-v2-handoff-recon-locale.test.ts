/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import { getStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { formatMobileV2CurrencyCompact } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const theme = MOBILE_V2_THEMES.light;
const summary = { delivered: 17, failed: 3, total: 21 };

function renderRecords(locale: LocaleCode, timeZone: string, submittedAt: string | null) {
  const settings = { theme, locale, timeZone };
  const cash = { decisionLogId: "test-handoff", state: "saved", submittedAt };
  const ledger = render(React.createElement(MobileV2CodLedgerScreen, {
    ...settings, collected: 0, expected: 0, stops: [],
    lastHandoff: { ...cash, currency: "KWD", actualSar: 13.625, expectedSar: 13.25, varianceSar: 0.375 },
  }));
  const eor = render(React.createElement(MobileV2EorScreen, {
    ...settings, summary, checklist: [], checked: new Set<string>(), onToggle: () => {},
    lastRecon: { ...cash, parcelsCount: 1234, mismatchCount: 12, cashDeclared: 0, cashCounted: 0, cashVariance: 0, walletStatus: "synced" },
  }));
  return { ledger: ledger.container.textContent, eor: eor.container.textContent };
}

test.each([
  ["2026-03-08T06:45:00Z", "1:45 AM", "١:٤٥ ص"],
  ["2026-03-08T07:15:00Z", "3:15 AM", "٣:١٥ ص"],
  ["2026-03-08T17:45:00Z", "1:45 PM", "١:٤٥ م"],
  ["2026-03-08T05:00:00Z", "12:00 AM", "١٢:٠٠ ص"],
  ["2026-03-08T16:00:00Z", "12:00 PM", "١٢:٠٠ م"],
] as const)("both readbacks show %s in the app zone in English and Arabic", (instant, en, ar) => {
  for (const [locale, expected] of [["en", en], ["ar", ar]] as const) {
    const { ledger, eor } = renderRecords(locale, "America/New_York", instant);
    expect(ledger).toContain(expected);
    expect(eor).toContain(expected);
  }
});

test.each(["en", "ar"] as const)("reconciliation parcel, mismatch and summary counts use %s digits", (locale) => {
  renderRecords(locale, "Asia/Tokyo", null);
  const digits = new Intl.NumberFormat(locale, { numberingSystem: locale === "ar" ? "arab" : "latn" });
  const copy = getStrings(locale).eor;
  for (const value of [1234, summary.delivered, summary.failed, 85]) {
    expect(screen.getByText(digits.format(value))).toBeTruthy();
  }
  expect(screen.getByText("/" + digits.format(summary.total))).toBeTruthy();
  expect(screen.getByText(copy.mismatchUnitMany.replace("{count}", digits.format(12)))).toBeTruthy();
});

test.each([null, "invalid"])("an absent or malformed submission time uses the Arabic fallback (%s)", (value) => {
  const { ledger, eor } = renderRecords("ar", "Asia/Tokyo", value);
  expect(ledger).toContain(getStrings("ar").eor.justNow);
  expect(eor).toContain(getStrings("ar").eor.justNow);
});

test("the stored handover amount and signed variance retain their digits", () => {
  const { ledger } = renderRecords("ar", "Asia/Tokyo", "2026-03-08T06:45:00Z");
  expect(ledger).toContain("١٣٫٦٢٥ د.ك");
  expect(ledger).toContain("١٣٫٢٥ د.ك");
  expect(ledger).toContain(new Intl.NumberFormat("ar", { numberingSystem: "arab", signDisplay: "exceptZero" }).format(0.375));
});

test("an invalid display zone shows the localized unavailable label", () => {
  const { ledger, eor } = renderRecords("ar", "Invalid/Zone", "2026-03-08T06:45:00Z");
  expect(ledger).toContain(getStrings("ar").shell.unavailable);
  expect(eor).toContain(getStrings("ar").shell.unavailable);
});

test.each([false, true])("the Arabic Route stop keeps its ungrouped currency precision (grouped rows: %s)", (grouped) => {
  const view = { id: "all", name: "All", emoji: "", builtin: true };
  const rows = [{
    id: "stop-1", seq: 1, customer: "Sample", address: "", sla: "", status: "pending" as const,
    cod: 1234.625, codCurrency: "KWD", fragile: false, attempts: 0,
  }];
  render(React.createElement(MobileV2RouteScreen, {
    theme, locale: "ar", activeView: view, views: [view], rows, totalStops: 1,
    groups: grouped ? [{ key: "group", label: "Group", rows }] : undefined,
    searchValue: "", density: "comfy", sortLabel: "", groupLabel: "", filterCount: 0, dirty: false,
  }));
  expect(screen.getByText("١٢٣٤٫٦٢٥ د.ك")).toBeTruthy();
});

test("calculated money hides floating-point residue and saved subunits retain their precision", () => {
  expect(formatMobileV2CurrencyCompact(0.1 + 0.2, "USD")).toBe("0.3 $");
  expect(formatMobileV2CurrencyCompact(12.34567, "KWD", { locale: "ar", exact: true })).toBe("١٢٫٣٤٥٦٧ د.ك");
});

test.each([
  ["ur-PK", "1,234"],
  ["ar-SA", "١٬٢٣٤"],
  ["ar-AE", "1,234"],
])("the ledger and End of Route show the same digits for app locale %s", (locale, digits) => {
  const ledger = render(React.createElement(MobileV2CodLedgerScreen, { theme, locale, timeZone: null, collected: 1234, expected: 0, stops: [] }));
  const eor = render(React.createElement(MobileV2EorScreen, {
    theme, locale, timeZone: null, summary, checklist: [], checked: new Set<string>(), onToggle: () => {},
    lastRecon: { decisionLogId: "test-recon", state: "clean", submittedAt: null, parcelsCount: 1234, mismatchCount: 0,
      cashDeclared: 0, cashCounted: 0, cashVariance: 0, walletStatus: "synced" },
  }));
  expect(ledger.container.textContent).toContain(digits);
  expect(eor.container.textContent).toContain(digits);
});

test("the Arabic ledger card and reconciliation show catalog text and an ungrouped stop number", () => {
  const ledger = render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale: "ar", timeZone: null, collected: 0, expected: 0,
    stops: [{ id: "S-1", seq: 1234, customer: "Sample", amount: 5, state: "paid" as const }],
    lastHandoff: { decisionLogId: "test-handoff", state: "balanced", submittedAt: null, currency: "SAR", actualSar: 5, expectedSar: 5, varianceSar: 0 },
  }));
  const text = ledger.container.textContent ?? "";
  for (const arabic of [
    "تم حفظ آخر تسليم لنقد الدفع عند الاستلام", "مطابق", "تم حفظ القرار test-han · الآن",
    "سجل المحطات", "S-1 · المحطة ١٢٣٤", "التسليم إلى أمين الصندوق",
  ]) expect(text).toContain(arabic);
  expect(ledger.container.querySelector('[aria-label="سلّم النقد المحصّل إلى أمين الصندوق"]')).not.toBeNull();
  for (const english of ["Latest COD handoff", "Balanced", "Saved", "Decision", "stop", "Per-stop", "Hand over", "١٬٢٣٤"]) {
    expect(text).not.toContain(english);
  }
  expect(ledger.container.innerHTML).not.toContain("Hand over");

  const unknown = render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale: "ar", timeZone: null, collected: 0, expected: 0, stops: [],
    lastHandoff: { decisionLogId: "test-handoff", state: "requested", submittedAt: null, currency: "SAR", actualSar: 5, expectedSar: 5, varianceSar: 0 },
  }));
  expect(unknown.container.textContent).toContain("تم الحفظ");
  expect(unknown.container.textContent).not.toContain("Requested");

  const eor = render(React.createElement(MobileV2EorScreen, {
    theme, locale: "ar", timeZone: null, summary, checklist: [], checked: new Set<string>(), onToggle: () => {},
    lastRecon: { decisionLogId: "test-recon", state: "with_variances", submittedAt: null, parcelsCount: 1, mismatchCount: 0,
      cashDeclared: 0, cashCounted: 0, cashVariance: 0, walletStatus: "synced" },
  }));
  const reconText = eor.container.textContent ?? "";
  expect(reconText).toContain("مع فروقات");
  expect(reconText).toContain("المحفظة متزامنة");
  for (const english of ["With Variances", "synced"]) expect(reconText).not.toContain(english);
});

test("an English stop number is not grouped", () => {
  const ledger = render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale: "en", timeZone: null, collected: 0, expected: 0,
    stops: [{ id: "S-1", seq: 1234, customer: "Sample", amount: 5, state: "pending" as const }],
  }));
  expect(ledger.container.textContent).toContain("S-1 · stop 1234");
});
