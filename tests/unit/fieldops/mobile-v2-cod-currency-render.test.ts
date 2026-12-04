/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2StopScreen } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, async () => null],
}));

const theme = MOBILE_V2_THEMES.hivis;
const noop = () => undefined;

function renderCodStep(locale: string, codCurrency: string | null) {
  return render(React.createElement(MobileV2PodScreen, {
    theme,
    locale,
    policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["cod"], codCurrency: "SAR" },
    hasCod: true,
    codAmount: 42.5,
    codCurrency,
    failSheetOpen: false,
    onCloseFailSheet: noop,
    onCommit: noop,
    onExit: noop,
    onSubmitFail: noop,
  }));
}

test.each([
  [
    "en-SA",
    /Currency not recorded/,
    "Ask dispatch to record the currency before collecting cash.",
    "Ask dispatch to resolve the missing collection currency.",
  ],
  [
    "ar-SA",
    /لم تُسجَّل العملة/,
    "اطلب من فريق التوزيع تسجيل العملة قبل تحصيل المبلغ نقدًا.",
    "اطلب من فريق التوزيع معالجة غياب عملة التحصيل.",
  ],
] as const)("shows dispatch recovery in the COD step and saved stop in %s", (locale, status, podRecovery, stopRecovery) => {
  const pod = renderCodStep(locale, null);
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(podRecovery)).toBeTruthy();
  pod.unmount();

  render(React.createElement(MobileV2StopScreen, {
    theme,
    locale,
    terminalState: "done",
    stop: {
      ...MOBILE_V2_PREVIEW_STOP,
      cod: { amount: 42.5, currency: null },
      paymentCollection: {
        outcome: "collected",
        method: "cash",
        expectedAmount: 42.5,
        collectedAmount: 42.5,
        tenderedAmount: 50,
        changeDueAmount: 7.5,
        currency: null,
        source: "shipment_action",
      },
    },
  }));
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(stopRecovery)).toBeTruthy();
});

test("uses the recorded stop currency for tendering when it differs from policy (#1726)", () => {
  renderCodStep("en-SA", "USD");

  expect(screen.getByRole("button", { name: "Tendered 42.5 $" })).toBeTruthy();
  expect(screen.queryByText(/Currency not recorded/)).toBeNull();
});
