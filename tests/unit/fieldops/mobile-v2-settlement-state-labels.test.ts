/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import {
  EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
  MobileV2SettlementsScreen,
} from "../../../apps/fieldops/src/mobile-v2-settlements-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const row = {
  id: "synthetic-settlement",
  title: "Synthetic batch",
  kind: "cod",
  scopeType: "driver_shift",
  status: "posted",
  expectedAmount: 0,
  collectedAmount: 0,
  remittedAmount: 0,
  varianceAmount: 0,
  currency: "SAR",
  windowLabel: "Synthetic window",
  updatedAt: null,
};

test.each([
  ["en", "posted", "Posted"],
  ["en", "in_review", "Other status"],
  ["ar", "posted", "مرحّلة"],
  ["ar", "in_review", "حالة أخرى"],
] as const)("the V2 settlement ledger in %s labels state %s from the shared catalog", (locale, status, label) => {
  render(React.createElement(MobileV2SettlementsScreen, {
    theme: MOBILE_V2_THEMES.light,
    locale,
    data: { ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER, settlements: [{ ...row, status }] },
  }));

  expect(screen.getByText(label)).toBeTruthy();
  // main title-cased the raw code ("Posted", "In Review") in every locale.
  expect(screen.queryByText("In Review")).toBeNull();
  expect(screen.queryByText(status)).toBeNull();
});

test.each([
  ["USD", null, "$"],
  ["USD", "AED", "د.إ"],
  [null, null, null],
])("with organization currency %s and row currency %s, amounts read in %s", (currency, recorded, symbol) => {
  const { container } = render(React.createElement(MobileV2SettlementsScreen, {
    theme: MOBILE_V2_THEMES.light,
    locale: "en",
    currency,
    data: {
      ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
      summary: { ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER.summary, currency: recorded },
      settlements: [{ ...row, currency: recorded, expectedAmount: 731, status: "open" }],
    },
  }));

  expect(container.textContent).toContain(symbol === null ? "731" : `731 ${symbol}`);
  expect(container.textContent).not.toContain("SAR");
});
