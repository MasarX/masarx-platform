/** @jest-environment jsdom */
// #302: the FieldOps V2 driver screens (login, today, rider today, more, the
// shell and the shared number pad and photo tile) show no English in Arabic.
// Each group renders in the Arabic display locale on the DOM that
// react-native-web produces. The check reads every text node, accessible name
// and placeholder, and the provider root must carry dir="rtl". The synthetic
// data is Arabic or digits, so any Latin word left is untranslated UI text.
import * as React from "react";
import { render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MobileV2LoginScreen } from "../../../apps/fieldops/src/mobile-v2-login-screen";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import type { MobileV2NavigationSection } from "../../../apps/fieldops/src/mobile-v2-navigation";
import { FxNumberPad, FxPhotoCapture } from "../../../apps/fieldops/src/mobile-v2-primitives";
import { MobileV2RiderTodayScreen } from "../../../apps/fieldops/src/mobile-v2-rider-today-screen";
import { AppDrawer, ScreenShell } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2TodayScreen } from "../../../apps/fieldops/src/mobile-v2-today-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const LOCALE = "ar-SA";
const theme = MOBILE_V2_THEMES.hivis;
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
// Brand, the bilingual language chip and the employee ID format stay Latin by design.
const ALLOWED_LATIN = /MasarX|\bEN\b|\bDRV\b/g;

function renderArabic(child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale: LOCALE, direction: localeDirectionDefault(LOCALE) },
      children: child,
    }),
  );
}

function untranslated(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) values.push(node.textContent ?? "");
  for (const el of Array.from(document.body.querySelectorAll("[aria-label],[placeholder]"))) {
    values.push(el.getAttribute("aria-label") ?? "", el.getAttribute("placeholder") ?? "");
  }
  return values.filter((value) => /[A-Za-z]{2,}/.test(value.replace(ALLOWED_LATIN, "")));
}

// expectedEnglish lists the exact English values still pinned, so a stale exception fails too.
function expectArabicRtl(view: ReturnType<typeof render>, expectedEnglish: readonly string[] = []): void {
  expect(untranslated()).toEqual(expectedEnglish);
  expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe("rtl");
  expect(document.documentElement.dir).toBe("rtl");
}

const sections: ReadonlyArray<MobileV2NavigationSection> = [
  {
    id: "home",
    label: "الرئيسية",
    items: [
      { id: "mobile-tasks", label: "المهام", href: "/mobile/tasks", capability: "tasks.read", icon: null, defaultHome: true, roles: null, disabledReason: null },
      { id: "mobile-more", label: "المزيد", href: "/mobile/more", capability: "tasks.read", icon: null, defaultHome: false, roles: null, disabledReason: null },
    ],
  },
];

describe("FieldOps V2 driver screens in Arabic (#302)", () => {
  test.each(["emp", "otp"] as const)("login (%s step) shows no English and lays out RTL", (step) => {
    const view = renderArabic(React.createElement(MobileV2LoginScreen, {
      theme,
      locale: LOCALE,
      brandGlyph: "م",
      step,
      employeeId: "",
      otp: "",
      otpMaskedPhone: "•••• 0000",
      autoFillHint: "تعبئة تلقائية",
      versionLabel: "الإصدار 1",
      onEmployeeIdChange: noop,
      onOtpChange: noop,
      onSubmit: noop,
      onResend: noop,
      onGoToSignup: noop,
    }));
    expectArabicRtl(view);
  });

  test("today shows no English and lays out RTL", () => {
    const view = renderArabic(React.createElement(MobileV2TodayScreen, {
      theme,
      locale: LOCALE,
      done: 3,
      total: 10,
      pending: 6,
      failed: 1,
      slaRisk: 2,
      etaFinish: "17:40",
      distanceKm: 12,
      codExpected: 150,
      codCurrency: "SAR",
      blockers: [{ key: "vehicle", title: "فحص المركبة" }],
      activeStop: { id: "stop-1", seq: 4, customer: "مستلم تجريبي", address: "عنوان تجريبي", sla: "10:30", cod: 50, fragile: true, parcels: 2 },
      onOpenPreShift: noop,
      onOptimizeRoute: noop,
      onContinueStop: noop,
    }));
    expectArabicRtl(view);
  });

  test("rider today shows no English and lays out RTL", () => {
    const ticket = { vendor: "مطعم تجريبي", pickup: "نقطة أ", drop: "نقطة ب", payout: 18, etaMin: 22, cod: 30 };
    const view = renderArabic(React.createElement(MobileV2RiderTodayScreen, {
      theme,
      locale: LOCALE,
      greetingName: "سائق تجريبي",
      employeeId: "0001",
      online: true,
      earningsToday: 120,
      tripsCompleted: 5,
      rating: 4.8,
      shiftDuration: "3:20",
      active: { ...ticket, id: "1001", kind: "food", status: "active" },
      upcoming: [{ ...ticket, id: "1002", kind: "parcel", status: "queued", cod: 0 }],
      currency: "SAR",
      onNavigatePickup: noop,
      onCallVendor: noop,
      onMessageVendor: noop,
      onPauseQueue: noop,
    }));
    expectArabicRtl(view);
  });

  test("more shows no English and lays out RTL", () => {
    const panel = { canStart: true, isMutating: false, readinessLabel: "جاهز" };
    const view = renderArabic(React.createElement(MobileV2MoreScreen, {
      theme,
      locale: LOCALE,
      activeThemeKey: "hivis",
      availableThemeKeys: ["light", "dark", "hivis"],
      onSelectTheme: noop,
      activeRole: "سائق",
      availableRoles: ["سائق"],
      onSelectRole: noop,
      capabilities: [],
      online: false,
      outbox: [
        { id: "o1", label: "تسليم تجريبي", status: "queued", ageMin: 3 },
        { id: "o2", label: "تسليم تجريبي", status: "in-flight", ageMin: 2 },
        { id: "o3", label: "تسليم تجريبي", status: "failed", ageMin: 1 },
      ],
      onSyncNow: noop,
      onOpenIncident: noop,
      onOpenDiagnostics: noop,
      onSignOut: noop,
      driverShift: { ...panel, activeOpsSessionId: "1", openedAt: "08:00" },
      loaderSession: { ...panel, activeOpsSessionId: null, bay: "3", waveLabel: null, routeLabel: null, cutOff: "17:00" },
      userName: "سائق تجريبي",
      userBadge: "0001",
    }));
    // The readiness prefix stays English until #1286 frees it; #912 tracks translating it.
    expectArabicRtl(view, ["Readiness: ", "Readiness: "]);
  });

  test("shell, drawer and shared controls show no English and lay out RTL", () => {
    const view = renderArabic(React.createElement(React.Fragment, null,
      React.createElement(ScreenShell, {
        title: "عنوان تجريبي",
        sub: "وصف تجريبي",
        onMenu: noop,
        onTitlePress: noop,
        online: false,
        queueCount: 2,
        tabs: { visibleSections: sections, activeRole: "driver", activeItemId: "mobile-tasks", onPressTab: noop, badges: { "mobile-tasks": 3 } },
        toast: { id: "toast-1", message: "رسالة تجريبية" },
        onDismissToast: noop,
        children: React.createElement(React.Fragment, null,
          React.createElement(FxNumberPad, { theme, value: "12", onChange: noop }),
          React.createElement(FxPhotoCapture, { theme, taken: false, onCapture: noop }),
          React.createElement(FxPhotoCapture, { theme, taken: true, onCapture: noop }),
        ),
      }),
      React.createElement(AppDrawer, {
        visible: true,
        onClose: noop,
        identity: {},
        availableRoles: ["سائق", "مشرف"],
        activeRole: "سائق",
        onSelectRole: noop,
        allSections: sections,
        capabilities: ["tasks.read"],
        onSelectItem: noop,
        onSignOut: noop,
      }),
    ));
    expectArabicRtl(view);
  });
});
