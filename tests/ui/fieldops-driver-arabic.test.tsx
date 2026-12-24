import React from "react";
import { render, screen } from "@testing-library/react";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2StopScreen } from "../../apps/fieldops/src/mobile-v2-stop-screen";
import { MobileV2ThemeProvider } from "../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TripDetailScreen, MobileV2TripsScreen, type MobileV2Trip } from "../../apps/fieldops/src/mobile-v2-trips-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [null, jest.fn()] }), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const locale = "ar-SA";
const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;
const storage = { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined };

function expectArabicScreen(child: React.ReactElement, expectedText: string) {
  const { container } = render(
    <MobileV2ThemeProvider
      storage={storage}
      initialPrefs={{ ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) }}
    >
      {child}
    </MobileV2ThemeProvider>,
  );
  expect(document.documentElement).toHaveAttribute("dir", "rtl");
  expect(container.querySelector("[lang]")).toHaveAttribute("dir", "rtl");
  expect(container).toHaveTextContent(expectedText);
  // All displayed fixture values are Arabic or numeric, including the parcel and trip identifiers.
  expect(container.textContent).not.toMatch(/\p{Script=Latin}/u);
  for (const el of Array.from(container.querySelectorAll("[aria-label], [placeholder], [title]"))) {
    for (const attribute of ["aria-label", "placeholder", "title"]) {
      expect(el.getAttribute(attribute) ?? "").not.toMatch(/\p{Script=Latin}/u);
    }
  }
}

const trip: MobileV2Trip = {
  id: "101",
  leg: "من المركز إلى الفرع",
  driver: "سائق تجريبي",
  vehicle: "123",
  stage: "loading",
  origin: { id: "1", name: "المركز" },
  dest: { id: "2", name: "الفرع" },
  plannedDepart: "09:00",
  plannedArrive: "10:00",
  etaMin: 60,
  distance: 40,
  totalParcels: 2,
  scanned: 1,
  sealNo: null,
  manifest: [{ wb: "1234", count: 2 }],
};

test("the Arabic trips list renders the trip card and search controls in RTL", () => {
  expectArabicScreen(
    <MobileV2TripsScreen theme={theme} locale={locale} trips={[trip]} tab="all" onTabChange={noop} onOpenTrip={noop} />,
    "قيد التحميل",
  );
  expect(screen.getByLabelText("البحث في الرحلات")).toHaveAttribute("placeholder", expect.stringContaining("رقم الرحلة"));
});

test("Arabic trip detail renders the timeline and manifest in RTL", () => {
  expectArabicScreen(<MobileV2TripDetailScreen theme={theme} locale={locale} trip={trip} />, "تقدم الرحلة");
  expect(screen.getByText("مطابقة البيان")).toBeInTheDocument();
});

test("the Arabic stop renders parcel and proof labels in RTL even with an English resolver label", () => {
  expectArabicScreen(
    <MobileV2StopScreen
      theme={theme}
      locale={locale}
      stop={{
        id: "12", seq: 1, customerInitials: "م", customerName: "مستلم تجريبي", trackingCode: "1234",
        stopType: "delivery", hazards: [{ label: "OTP required", tone: "info" }],
        etaMinutes: 5, distanceKm: 2, window: "10:00", addressLines: ["شارع تجريبي"],
        parcels: [{ id: "1", code: "1234", status: "pending" }],
        proofChecklist: [{ key: "scan", label: "Scan all parcels", status: "pending" }],
        timeline: [],
      }}
    />,
    "مسح جميع الطرود",
  );
  expect(screen.getByText("رمز التحقق مطلوب")).toBeInTheDocument();
});

test("Arabic proof of delivery renders the scan and handover controls in RTL", () => {
  expectArabicScreen(
    <MobileV2PodScreen
      theme={theme}
      locale={locale}
      policy={MOBILE_V2_POD_DEFAULT_POLICY}
      scanExpectedCodes={["1234"]}
      handoverModes={[{ value: "named_recipient", label: "المستلم", isDefault: true }]}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={noop}
      onSubmitFail={noop}
    />,
    "مسح الرمز الشريطي للطرد",
  );
  expect(screen.getByRole("radiogroup", { name: "طريقة التسليم" })).toBeInTheDocument();
});
