/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MobileV2CashDropScreen, type MobileV2CashDropScreenProps } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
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

const baseProps: MobileV2CashDropScreenProps = {
  theme: MOBILE_V2_THEMES.light,
  locale: "ar-SA",
  currency: "XTS",
  expectedSar: 100,
  countedSar: 90,
  safeLocation: "",
  supervisorName: "Synthetic",
  photoCaptured: true,
  onCountedChange: jest.fn(),
  onSupervisorChange: jest.fn(),
  onSubmit: jest.fn(),
};

function renderCashDrop(overrides: Partial<MobileV2CashDropScreenProps> = {}) {
  render(React.createElement(MobileV2CashDropScreen, { ...baseProps, ...overrides }));
}

test.each([
  ["en", "Adjust counted by \u2068-10\u2069", "Adjust counted by \u2068+10\u2069", "\u2068-10\u2069", "\u2068+10\u2069"],
  ["ar", "تعديل المبلغ المعدود بمقدار \u2068\u061c-١٠\u2069", "تعديل المبلغ المعدود بمقدار \u2068\u061c+١٠\u2069", "\u2068\u061c-١٠\u2069", "\u2068\u061c+١٠\u2069"],
])("cash drop names both signed count adjustment controls in %s", (locale, subtract, add, negative, positive) => {
  renderCashDrop({ locale });

  expect(screen.getByRole("button", { name: subtract }).textContent).toBe(negative);
  expect(screen.getByRole("button", { name: add }).textContent).toBe(positive);
});

test.each([
  ["en", "Expected \u2068100 SAR\u2069 · variance \u2068-10\u2069", "Submit drop · \u206890 SAR\u2069"],
  ["ar-SA", "المتوقع: \u2068١٠٠ SAR\u2069 · الفرق: \u2068\u061c-١٠\u2069", "إرسال إيداع النقد · \u2068٩٠ SAR\u2069"],
])("cash drop puts the default SAR code after the amount inside its isolate in %s", (locale, summary, submit) => {
  renderCashDrop({ locale, currency: undefined });

  expect(screen.getByText(summary)).toBeTruthy();
  expect(screen.getByRole("button", { name: submit }).textContent).toBe(submit);
});

test.each([
  [90, "Expected \u2068100 XTS\u2069 · variance \u2068-10\u2069", "Submit drop · \u206890 XTS\u2069"],
  [100, "Expected \u2068100 XTS\u2069 · variance \u2068+0\u2069", "Submit drop · \u2068100 XTS\u2069"],
])("English cash drop renders the signed variance and submit amount for %i XTS", (countedSar, summary, submit) => {
  renderCashDrop({ locale: "en", countedSar });

  expect(screen.getByText(summary)).toBeTruthy();
  expect(screen.getByRole("button", { name: submit }).textContent).toBe(submit);
});

test("Arabic cash drop localizes the counted hero and reuses its summary on the latest saved drop", () => {
  renderCashDrop({
    lastDrop: {
      decisionLogId: "synthetic",
      state: "variance",
      expectedSar: 95,
      actualSar: 89,
      varianceSar: -6,
    },
  });

  expect(screen.getByText("المبلغ المعدود")).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("المبلغ المعدود").value).toBe("٩٠");
  expect(screen.getByText("تم حفظ آخر إيداع نقدي")).toBeTruthy();
  expect(screen.getByText("\u2068٨٩ SAR\u2069 · يوجد فرق")).toBeTruthy();
  expect(screen.getByText("المتوقع: \u2068٩٥ SAR\u2069 · الفرق: \u2068\u061c-٦\u2069")).toBeTruthy();
  // #2143: the decision id renders in its own monospace run, so match the line's full text.
  expect(screen.getByText((own, el) => own !== "" && el?.textContent === "تم حفظ القرار syntheti · الآن")).toBeTruthy();
  expect(screen.queryByText(/^(?:Expected |Counted|Latest cash drop saved|Submit drop)/)).toBeNull();
});

test("Arabic cash drop shows an unavailable variance and a disabled submit before counting", () => {
  renderCashDrop({ countedSar: null });

  expect(screen.getByText("المتوقع: \u2068١٠٠ XTS\u2069 · الفرق: \u2068—\u2069")).toBeTruthy();
  const submit = screen.getByRole("button", { name: "إرسال إيداع النقد" });
  expect(submit.getAttribute("aria-disabled")).toBe("true");
});
