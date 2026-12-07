// #1758: the FieldOps stop detail shows its chips, proof rows, action readback and
// app-bar text from the catalog, with numbers in the display locale's digits:
// Arabic-Indic for ar-SA, Latin for ar-AE and English. Expected digits are
// literals, never built with the product number helper (QA ruling on #1758).
import React from "react";
import { render, screen } from "@testing-library/react";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import {
  buildMobileV2StopLocationReadback,
  formatMobileV2MapLocationCoordinateLine,
  formatMobileV2MapLocationIdentityLine,
  formatMobileV2MapStopCoordinateLine,
  formatMobileV2SaveLocationToast,
} from "../../apps/fieldops/src/mobile-v2-route-map-location";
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
    codHazard: "Collect 320 SAR",
    codProof: "Collect COD 320 SAR",
    otp: "OTP required",
    scan: "Scan all parcels",
    readback: "Action logged: synced - 2 updates",
    unknownReadback: "Action logged: needs review - 2 updates",
    title: "Stop 3 of 12",
    sub: "SLA 11:30 · arrives in 7m",
    subNow: "SLA 11:30 · arriving now",
  },
  {
    locale: "ar-SA",
    codHazard: "تحصيل ٣٢٠ SAR",
    codProof: "تحصيل الدفع عند الاستلام ٣٢٠ SAR",
    otp: "رمز التحقق مطلوب",
    scan: "مسح جميع الطرود",
    readback: "تم تسجيل الإجراء: تمت المزامنة - ٢ تحديثات",
    unknownReadback: "تم تسجيل الإجراء: يحتاج إلى مراجعة - ٢ تحديثات",
    title: "المحطة ٣ من ١٢",
    sub: "اتفاقية الخدمة 11:30 · الوصول خلال ٧ د",
    subNow: "اتفاقية الخدمة 11:30 · الوصول الآن",
  },
  {
    locale: "ar-AE",
    codHazard: "تحصيل 320 SAR",
    codProof: "تحصيل الدفع عند الاستلام 320 SAR",
    otp: "رمز التحقق مطلوب",
    scan: "مسح جميع الطرود",
    readback: "تم تسجيل الإجراء: تمت المزامنة - 2 تحديثات",
    unknownReadback: "تم تسجيل الإجراء: يحتاج إلى مراجعة - 2 تحديثات",
    title: "المحطة 3 من 12",
    sub: "اتفاقية الخدمة 11:30 · الوصول خلال 7 د",
    subNow: "اتفاقية الخدمة 11:30 · الوصول الآن",
  },
] as const;

describe.each(CASES)(
  "FieldOps stop detail text in $locale (#1758)",
  ({ locale, codHazard, codProof, otp, scan, readback, unknownReadback, title, sub, subNow }) => {
    test("the COD and OTP chips, the scan and COD proof rows and the action readback come from the catalog", () => {
      render(
        <MobileV2StopScreen
          theme={MOBILE_V2_THEMES.light}
          stop={MOBILE_V2_PREVIEW_STOP}
          locale={locale}
          intentReadback={{ status: "synced", eventType: null, eventCount: 2 }}
        />,
      );
      expect(screen.getByText(codHazard)).toBeTruthy();
      expect(screen.getByText(codProof)).toBeTruthy();
      expect(screen.getByText(otp)).toBeTruthy();
      expect(screen.getByText(scan)).toBeTruthy();
      expect(screen.getByText(readback)).toBeTruthy();
    });

    test("unknown or prototype hazard labels and unknown action statuses fall back safely", () => {
      render(
        <MobileV2StopScreen
          theme={MOBILE_V2_THEMES.light}
          stop={{
            ...MOBILE_V2_PREVIEW_STOP,
            hazards: [
              { label: "toString", tone: "info" },
              { label: "Custom hazard", tone: "warning" },
            ],
          }}
          locale={locale}
          intentReadback={{ status: "constructor", eventType: null, eventCount: 2 }}
        />,
      );
      expect(screen.getByText("toString")).toBeTruthy();
      expect(screen.getByText("Custom hazard")).toBeTruthy();
      expect(screen.getByText(unknownReadback)).toBeTruthy();
      expect(screen.queryByText(/constructor/)).toBeNull();
    });

    test("the app-bar title and full subtitle cover en-route and arriving-now states", () => {
      const enRoute = formatMobileV2StopHeader({ seq: 3, window: "11:30", etaMinutes: 7 }, 12, locale);
      expect(enRoute.title).toBe(title);
      expect(enRoute.sub).toBe(sub);

      const arriving = formatMobileV2StopHeader({ seq: 3, window: "11:30", etaMinutes: 0 }, 12, locale);
      expect(arriving.title).toBe(title);
      expect(arriving.sub).toBe(subNow);
    });
  },
);

const LOCATION_CASES = [
  {
    locale: "en",
    strings: EN_STRINGS,
    toast: "Location saved for Stop 3 · Test Customer",
    identity: "Stop 3 · Test Customer",
    fallbackIdentity: "Stop 4",
    stopCoords: "24.71355, 46.67530 - +/-9 m",
    locationCoords: "24.71355, 46.67530 - 12m",
  },
  {
    locale: "ar",
    strings: AR_STRINGS,
    toast: "تم حفظ موقع المحطة ٣ · Test Customer",
    identity: "المحطة ٣ · Test Customer",
    fallbackIdentity: "المحطة ٤",
    stopCoords: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ±٩ م",
    locationCoords: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٢ م",
  },
  {
    locale: "ar-AE",
    strings: AR_STRINGS,
    toast: "تم حفظ موقع المحطة 3 · Test Customer",
    identity: "المحطة 3 · Test Customer",
    fallbackIdentity: "المحطة 4",
    stopCoords: "24.71355, 46.67530 - ±9 م",
    locationCoords: "24.71355, 46.67530 - 12 م",
  },
  {
    locale: "ar-SA",
    strings: AR_STRINGS,
    toast: "تم حفظ موقع المحطة ٣ · Test Customer",
    identity: "المحطة ٣ · Test Customer",
    fallbackIdentity: "المحطة ٤",
    stopCoords: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ±٩ م",
    locationCoords: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٢ م",
  },
] as const;

describe.each(LOCATION_CASES)(
  "FieldOps route map location labels, coordinates and accuracy in $locale (#1758)",
  ({ locale, strings, toast, identity, fallbackIdentity, stopCoords, locationCoords }) => {
    const mapStop = {
      id: "stop:3",
      seq: 3,
      customer: "Test Customer",
      address: "Test Street",
      sla: "11:30",
      etaMin: 7,
      distanceKm: 2,
      cod: 0,
      latitude: 24.71355,
      longitude: 46.6753,
      accuracyM: 9,
    };
    const savedLocation = {
      status: "saved" as const,
      pingId: "ping-1",
      capturedAt: "2026-05-27T18:00:00.000Z",
      latitude: 24.71355,
      longitude: 46.6753,
      accuracyM: 12,
      routeStopLabel: null,
      routeStop: { seq: 3, customer: "Test Customer" },
      message: strings.routeMap.locationSaved,
    };

    test("the saved-stop toast and identity line follow the display locale", () => {
      expect(formatMobileV2SaveLocationToast({ seq: 3, customer: "Test Customer" }, strings, locale)).toBe(toast);
      expect(formatMobileV2MapLocationIdentityLine(savedLocation, 4, strings, locale)).toBe(identity);
      expect(formatMobileV2MapLocationIdentityLine({ ...savedLocation, routeStop: null }, 4, strings, locale)).toBe(fallbackIdentity);
    });

    test("the coordinate and accuracy lines follow the display locale", () => {
      expect(formatMobileV2MapStopCoordinateLine(mapStop, strings, locale)).toBe(stopCoords);
      expect(buildMobileV2StopLocationReadback(mapStop, strings, locale)?.coordinateLine).toBe(stopCoords);
      expect(formatMobileV2MapLocationCoordinateLine(savedLocation, strings, locale)).toBe(locationCoords);
    });
  },
);
