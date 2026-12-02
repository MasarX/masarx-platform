/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import { getStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";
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

test.each(["en", "ar"] as const)("both %s readbacks display the app zone across a DST boundary", (locale) => {
  // Select a zone different from the host even when CI itself runs in New York.
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone === "America/New_York" ? "Asia/Tokyo" : "America/New_York";
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone, hour: "2-digit", minute: "2-digit", numberingSystem: locale === "ar" ? "arab" : "latn",
  });
  for (const instant of ["2026-03-08T06:45:00Z", "2026-03-08T07:15:00Z"]) {
    const { ledger, eor } = renderRecords(locale, timeZone, instant);
    const expected = clock.format(new Date(instant));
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
  expect(screen.getByText(copy.mismatchUnit.replace("{count}", digits.format(12)))).toBeTruthy();
});

test.each([null, "invalid"])("an absent or malformed submission time uses the Arabic fallback (%s)", (value) => {
  const { ledger, eor } = renderRecords("ar", "Asia/Tokyo", value);
  expect(ledger).toContain(getStrings("ar").eor.justNow);
  expect(eor).toContain(getStrings("ar").eor.justNow);
});
