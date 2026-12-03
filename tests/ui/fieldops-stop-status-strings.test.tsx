// #1758: the FieldOps stop detail shows its chips, proof rows, action readback and
// app-bar text from the catalog, with numbers in the display locale's digits:
// Arabic-Indic for ar-SA, Latin for ar-AE and English. Expected digits are
// literals, never built with the product number helper (QA ruling on #1758).
import React from "react";
import { render, screen } from "@testing-library/react";
import { formatMobileV2StopHeader, MobileV2StopScreen } from "../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_PREVIEW_STOP } from "../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
    AccessibilityInfo: { ...web.AccessibilityInfo, announceForAccessibility: jest.fn() },
  };
}, { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const CASES = [
  {
    locale: "en-SA",
    otp: "OTP required",
    scan: "Scan all parcels",
    readback: "Action logged: synced - 2 updates",
    title: "Stop 3 of 12",
    eta: "arrives in 7m",
  },
  {
    locale: "ar-SA",
    otp: "رمز التحقق مطلوب",
    scan: "مسح جميع الطرود",
    readback: "تم تسجيل الإجراء: تمت المزامنة - ٢ تحديثات",
    title: "المحطة ٣ من ١٢",
    eta: "الوصول خلال ٧ د",
  },
  {
    locale: "ar-AE",
    otp: "رمز التحقق مطلوب",
    scan: "مسح جميع الطرود",
    readback: "تم تسجيل الإجراء: تمت المزامنة - 2 تحديثات",
    title: "المحطة 3 من 12",
    eta: "الوصول خلال 7 د",
  },
] as const;

describe.each(CASES)("FieldOps stop detail text in $locale (#1758)", ({ locale, otp, scan, readback, title, eta }) => {
  test("the OTP chip, the scan proof row and the action readback come from the catalog", () => {
    render(
      <MobileV2StopScreen
        theme={MOBILE_V2_THEMES.light}
        stop={MOBILE_V2_PREVIEW_STOP}
        locale={locale}
        intentReadback={{ status: "synced", eventType: null, eventCount: 2 }}
      />,
    );
    expect(screen.getByText(otp)).toBeTruthy();
    expect(screen.getByText(scan)).toBeTruthy();
    expect(screen.getByText(readback)).toBeTruthy();
  });

  test("the app-bar title and arrival use the locale's digits", () => {
    const header = formatMobileV2StopHeader({ seq: 3, window: "11:30", etaMinutes: 7 }, 12, locale);
    expect(header.title).toBe(title);
    expect(header.sub.split(" · ").at(-1)).toBe(eta);
  });
});
