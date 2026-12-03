/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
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

function renderCashDrop(countedSar: number | null) {
  render(React.createElement(MobileV2CashDropScreen, {
    theme: MOBILE_V2_THEMES.light,
    locale: "ar-SA",
    currency: "XTS",
    expectedSar: 100,
    countedSar,
    safeLocation: "",
    supervisorName: "Synthetic",
    photoCaptured: true,
    onCountedChange: jest.fn(),
    onSupervisorChange: jest.fn(),
    onSubmit: jest.fn(),
  }));
}

const signedArabic = new Intl.NumberFormat("ar", { numberingSystem: "arab", signDisplay: "always" });

test("Arabic cash drop names the count adjustment controls with the signed values", () => {
  renderCashDrop(90);

  for (const delta of [-10, 10]) {
    const amount = signedArabic.format(delta);
    const name = "تعديل المبلغ المعدود بمقدار \u2068" + amount + "\u2069";
    expect(screen.getByRole("button", { name }).textContent).toBe(amount);
  }
  expect(screen.queryByRole("button", { name: /^Adjust counted by/ })).toBeNull();
});

test("Arabic cash drop displays the separately isolated expected, variance and submit values", () => {
  renderCashDrop(90);

  expect(screen.getByText("المتوقع: \u2068١٠٠ XTS\u2069 · الفرق: \u2068" + signedArabic.format(-10) + "\u2069")).toBeTruthy();
  const submit = "إرسال إيداع النقد · \u2068٩٠ XTS\u2069";
  expect(screen.getByRole("button", { name: submit }).textContent).toBe(submit);
  expect(screen.queryByText(/^(?:Expected |Submit drop)/)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Submit cash drop/ })).toBeNull();
});

test("Arabic cash drop shows an unavailable variance and a disabled submit before counting", () => {
  renderCashDrop(null);

  expect(screen.getByText("المتوقع: \u2068١٠٠ XTS\u2069 · الفرق: \u2068—\u2069")).toBeTruthy();
  const submit = screen.getByRole("button", { name: "إرسال إيداع النقد" });
  expect(submit.getAttribute("aria-disabled")).toBe("true");
});
