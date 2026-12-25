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
  timeZone: null,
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
  renderCashDrop({ locale, currency: "XTS" });

  expect(screen.getByRole("button", { name: subtract }).textContent).toBe(negative);
  expect(screen.getByRole("button", { name: add }).textContent).toBe(positive);
});

test.each([
  ["en", "Expected \u2068100 SAR\u2069", "Hand over \u206890 SAR\u2069"],
  ["ar-SA", "المتوقع \u2068١٠٠ SAR\u2069", "تسليم \u2068٩٠ SAR\u2069"],
])("cash drop puts the default SAR code after the amount inside its isolate in %s", (locale, summary, submit) => {
  renderCashDrop({ locale, currency: undefined });

  expect(screen.getByText(summary)).toBeTruthy();
  expect(screen.getByRole("button", { name: submit }).textContent).toBe(submit);
});

test.each([
  [90, "Short \u206810 XTS\u2069", "Hand over \u206890 XTS\u2069"],
  [100, "Matches", "Hand over \u2068100 XTS\u2069"],
])("English cash drop renders the variance and submit amount for %i XTS", (countedSar, summary, submit) => {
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

  expect(screen.getByLabelText<HTMLInputElement>("المعدود").value).toBe("٩٠");
  expect(screen.getByText("تم حفظ آخر تسليم نقدي")).toBeTruthy();
  expect(screen.getByText("\u2068٨٩ SAR\u2069 · يوجد فرق")).toBeTruthy();
  expect(screen.getByText("المتوقع \u2068٩٥ SAR\u2069، الفرق \u2068\u061c-٦\u2069")).toBeTruthy();
  // #2143: the decision id renders in its own monospace run, so match the line's full text.
  expect(screen.getByText((own, el) => own !== "" && el?.textContent === "تم حفظ القرار syntheti · الآن")).toBeTruthy();
  expect(screen.queryByText(/^(?:Expected |Counted|Last cash drop saved|Hand over)/)).toBeNull();
});

test("Arabic cash drop shows no variance and a disabled submit before counting", () => {
  renderCashDrop({ countedSar: null });

  expect(screen.getByText("المتوقع \u2068١٠٠ XTS\u2069")).toBeTruthy();
  expect(screen.queryByText(/^(?:ناقص|مطابق$)/)).toBeNull();
  const submit = screen.getByRole("button", { name: "تسليم النقد" });
  expect(submit.getAttribute("aria-disabled")).toBe("true");
});

// #1653: the saved time follows the display locale and the organization zone, never the phone.
test.each([
  ["en", "Asia/Riyadh", "12:15 AM"],
  ["en", null, "9:15 PM"],
  ["ar-SA", "Asia/Riyadh", "١٢:١٥ ص"],
  ["ar-AE", "Asia/Riyadh", "12:15 ص"],
])("the saved drop time in %s and zone %s is %s", (locale, timeZone, expected) => {
  renderCashDrop({
    locale, timeZone,
    lastDrop: { decisionLogId: "00000000-0000-4000-8000-000000000001", cashAmount: 90, currency: "XTS", supervisorName: "Synthetic", submittedAt: "2026-05-17T21:15:00.000Z" } as MobileV2CashDropScreenProps["lastDrop"],
  });
  expect(document.body.textContent?.replace(/[\u00a0\u202f]/g, " ")).toContain(expected);
});
