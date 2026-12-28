/** @jest-environment jsdom */
// #1279: mixed-currency routes expose one handover action per recorded currency
// using matching server totals and independent readback, while keeping routes
// with unrecorded/null currency blocked (#1875 boundary).

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import {
  MobileV2CashDropScreen,
  type MobileV2CashDropLastDrop,
  type MobileV2CashDropScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import {
  MobileV2CodLedgerScreen,
  projectMobileV2CodLedgerTotals,
  type MobileV2CodLedgerStop,
} from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import {
  resolveMobileV2CashDropReadbacks,
  resolveMobileV2CashDropReadbacksByCurrency,
  resolveMobileV2CodHandovers,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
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
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [{ granted: true }],
  }),
);

const theme = MOBILE_V2_THEMES.light;
const aedDecisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sarDecisionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const mixedStops: ReadonlyArray<MobileV2CodLedgerStop> = [
  { id: "STP-1", seq: 1, customer: "Customer AED 1", amount: 100, currency: "AED", state: "paid" },
  { id: "STP-2", seq: 2, customer: "Customer AED 2", amount: 40, currency: "AED", state: "pending" },
  { id: "STP-3", seq: 3, customer: "Customer SAR 1", amount: 50, currency: "SAR", state: "paid" },
  { id: "STP-4", seq: 4, customer: "Customer SAR 2", amount: 70, currency: "SAR", state: "pending" },
];

const aedDrop: MobileV2CashDropLastDrop = {
  decisionLogId: aedDecisionId,
  state: "balanced",
  expectedSar: 100,
  actualSar: 100,
  varianceSar: 0,
  currency: "AED",
  submittedAt: "2026-12-28T10:00:00Z",
};

const sarDrop: MobileV2CashDropLastDrop = {
  decisionLogId: sarDecisionId,
  state: "balanced",
  expectedSar: 50,
  actualSar: 50,
  varianceSar: 0,
  currency: "SAR",
  submittedAt: "2026-12-28T10:05:00Z",
};

describe("resolveMobileV2CodHandovers (#1279)", () => {
  test("resolves one handover per recorded currency using matching server totals", () => {
    const ledgerTotals = projectMobileV2CodLedgerTotals(mixedStops, null);
    const handovers = resolveMobileV2CodHandovers({
      routeCashTotals: [
        { currency: "SAR", collectedAmount: 50.4 },
        { currency: "AED", collectedAmount: 100.6 },
      ],
      ledgerTotals,
      hasUnrecordedCash: false,
      fallback: null,
    });

    expect(handovers).toEqual([
      { currency: "AED", amount: 101 },
      { currency: "SAR", amount: 50 },
    ]);
  });

  test("keeps pending-only route currencies at 0 when server totals already exist for another currency", () => {
    const handovers = resolveMobileV2CodHandovers({
      routeCashTotals: [{ currency: "AED", collectedAmount: 100 }],
      ledgerTotals: [
        { currency: "AED", collected: 100, expected: 100 },
        { currency: "SAR", collected: 0, expected: 70 },
      ],
      hasUnrecordedCash: false,
      fallback: null,
    });

    expect(handovers).toEqual([
      { currency: "AED", amount: 100 },
      { currency: "SAR", amount: 0 },
    ]);
  });

  test("refuses handover whenever any unrecorded/null currency collection is present", () => {
    const ledgerTotals = projectMobileV2CodLedgerTotals(mixedStops, null);

    expect(
      resolveMobileV2CodHandovers({
        routeCashTotals: [
          { currency: "AED", collectedAmount: 100 },
          { currency: "SAR", collectedAmount: 50 },
          { currency: null, collectedAmount: 17.375 },
        ],
        ledgerTotals,
        hasUnrecordedCash: false,
      }),
    ).toEqual([]);

    expect(
      resolveMobileV2CodHandovers({
        routeCashTotals: [
          { currency: "AED", collectedAmount: 100 },
          { currency: "SAR", collectedAmount: 50 },
        ],
        ledgerTotals,
        hasUnrecordedCash: true,
      }),
    ).toEqual([]);

    for (const badCurrency of ["", "   ", "US", "INVALID"]) {
      expect(
        resolveMobileV2CodHandovers({
          routeCashTotals: [
            { currency: "AED", collectedAmount: 100 },
            { currency: badCurrency, collectedAmount: 15 },
          ],
          ledgerTotals,
          hasUnrecordedCash: false,
          fallback: { currency: "SAR", amount: 100 },
        }),
      ).toEqual([]);
    }
  });

  test("merges independent per-currency readbacks without overwriting another currency", () => {
    const byCurrency = resolveMobileV2CashDropReadbacksByCurrency({
      lastDrop: sarDrop,
      savedDropsByCurrency: { AED: aedDrop },
    });
    expect(byCurrency).toEqual({ AED: aedDrop, SAR: sarDrop });
    expect(
      resolveMobileV2CashDropReadbacks({
        lastDrop: sarDrop,
        savedDropsByCurrency: { AED: aedDrop },
      }),
    ).toEqual([aedDrop, sarDrop]);
  });
});

describe("MobileV2CodLedgerScreen mixed-currency handovers (#1279)", () => {
  test.each([
    [
      "en-SA",
      "Hand over \u2068100 د.إ\u2069 to cashier",
      "Hand over \u206850 SAR\u2069 to cashier",
      "100 د.إ",
      "50 SAR",
      EN_STRINGS.liveReads.codMixedCurrencyHandover,
    ],
    [
      "ar-SA",
      "تسليم \u2068١٠٠ د.إ\u2069 لأمين الصندوق",
      "تسليم \u2068٥٠ SAR\u2069 لأمين الصندوق",
      "١٠٠ د.إ",
      "٥٠ SAR",
      AR_STRINGS.liveReads.codMixedCurrencyHandover,
    ],
  ] as const)(
    "exposes per-currency handover actions and independent readbacks in %s",
    (locale, aedLabel, sarLabel, aedAmountText, sarAmountText, expectedNotice) => {
      const onHandOver = jest.fn();
      render(
        React.createElement(MobileV2CodLedgerScreen, {
          theme,
          locale,
          timeZone: "UTC",
          collected: 0,
          expected: 0,
          codTotals: projectMobileV2CodLedgerTotals(mixedStops, null),
          handoverOptions: [
            { currency: "AED", amount: 100 },
            { currency: "SAR", amount: 50 },
          ],
          lastHandoffs: [aedDrop, sarDrop],
          stops: mixedStops,
          onHandOver,
        }),
      );

      expect(screen.getByTestId("mobile-v2-cod-ledger-mixed-currency-notice").textContent).toContain(expectedNotice);

      const aedButton = screen.getByRole("button", { name: aedLabel });
      const sarButton = screen.getByRole("button", { name: sarLabel });
      expect(aedButton.getAttribute("aria-disabled")).not.toBe("true");
      expect(sarButton.getAttribute("aria-disabled")).not.toBe("true");

      fireEvent.click(aedButton);
      fireEvent.click(sarButton);
      expect(onHandOver).toHaveBeenNthCalledWith(1, "AED");
      expect(onHandOver).toHaveBeenNthCalledWith(2, "SAR");

      const aedReadback = screen.getByTestId("mobile-v2-cod-ledger-handoff-AED");
      const sarReadback = screen.getByTestId("mobile-v2-cod-ledger-handoff-SAR");
      expect(aedReadback.textContent).toContain(aedAmountText);
      expect(aedReadback.textContent).toContain(aedDecisionId.slice(0, 8));
      expect(sarReadback.textContent).toContain(sarAmountText);
      expect(sarReadback.textContent).toContain(sarDecisionId.slice(0, 8));
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.codLedgerCard.handOverLabel],
    ["ar-SA", AR_STRINGS.codLedgerCard.handOverLabel],
  ] as const)(
    "refuses mixed-currency handover when an unrecorded-currency collection is also present in %s",
    (locale, disabledButtonLabel) => {
      const onHandOver = jest.fn();
      const stopsWithUnrecorded: ReadonlyArray<MobileV2CodLedgerStop> = [
        ...mixedStops,
        { id: "STP-5", seq: 5, customer: "Customer Null", amount: 17.375, currency: null, state: "paid" },
      ];
      render(
        React.createElement(MobileV2CodLedgerScreen, {
          theme,
          locale,
          timeZone: "UTC",
          collected: 0,
          expected: 0,
          codTotals: projectMobileV2CodLedgerTotals(stopsWithUnrecorded, null),
          handoverOptions: [],
          stops: stopsWithUnrecorded,
          hasUnrecordedCash: true,
          onHandOver,
        }),
      );

      expect(screen.queryByTestId("mobile-v2-cod-ledger-handover-AED")).toBeNull();
      expect(screen.queryByTestId("mobile-v2-cod-ledger-handover-SAR")).toBeNull();
      const disabledButton = screen.getByRole("button", { name: disabledButtonLabel });
      expect(disabledButton.getAttribute("aria-disabled")).toBe("true");
    },
  );

  test("disables single-currency handover when caller supplies empty handoverOptions (server expected_currency null)", () => {
    const onHandOver = jest.fn();
    render(
      React.createElement(MobileV2CodLedgerScreen, {
        theme,
        locale: "en-SA",
        timeZone: "UTC",
        collected: 0,
        expected: 120,
        handoverOptions: [],
        currency: "SAR",
        stops: [{ id: "STP-1", seq: 1, customer: "Customer SAR", amount: 120, currency: "SAR", state: "pending" }],
        hasUnrecordedCash: false,
        onHandOver,
      }),
    );

    const disabledButton = screen.getByRole("button", { name: EN_STRINGS.codLedgerCard.handOverLabel });
    expect(disabledButton.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(disabledButton);
    expect(onHandOver).not.toHaveBeenCalled();
  });
});

describe("MobileV2CashDropScreen mixed-currency selection (#1279)", () => {
  test.each([
    [
      "en-SA",
      "Currency",
      "Select \u2068AED\u2069, expected \u2068100 د.إ\u2069",
      "Select \u2068SAR\u2069, expected \u206850 SAR\u2069",
      "Expected \u2068100 د.إ\u2069",
      "Expected \u206850 SAR\u2069",
    ],
    [
      "ar-SA",
      "العملة",
      "اختيار \u2068AED\u2069، المتوقع \u2068١٠٠ د.إ\u2069",
      "اختيار \u2068SAR\u2069، المتوقع \u2068٥٠ SAR\u2069",
      "المتوقع \u2068١٠٠ د.إ\u2069",
      "المتوقع \u2068٥٠ SAR\u2069",
    ],
  ] as const)(
    "renders per-currency selector with localized labels and amounts in %s",
    (locale, selectorHeading, aedOptionLabel, sarOptionLabel, aedExpectedLine, sarExpectedLine) => {
      const onSelectCurrency = jest.fn();
      const onCountedChange = jest.fn();
      const currencyOptions = [
        { currency: "AED", amount: 100 },
        { currency: "SAR", amount: 50 },
      ];
      const baseProps: MobileV2CashDropScreenProps = {
        theme,
        locale,
        timeZone: "UTC",
        expectedSar: 100,
        countedSar: 100,
        supervisorName: "",
        safeLocation: "Hub safe",
        currency: "AED",
        currencyOptions,
        onSelectCurrency,
        lastDrop: aedDrop,
        onCountedChange,
        onSupervisorChange: () => undefined,
        onSubmit: () => undefined,
      };

      const view = render(React.createElement(MobileV2CashDropScreen, baseProps));
      expect(screen.getByText(selectorHeading)).toBeTruthy();
      expect(screen.getByRole("button", { name: aedOptionLabel })).toBeTruthy();
      const sarButton = screen.getByRole("button", { name: sarOptionLabel });
      expect(screen.getByText(aedExpectedLine)).toBeTruthy();

      fireEvent.click(sarButton);
      expect(onSelectCurrency).toHaveBeenCalledWith("SAR");

      view.rerender(
        React.createElement(MobileV2CashDropScreen, {
          ...baseProps,
          currency: "SAR",
          expectedSar: 50,
          countedSar: null,
          lastDrop: null,
        }),
      );
      expect(screen.getByText(sarExpectedLine)).toBeTruthy();
      expect(screen.queryByText(aedDecisionId.slice(0, 8))).toBeNull();
    },
  );
});

