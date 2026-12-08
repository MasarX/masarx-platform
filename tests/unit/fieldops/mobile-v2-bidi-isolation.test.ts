/** @jest-environment jsdom */
// #1225 (Refs #1171): one shared FSI (U+2068) / PDI (U+2069) helper wraps user
// and record values interpolated into FieldOps Arabic catalog messages so mixed-
// direction synthetic text, identifiers and numbers do not reorder surrounding
// Arabic words or punctuation.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  isolateFieldOpsValue,
} from "../../../apps/fieldops/src/i18n";
import { isolateFieldOpsValue as isolateFromOpsHelpers } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  formatMobileV2MapLocationIdentityLine,
  formatMobileV2SaveLocationToast,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import { MOBILE_V2_PREVIEW_ROUTE } from "../../../apps/fieldops/src/fixtures/mobile-v2-route-fixtures";
import { MOBILE_V2_PREVIEW_TRIPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-trips-fixtures";
import { MobileV2LoginScreen } from "../../../apps/fieldops/src/mobile-v2-login-screen";
import { MobileV2MapScreen, type MobileV2MapStop } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2RouteScreen } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { MobileV2DamageHoldSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-damage-hold";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { MobileV2TripNavScreen } from "../../../apps/fieldops/src/mobile-v2-trip-nav-screen";
import { MobileV2TripDetailScreen, MobileV2TripsScreen } from "../../../apps/fieldops/src/mobile-v2-trips-screen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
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
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [null, jest.fn()],
  }),
);

const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;

afterEach(cleanup);

describe("FieldOps shared FSI/PDI bidi isolation helper (#1225)", () => {
  test("exports one single shared isolateFieldOpsValue reference from i18n and ops helpers", () => {
    expect(isolateFieldOpsValue).toBe(isolateFromOpsHelpers);
  });

  test("wraps values with exact FSI/PDI boundaries, preserves empty strings, and is idempotent", () => {
    expect(isolateFieldOpsValue("")).toBe("");
    expect(isolateFieldOpsValue("", "ar-SA")).toBe("");
    expect(isolateFieldOpsValue("Test-42 (Area 1)")).toBe("\u2068Test-42 (Area 1)\u2069");
    expect(isolateFieldOpsValue("\u2068Test-42 (Area 1)\u2069")).toBe("\u2068Test-42 (Area 1)\u2069");
    expect(isolateFieldOpsValue("\u2068Test-42 (Area 1)\u2069", "ar-SA")).toBe("\u2068Test-42 (Area 1)\u2069");
    // Two sibling isolates are not already enclosed by one outer pair, so wrapping encloses both.
    expect(isolateFieldOpsValue("\u2068A\u2069 · \u2068B\u2069")).toBe("\u2068\u2068A\u2069 · \u2068B\u2069\u2069");
    // Locale gating isolates only Arabic locales when a locale is passed.
    expect(isolateFieldOpsValue("Test-42 (Area 1)", "ar")).toBe("\u2068Test-42 (Area 1)\u2069");
    expect(isolateFieldOpsValue("Test-42 (Area 1)", "ar-SA")).toBe("\u2068Test-42 (Area 1)\u2069");
    expect(isolateFieldOpsValue("Test-42 (Area 1)", "ar-AE")).toBe("\u2068Test-42 (Area 1)\u2069");
    expect(isolateFieldOpsValue("Test-42 (Area 1)", "en")).toBe("Test-42 (Area 1)");
    expect(isolateFieldOpsValue("Test-42 (Area 1)", "en-SA")).toBe("Test-42 (Area 1)");
  });

  test("formatFieldOpsTemplate performs single-pass isolated substitution without double-wrapping", () => {
    expect(
      formatFieldOpsTemplate("المحطة {seq}، {name}", { seq: "٣", name: "Test-42 $& {seq}" }, "ar-SA"),
    ).toBe("المحطة \u2068٣\u2069، \u2068Test-42 $& {seq}\u2069");
    expect(
      formatFieldOpsTemplate("المحطة {seq}، {name}", { seq: "\u2068٣\u2069", name: "\u2068Test-42\u2069" }, "ar-SA"),
    ).toBe("المحطة \u2068٣\u2069، \u2068Test-42\u2069");
    expect(
      formatFieldOpsTemplate("Stop {seq}, {name}", { seq: "3", name: "Test-42 (Area 1)" }, "en-SA"),
    ).toBe("Stop 3, Test-42 (Area 1)");
    expect(
      formatFieldOpsTemplate("Stop {seq}, {name}", { seq: "3", name: "Test-42 (Area 1)" }),
    ).toBe("Stop 3, Test-42 (Area 1)");
  });
});

describe("FieldOps save-location toast and Arabic catalog messages (#1225)", () => {
  test("isolates mixed-direction synthetic stop names and numbers in the Arabic save-location toast", () => {
    const stop = { seq: 12, customer: "Test-42 (Area 1)" };
    expect(formatMobileV2SaveLocationToast(stop, AR_STRINGS, "ar-SA")).toBe(
      "تم حفظ موقع المحطة \u2068١٢\u2069 · \u2068Test-42 (Area 1)\u2069",
    );
    expect(formatMobileV2SaveLocationToast(stop, AR_STRINGS, "ar-AE")).toBe(
      "تم حفظ موقع المحطة \u206812\u2069 · \u2068Test-42 (Area 1)\u2069",
    );
    expect(formatMobileV2SaveLocationToast(stop, EN_STRINGS, "en-SA")).toBe(
      "Location saved for Stop 12 · Test-42 (Area 1)",
    );
    // Already-isolated stop customer values never double-wrap.
    expect(
      formatMobileV2SaveLocationToast({ seq: 12, customer: "\u2068Test-42 (Area 1)\u2069" }, AR_STRINGS, "ar-SA"),
    ).toBe("تم حفظ موقع المحطة \u2068١٢\u2069 · \u2068Test-42 (Area 1)\u2069");

    const identity = formatMobileV2MapLocationIdentityLine(
      {
        status: "saved",
        pingId: "test-ping-1",
        capturedAt: "2026-05-27T18:00:00.000Z",
        latitude: 0,
        longitude: 0,
        accuracyM: 9,
        routeStopLabel: null,
        routeStop: stop,
        message: AR_STRINGS.routeMap.locationSaved,
      },
      12,
      AR_STRINGS,
      "ar-SA",
    );
    expect(identity).toBe("المحطة \u2068١٢\u2069 · \u2068Test-42 (Area 1)\u2069");
  });

  test("wraps user and record values with exact FSI/PDI boundaries in Arabic catalog template functions", () => {
    expect(AR_STRINGS.wallet.recorded("TEST-FIN-09")).toBe(
      "سُجّل طلب للمراجعة المالية: \u2068TEST-FIN-09\u2069",
    );
    expect(AR_STRINGS.wallet.balance("SAR", "1,250.50")).toBe(
      "الرصيد: \u20681,250.50 SAR\u2069",
    );
    expect(AR_STRINGS.returnActions.scan("TEST-BC-99/A", "TEST-SHP-44")).toBe(
      "المسح: \u2068TEST-BC-99/A\u2069 (\u2068TEST-SHP-44\u2069)",
    );
    expect(AR_STRINGS.returnActions.serverState("TEST-SHP-44", "reinduct", "TEST-REV-7")).toBe(
      "حالة الخادم: الشحنة \u2068TEST-SHP-44\u2069؛ الإجراء التالي \u2068reinduct\u2069؛ مهمة المراجعة \u2068TEST-REV-7\u2069.",
    );
    expect(AR_STRINGS.actionFeedback.queueReference("TEST-Q-01")).toBe(
      "مرجع الطابور: \u2068TEST-Q-01\u2069",
    );
    expect(
      AR_STRINGS.actionFeedback.incidentDetails("TEST-TASK-1", "open", "TEST-EVT-2", 3, "TEST-STOP-4", "active"),
    ).toBe(
      "مهمة المراجعة \u2068TEST-TASK-1\u2069 (\u2068open\u2069) · الحدث \u2068TEST-EVT-2\u2069 · الأدلة \u20683\u2069 · توقف المسار \u2068TEST-STOP-4\u2069 · حالة المهمة الأصلية \u2068active\u2069",
    );
    expect(AR_STRINGS.route.closeoutRoute("TEST-RT-88")).toBe(
      "المسار: \u2068TEST-RT-88\u2069",
    );
    expect(AR_STRINGS.scan.selectReturn("TEST-BC-99/A", "TEST-Q-88")).toBe(
      "اختيار المرتجع \u2068TEST-BC-99/A\u2069، قائمة الانتظار \u2068TEST-Q-88\u2069",
    );
    expect(AR_STRINGS.scan.acceptedReturn("TEST-BC-99/A")).toBe(
      "مسح المرتجع المقبول: \u2068TEST-BC-99/A\u2069",
    );
    expect(AR_STRINGS.detail.reference("TEST-REF-09")).toBe(
      "المرجع: \u2068TEST-REF-09\u2069",
    );
    expect(AR_STRINGS.detail.recipient("Test-42 (Area 1)")).toBe(
      "المستلم: \u2068Test-42 (Area 1)\u2069",
    );

    // Idempotent when callers pass an already-isolated token.
    expect(AR_STRINGS.wallet.recorded("\u2068TEST-FIN-09\u2069")).toBe(
      "سُجّل طلب للمراجعة المالية: \u2068TEST-FIN-09\u2069",
    );
    expect(AR_STRINGS.detail.recipient("\u2068Test-42 (Area 1)\u2069")).toBe(
      "المستلم: \u2068Test-42 (Area 1)\u2069",
    );
    // English catalog stays plain without FSI/PDI characters.
    expect(EN_STRINGS.wallet.recorded("TEST-FIN-09")).toBe(
      "Request recorded for finance review: TEST-FIN-09",
    );
    expect(EN_STRINGS.detail.recipient("Test-42 (Area 1)")).toBe(
      "Recipient: Test-42 (Area 1)",
    );
  });
});

describe("FieldOps screens isolate mixed-direction values in Arabic (#1225)", () => {
  test("MobileV2MapScreen isolates customer names and stop numbers in Arabic action labels", () => {
    const active: MobileV2MapStop = {
      id: "stop:test-1",
      seq: 7,
      customer: "Test-42 (Area 1)",
      address: "Test Street 12",
      sla: "10:30",
      etaMin: 5,
      distanceKm: 1.5,
      cod: 0,
    };
    render(
      React.createElement(MobileV2MapScreen, {
        theme,
        locale: "ar-SA",
        routeId: "TEST-ROUTE",
        pendingCount: 1,
        distanceLeftKm: 1.5,
        alerts: [],
        upcoming: [active],
        active,
        followEnabled: false,
        trafficEnabled: false,
      }),
    );
    expect(screen.getByRole("button", { name: "اتصال بـ \u2068Test-42 (Area 1)\u2069" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "إشعار \u2068Test-42 (Area 1)\u2069" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "المحطة \u2068٧\u2069، \u2068Test-42 (Area 1)\u2069" })).toBeTruthy();
  });

  test("MobileV2TripsScreen, MobileV2TripDetailScreen and MobileV2TripNavScreen isolate trip IDs, destinations, distance and arrival time in Arabic", () => {
    const trip = {
      ...MOBILE_V2_PREVIEW_TRIPS[0]!,
      id: "TEST-TRIP-1",
      stage: "in-transit" as const,
      dest: { ...MOBILE_V2_PREVIEW_TRIPS[0]!.dest, name: "Test Point-09" },
    };
    render(
      React.createElement(MobileV2TripsScreen, {
        theme,
        locale: "ar-SA",
        trips: [trip],
        tab: "all",
        onTabChange: noop,
        onOpenTrip: noop,
      }),
    );
    expect(screen.getByRole("button", { name: "فتح الرحلة \u2068TEST-TRIP-1\u2069" })).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2TripDetailScreen, {
        theme,
        locale: "ar-SA",
        trip,
      }),
    );
    expect(screen.getByText("الملاحة المباشرة · \u2068Test Point-09\u2069")).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2TripNavScreen, {
        theme,
        locale: "ar-SA",
        trip: {
          id: "TEST-TRIP-1",
          vehicle: "TEST-V1",
          destName: "Test Point-09",
          etaMin: 45,
          distanceKm: 12,
          plannedArrive: "11:15",
          nextInstructionPrimary: "انعطف يميناً",
          nextInstructionSecondary: "بعد ٢٠٠ م",
        },
      }),
    );
    expect(
      screen.getByText(AR_STRINGS.tripNav.mapTitle.replace("{destination}", "\u2068Test Point-09\u2069")),
    ).toBeTruthy();
    expect(
      screen.getByText(AR_STRINGS.tripNav.etaTitle.replace("{destination}", "\u2068Test Point-09\u2069")),
    ).toBeTruthy();
    expect(
      screen.getByText(
        AR_STRINGS.tripNav.distanceArrive
          .replace("{distance}", "\u2068١٢\u2069")
          .replace("{time}", "\u206811:15\u2069"),
      ),
    ).toBeTruthy();
  });

  test("MobileV2RouteScreen, MobileV2MoreScreen and MobileV2LoginScreen isolate stop labels, outbox counts and masked phone in Arabic", () => {
    render(
      React.createElement(MobileV2RouteScreen, {
        theme,
        locale: "ar-SA",
        activeView: MOBILE_V2_PREVIEW_ROUTE.activeView,
        views: MOBILE_V2_PREVIEW_ROUTE.views,
        rows: [{ ...MOBILE_V2_PREVIEW_ROUTE.rows[0]!, seq: 4, customer: "Test-42 (Area 1)" }],
        totalStops: 1,
        searchValue: "",
        density: "comfy",
        sortLabel: AR_STRINGS.taskViews.routeSortSequence,
        groupLabel: AR_STRINGS.taskViews.groupNone,
        filterCount: 0,
        dirty: false,
        onSearchChange: noop,
        onOpenFilters: noop,
        onOpenGroup: noop,
        onOpenSort: noop,
        onToggleDensity: noop,
        onSaveView: noop,
        onOpenScan: noop,
        onSelectStop: noop,
        onClearFilters: noop,
      }),
    );
    expect(screen.getByRole("button", { name: "المحطة \u2068٤\u2069، \u2068Test-42 (Area 1)\u2069" })).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2MoreScreen, {
        theme,
        locale: "ar-SA",
        timeZone: null,
        activeThemeKey: "light",
        availableThemeKeys: ["light"],
        onSelectTheme: noop,
        activeRole: "سائق",
        availableRoles: ["سائق"],
        onSelectRole: noop,
        capabilities: [],
        online: false,
        outbox: [
          { id: "item-1", label: "مهمة ١", status: "queued", ageMin: 1 },
          { id: "item-2", label: "مهمة ٢", status: "queued", ageMin: 2 },
          { id: "item-3", label: "مهمة ٣", status: "failed", ageMin: 3 },
        ],
        userName: "سائق تجريبي",
        userBadge: "TEST-01",
      }),
    );
    expect(screen.getByText("صندوق الصادر · \u2068٢\u2069 في الانتظار · \u2068١\u2069 فشل")).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2LoginScreen, {
        theme,
        locale: "ar-SA",
        brandGlyph: "م",
        step: "otp",
        employeeId: "TEST-DRV-01",
        otp: "",
        otpMaskedPhone: "•••• 0000",
        versionLabel: "1",
        onEmployeeIdChange: noop,
        onOtpChange: noop,
        onSubmit: noop,
        onGoToSignup: noop,
      }),
    );
    expect(
      screen.getByText("أدخل الرمز المكوّن من 6 أرقام الذي أرسلناه إلى \u2068•••• 0000\u2069."),
    ).toBeTruthy();
  });

  test("MobileV2PodScreen and MobileV2DamageHoldSheet isolate parcel codes, recipient names and hold IDs in Arabic", () => {
    render(
      React.createElement(MobileV2PodScreen, {
        theme,
        locale: "ar-SA",
        policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["scan"] },
        contextKey: "stop-test-1",
        customerName: "Test-42 (Area 1)",
        scanExpectedParcels: [{ id: "parcel-1", code: "TEST-PCL-908/B" }],
        initialArtifacts: [],
        handoverModes: [],
        onRetryHandoverModes: noop,
        failSheetOpen: false,
        onCloseFailSheet: noop,
        onExit: noop,
        onCommit: noop,
        onSubmitFail: noop,
      }),
    );
    expect(screen.getByText("الخطوة \u2068١\u2069 من \u2068١\u2069 · \u2068Test-42 (Area 1)\u2069")).toBeTruthy();
    expect(screen.getByRole("button", { name: "الطرد \u2068١\u2069 \u2068TEST-PCL-908/B\u2069" })).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2PodScreen, {
        theme,
        locale: "ar-SA",
        policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["sig"] },
        contextKey: "stop-test-2",
        customerName: "Test-42 (Area 1)",
        initialArtifacts: [],
        handoverModes: [],
        onRetryHandoverModes: noop,
        failSheetOpen: false,
        onCloseFailSheet: noop,
        onExit: noop,
        onCommit: noop,
        onSubmitFail: noop,
      }),
    );
    expect(screen.getByText("المستلم: \u2068Test-42 (Area 1)\u2069")).toBeTruthy();
    cleanup();

    render(
      React.createElement(MobileV2DamageHoldSheet, {
        theme,
        locale: "ar-SA",
        visible: true,
        onClose: noop,
        parcelId: "TEST-PCL-908/B",
        severities: [{ id: "crushed", label: "Crushed", color: "danger" }],
        selectedSeverityId: "crushed",
        note: "",
        photoCaptured: false,
        onSelectSeverity: noop,
        onNoteChange: noop,
        onTogglePhoto: noop,
        onConfirm: noop,
        latestDamageHold: {
          holdId: "HOLD0001-0001",
          decisionLogId: "DECN0002-0002",
          parcelId: "TEST-PCL-908/B",
          severityId: "crushed",
          note: null,
          photoPath: null,
          state: "open",
          submittedAt: null,
        },
      }),
    );
    expect(screen.getByText("الطرد \u2068TEST-PCL-908/B\u2069 · عزل + موافقة المشرف")).toBeTruthy();
    expect(screen.getByText("الحجز \u2068HOLD0001\u2069 - القرار \u2068DECN0002\u2069 - \u2068الآن\u2069")).toBeTruthy();
  });
});
