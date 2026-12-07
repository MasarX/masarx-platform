// #1758: route-map-location saved-stop label, stop coordinates, and saved-ping
// coordinates follow the display catalog and display-locale numeral policy
// across en, ar, ar-AE, and ar-SA. Expected outputs are explicit literals,
// never computed via the product number formatter (QA ruling #1758).
import { AR_STRINGS, EN_STRINGS, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import type {
  MobileV2MapLocationReadback,
  MobileV2MapStop,
} from "../../../apps/fieldops/src/mobile-v2-map-screen";
import {
  buildMobileV2StopLocationReadback,
  formatMobileV2MapLocationCoordinateLine,
  formatMobileV2MapLocationIdentityLine,
  formatMobileV2MapStopCoordinateLine,
  formatMobileV2SavedStopLabel,
  formatMobileV2SaveLocationToast,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";

interface RouteMapLocaleCase {
  readonly locale: "en" | "ar" | "ar-AE" | "ar-SA";
  readonly strings: FieldOpsStrings;
  readonly savedStopLabel: string;
  readonly toast: string;
  readonly fallbackIdentity: string;
  readonly stopCoordsWithAccuracy: string;
  readonly stopCoordsWithoutAccuracy: string;
  readonly locationCoordsWithAccuracy: string;
  readonly locationCoordsRoundedAccuracy: string;
  readonly locationCoordsWithoutAccuracy: string;
  readonly locationCoordsMissingLat: string;
  readonly expectArabicIndicDigits: boolean;
}

const CASES: ReadonlyArray<RouteMapLocaleCase> = [
  {
    locale: "en",
    strings: EN_STRINGS,
    savedStopLabel: "Stop 3 · Test Customer",
    toast: "Location saved for Stop 3 · Test Customer",
    fallbackIdentity: "Stop 4",
    stopCoordsWithAccuracy: "24.71355, 46.67530 - +/-9 m",
    stopCoordsWithoutAccuracy: "24.71355, 46.67530",
    locationCoordsWithAccuracy: "24.71355, 46.67530 - 12m",
    locationCoordsRoundedAccuracy: "24.71355, 46.67530 - 13m",
    locationCoordsWithoutAccuracy: "24.71355, 46.67530",
    locationCoordsMissingLat: "?, 46.67530",
    expectArabicIndicDigits: false,
  },
  {
    locale: "ar",
    strings: AR_STRINGS,
    savedStopLabel: "المحطة \u2068٣\u2069 · \u2068Test Customer\u2069",
    toast: "تم حفظ موقع المحطة \u2068٣\u2069 · \u2068Test Customer\u2069",
    fallbackIdentity: "المحطة \u2068٤\u2069",
    stopCoordsWithAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ±٩ م",
    stopCoordsWithoutAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠",
    locationCoordsWithAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٢ م",
    locationCoordsRoundedAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٣ م",
    locationCoordsWithoutAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠",
    locationCoordsMissingLat: "?, ٤٦٫٦٧٥٣٠",
    expectArabicIndicDigits: true,
  },
  {
    locale: "ar-AE",
    strings: AR_STRINGS,
    savedStopLabel: "المحطة \u20683\u2069 · \u2068Test Customer\u2069",
    toast: "تم حفظ موقع المحطة \u20683\u2069 · \u2068Test Customer\u2069",
    fallbackIdentity: "المحطة \u20684\u2069",
    stopCoordsWithAccuracy: "24.71355, 46.67530 - ±9 م",
    stopCoordsWithoutAccuracy: "24.71355, 46.67530",
    locationCoordsWithAccuracy: "24.71355, 46.67530 - 12 م",
    locationCoordsRoundedAccuracy: "24.71355, 46.67530 - 13 م",
    locationCoordsWithoutAccuracy: "24.71355, 46.67530",
    locationCoordsMissingLat: "?, 46.67530",
    expectArabicIndicDigits: false,
  },
  {
    locale: "ar-SA",
    strings: AR_STRINGS,
    savedStopLabel: "المحطة \u2068٣\u2069 · \u2068Test Customer\u2069",
    toast: "تم حفظ موقع المحطة \u2068٣\u2069 · \u2068Test Customer\u2069",
    fallbackIdentity: "المحطة \u2068٤\u2069",
    stopCoordsWithAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ±٩ م",
    stopCoordsWithoutAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠",
    locationCoordsWithAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٢ م",
    locationCoordsRoundedAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠ - ١٣ م",
    locationCoordsWithoutAccuracy: "٢٤٫٧١٣٥٥, ٤٦٫٦٧٥٣٠",
    locationCoordsMissingLat: "?, ٤٦٫٦٧٥٣٠",
    expectArabicIndicDigits: true,
  },
];

const STOP_BASE: MobileV2MapStop = {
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

function savedLocation(
  strings: FieldOpsStrings,
  overrides?: Partial<MobileV2MapLocationReadback>,
): MobileV2MapLocationReadback {
  return {
    status: "saved",
    pingId: "ping-1",
    capturedAt: "2026-05-27T18:00:00.000Z",
    latitude: 24.71355,
    longitude: 46.6753,
    accuracyM: 12,
    routeStopLabel: null,
    routeStop: { seq: 3, customer: "Test Customer" },
    message: strings.routeMap.locationSaved,
    ...overrides,
  };
}

describe.each(CASES)(
  "route-map-location formatters in $locale (#1758)",
  ({
    locale,
    strings,
    savedStopLabel,
    toast,
    fallbackIdentity,
    stopCoordsWithAccuracy,
    stopCoordsWithoutAccuracy,
    locationCoordsWithAccuracy,
    locationCoordsRoundedAccuracy,
    locationCoordsWithoutAccuracy,
    locationCoordsMissingLat,
    expectArabicIndicDigits,
  }) => {
    test("formatMobileV2SavedStopLabel, toast, and identity line match locale text and digits", () => {
      const label = formatMobileV2SavedStopLabel({ seq: 3, customer: "Test Customer" }, strings, locale);
      const fallback = formatMobileV2MapLocationIdentityLine(
        savedLocation(strings, { routeStop: null }),
        4,
        strings,
        locale,
      );
      expect(label).toBe(savedStopLabel);
      expect(formatMobileV2SaveLocationToast({ seq: 3, customer: "Test Customer" }, strings, locale)).toBe(toast);
      expect(formatMobileV2MapLocationIdentityLine(savedLocation(strings), 4, strings, locale)).toBe(savedStopLabel);
      expect(fallback).toBe(fallbackIdentity);

      if (expectArabicIndicDigits) {
        expect(label).not.toMatch(/[0-9]/);
        expect(fallback).not.toMatch(/[0-9]/);
      } else {
        expect(label).not.toMatch(/[٠-٩]/);
        expect(fallback).not.toMatch(/[٠-٩]/);
      }
    });

    test("formatMobileV2MapStopCoordinateLine formats 5-decimal coords and accuracy per locale", () => {
      const withAccuracy = formatMobileV2MapStopCoordinateLine(STOP_BASE, strings, locale);
      const withoutAccuracy = formatMobileV2MapStopCoordinateLine(
        { ...STOP_BASE, accuracyM: undefined },
        strings,
        locale,
      );

      expect(withAccuracy).toBe(stopCoordsWithAccuracy);
      expect(buildMobileV2StopLocationReadback(STOP_BASE, strings, locale)?.coordinateLine).toBe(
        stopCoordsWithAccuracy,
      );
      expect(withoutAccuracy).toBe(stopCoordsWithoutAccuracy);

      for (const line of [withAccuracy ?? "", withoutAccuracy ?? ""]) {
        if (expectArabicIndicDigits) {
          expect(line).not.toMatch(/[0-9]/);
        } else {
          expect(line).not.toMatch(/[٠-٩]/);
        }
      }
    });

    test("formatMobileV2MapLocationCoordinateLine formats 5-decimal coords and accuracy per locale", () => {
      const withAccuracy = formatMobileV2MapLocationCoordinateLine(savedLocation(strings), strings, locale);
      const rounded = formatMobileV2MapLocationCoordinateLine(
        savedLocation(strings, { accuracyM: 12.6 }),
        strings,
        locale,
      );
      const withoutAccuracy = formatMobileV2MapLocationCoordinateLine(
        savedLocation(strings, { accuracyM: null }),
        strings,
        locale,
      );
      const missingLat = formatMobileV2MapLocationCoordinateLine(
        savedLocation(strings, { latitude: null, accuracyM: null }),
        strings,
        locale,
      );

      expect(withAccuracy).toBe(locationCoordsWithAccuracy);
      expect(rounded).toBe(locationCoordsRoundedAccuracy);
      expect(withoutAccuracy).toBe(locationCoordsWithoutAccuracy);
      expect(missingLat).toBe(locationCoordsMissingLat);

      for (const line of [withAccuracy, rounded, withoutAccuracy, missingLat]) {
        if (expectArabicIndicDigits) {
          expect(line).not.toMatch(/[0-9]/);
        } else {
          expect(line).not.toMatch(/[٠-٩]/);
        }
      }
    });
  },
);
