/** @jest-environment jsdom */
import * as React from "react";
import { render } from "@testing-library/react";

import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { resolveSavedCashDropLines } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, jest.fn()],
}));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const theme = MOBILE_V2_THEMES.light;

function renderBoth(locale: string, state: string) {
  const drop = { decisionLogId: "synthetic-decision", state, submittedAt: null, currency: "SAR", expectedSar: 5, actualSar: 5, varianceSar: 0 };
  const cashDrop = render(React.createElement(MobileV2CashDropScreen, {
    theme, locale, expectedSar: 5, countedSar: null, supervisorName: "", safeLocation: "", lastDrop: drop,
    onCountedChange: jest.fn(), onSupervisorChange: jest.fn(),
  }));
  const ledger = render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale, timeZone: null, collected: 0, expected: 0, stops: [], lastHandoff: drop,
  }));
  return { cashDrop: cashDrop.container.textContent ?? "", ledger: ledger.container.textContent ?? "" };
}

test.each([
  ["en", "balanced", "Balanced", "Decision syntheti saved Just now"],
  ["en", "requested", "Saved", "Decision syntheti saved Just now"],
  ["ar", "variance", "يوجد فرق", "تم حفظ القرار syntheti · الآن"],
  ["ar", "requested", "تم الحفظ", "تم حفظ القرار syntheti · الآن"],
])("the %s cash drop and COD ledger show the same %s state and decision line", (locale, state, label, decision) => {
  expect(resolveSavedCashDropLines({ state, decisionLogId: "synthetic-decision" }, locale === "ar" ? "الآن" : "Just now", locale))
    .toEqual({ state: label, decision });

  const { cashDrop, ledger } = renderBoth(locale, state);
  for (const text of [cashDrop, ledger]) {
    expect(text).toContain(label);
    expect(text).toContain(decision);
    expect(text).not.toContain(state === "requested" ? "Requested" : "Submitted");
  }
});
