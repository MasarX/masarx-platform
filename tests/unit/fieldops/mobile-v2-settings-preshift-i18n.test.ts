/** @jest-environment jsdom */
// #302: FieldOps V2 Settings screen and Pre-shift Gate screen localize all
// visible copy, status badges, helper text, numbers, and accessible names in
// EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin digits + RTL) with
// zero English leakage in Arabic and bidi isolation for mixed-direction values.
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsReadbackState,
  formatFieldOpsTemplate,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2PreShiftGateScreen,
  type MobileV2PreShiftBlocker,
} from "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";
import { MobileV2SettingsScreen } from "../../../apps/fieldops/src/mobile-v2-settings-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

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

const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage,
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale: locale as MobileV2LocaleCode,
        direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
      },
      children: child,
    }),
  );
}

function collectVisibleAndAccessibleText(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label], [placeholder]"))) {
    const label = el.getAttribute("aria-label");
    if (label) values.push(label);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) values.push(placeholder);
  }
  return values;
}

function untranslatedLatin(): string[] {
  return collectVisibleAndAccessibleText().filter((value) => /[A-Za-z]{2,}/.test(value));
}

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for Settings and Pre-shift Gate screens (#302)", () => {
  test.each(["settingsScreen", "preShiftGateScreen"] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s with non-empty Arabic copy",
    (section) => {
      const en = EN_STRINGS[section] as Readonly<Record<string, string>>;
      const ar = AR_STRINGS[section] as Readonly<Record<string, string>>;
      expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
      for (const [key, value] of Object.entries(ar)) {
        const enValue = en[key] ?? "";
        expect(value.trim().length).toBeGreaterThan(0);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...value.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        expect(value.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
        expect(key.length).toBeGreaterThan(0);
      }
    },
  );
});

// A row shows only with its callback, so the full screen needs them all.
const ALL_ROWS = {
  onOpenLanguage: () => undefined,
  onOpenPermissions: () => undefined,
  onOpenNotifications: () => undefined,
  onOpenBreak: () => undefined,
  onOpenCashDrop: () => undefined,
  onOpenIncident: () => undefined,
  onOpenSupport: () => undefined,
  onOpenHelp: () => undefined,
  onSignOut: () => undefined,
};

describe("MobileV2SettingsScreen localization (#302)", () => {
  test.each([
    ["en-SA", EN_STRINGS.settingsScreen, "ltr", false, false, "5/5", "30"],
    ["ar-SA", AR_STRINGS.settingsScreen, "rtl", true, false, "٥/٥", "٣٠"],
    ["ar-AE", AR_STRINGS.settingsScreen, "rtl", true, true, "5/5", "30"],
  ] as const)(
    "renders localized sections, row copy, digits, a11y labels, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedRatio, expectedBreakMin) => {
      const cashDisplay = formatMobileV2CurrencyCompact(450, "AED", { locale });
      const view = renderIn(
        locale,
        React.createElement(MobileV2SettingsScreen, {
          ...ALL_ROWS,
          theme,
          locale,
          language: assertNoLatin
            ? { label: "العربية", id: locale, direction: "rtl" }
            : { label: "English (SA)", id: locale, direction: "ltr" },
          notifications: { onCount: 5, totalCount: 5 },
          shift: { breakDurationMin: 30, cashCollectedDisplay: cashDisplay },
          account: { employeeId: "2041", dispatchOnline: true },
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.sectionApp);
      expect(joined).toContain(copy.languageLabel);
      expect(joined).toContain(copy.languageA11y);
      expect(joined).toContain(copy.permissionsLabel);
      expect(joined).toContain(copy.permissionsSub);
      expect(joined).toContain(copy.permissionsA11y);
      expect(joined).toContain(copy.notificationsLabel);
      expect(joined).toContain(copy.notificationsA11y);
      expect(joined).toContain(expectedRatio);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.notificationsSubFew, { ratio: expectedRatio }, locale),
      );
      expect(joined).toContain(copy.sectionShift);
      expect(joined).toContain(copy.takeBreakLabel);
      expect(joined).toContain(copy.takeBreakA11y);
      expect(joined).toContain(expectedBreakMin);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.takeBreakSubMany, { minutes: expectedBreakMin }, locale),
      );
      expect(joined).toContain(copy.cashDropLabel);
      expect(joined).toContain(copy.cashDropA11y);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.cashDropSub, { amount: cashDisplay }, locale),
      );
      expect(joined).toContain(copy.reportIncidentLabel);
      expect(joined).toContain(copy.reportIncidentSub);
      expect(joined).toContain(copy.reportIncidentA11y);
      expect(joined).toContain(copy.sectionHelp);
      expect(joined).toContain(copy.dispatchChatLabel);
      expect(joined).toContain(copy.dispatchOnlineSub);
      expect(joined).toContain(copy.dispatchChatA11y);
      expect(joined).toContain(copy.helpArticlesLabel);
      expect(joined).toContain(copy.helpArticlesSub);
      expect(joined).toContain(copy.helpArticlesA11y);
      expect(joined).toContain(copy.signOutLabel);
      expect(joined).toContain(copy.signOutA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.settingsScreen, false],
    ["ar-SA", AR_STRINGS.settingsScreen, true],
    ["ar-AE", AR_STRINGS.settingsScreen, true],
  ] as const)("renders offline dispatch status in %s without English leakage", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2SettingsScreen, {
        ...ALL_ROWS,
        theme,
        locale,
        language: assertNoLatin
          ? { label: "العربية", id: locale, direction: "rtl" }
          : { label: "English (SA)", id: locale, direction: "ltr" },
        notifications: { onCount: 2, totalCount: 5 },
        shift: {
          breakDurationMin: 5,
          cashCollectedDisplay: formatMobileV2CurrencyCompact(0, "AED", { locale }),
        },
        account: { employeeId: "2041", dispatchOnline: false },
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(copy.dispatchOfflineSub);
    expect(joined).toContain(
      formatFieldOpsTemplate(
        copy.takeBreakSubFew,
        { minutes: formatMobileV2Number(5, locale) },
        locale,
      ),
    );
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    }
  });

  test("pins LTR identifiers via FxLtrText and isolates mixed-direction values only in Arabic", () => {
    const arView = renderIn(
      "ar-SA",
      React.createElement(MobileV2SettingsScreen, {
        ...ALL_ROWS,
        theme,
        locale: "ar-SA",
        language: { label: "English (SA)", id: "en-SA", direction: "ltr" },
        notifications: { onCount: 3, totalCount: 5 },
        shift: { breakDurationMin: 30, cashCollectedDisplay: "450 SAR" },
        account: { employeeId: "DRV-2041", dispatchOnline: true },
      }),
    );

    const arText = document.body.textContent ?? "";
    expect(arText).toContain("\u2068450 SAR\u2069");
    expect(arText).toContain("\u2068٣/٥\u2069");
    const ltrNodes = Array.from(arView.container.querySelectorAll('[dir="ltr"]')).map(
      (el) => el.textContent ?? "",
    );
    expect(ltrNodes).toContain("DRV-2041");
    expect(ltrNodes).toContain("English (SA)");

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2SettingsScreen, {
        ...ALL_ROWS,
        theme,
        locale: "en-SA",
        language: { label: "English (SA)", id: "en-SA", direction: "ltr" },
        notifications: { onCount: 3, totalCount: 5 },
        shift: { breakDurationMin: 30, cashCollectedDisplay: "450 SAR" },
        account: { employeeId: "DRV-2041", dispatchOnline: true },
      }),
    );

    const enText = document.body.textContent ?? "";
    expect(enText).toContain("450 SAR collected today");
    expect(enText).toContain("3/5 on");
    expect(enText).toContain("30-min mandatory");
    expect(enText).not.toMatch(/[\u2068\u2069]/);
  });

  test("falls back to MobileV2ThemeProvider locale when locale prop is omitted", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2SettingsScreen, {
        ...ALL_ROWS,
        theme,
        language: { label: "العربية", id: "ar-SA", direction: "rtl" },
        notifications: { onCount: 4, totalCount: 5 },
        shift: { breakDurationMin: 15, cashCollectedDisplay: "٠ د.إ" },
        account: { employeeId: "2041", dispatchOnline: true },
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(AR_STRINGS.settingsScreen.sectionApp);
    expect(joined).toContain(AR_STRINGS.settingsScreen.signOutLabel);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2PreShiftGateScreen localization (#302)", () => {
  const enBlockers: ReadonlyArray<MobileV2PreShiftBlocker> = [
    {
      id: "photos",
      icon: "camera",
      title: "Refresh vehicle photos",
      sub: "Last set is 8d old · refresh weekly",
      cta: "Take 4 fresh photos",
      severity: "med",
      route: "kyc-vehicle-photos",
    },
    {
      id: "cleaning",
      icon: "sparkle",
      title: "Daily cleaning check",
      sub: "Required before first stop",
      cta: "Log cleaning + photo",
      severity: "high",
      route: "cleaning",
    },
    {
      id: "health",
      icon: "shield",
      title: "Fit-to-drive attestation",
      sub: "Confirm rested and fit.",
      cta: "Confirm",
      severity: "med",
      route: "pre-shift-gate",
    },
  ];

  const buildArBlockers = (locale: string): ReadonlyArray<MobileV2PreShiftBlocker> => [
    {
      id: "photos",
      icon: "camera",
      title: "تحديث صور المركبة",
      sub: `آخر مجموعة منذ ${formatMobileV2Number(8, locale)} أيام · تُحدّث أسبوعيًا`,
      cta: `التقاط ${formatMobileV2Number(4, locale)} صور جديدة`,
      severity: "med",
      route: "kyc-vehicle-photos",
    },
    {
      id: "cleaning",
      icon: "sparkle",
      title: "فحص النظافة اليومي",
      sub: "مطلوب قبل المحطة الأولى",
      cta: "تسجيل التنظيف مع صورة",
      severity: "high",
      route: "cleaning",
    },
    {
      id: "health",
      icon: "shield",
      title: "إقرار الجاهزية للقيادة",
      sub: "أكّد جاهزيتك للقيادة.",
      cta: "تأكيد",
      severity: "med",
      route: "pre-shift-gate",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS.preShiftGateScreen, "ltr", false, false, "7", "3"],
    ["ar-SA", AR_STRINGS.preShiftGateScreen, "rtl", true, false, "٧", "٣"],
    ["ar-AE", AR_STRINGS.preShiftGateScreen, "rtl", true, true, "7", "3"],
  ] as const)(
    "renders blocked pre-shift gate with localized copy, digits, badges, and a11y labels in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedDays, expectedRemaining) => {
      const cleaningLabel = assertNoLatin ? "في كل وردية" : "every shift";
      const blockers = assertNoLatin ? buildArBlockers(locale) : enBlockers;
      const view = renderIn(
        locale,
        React.createElement(MobileV2PreShiftGateScreen, {
          theme,
          locale,
          shiftId: "2026-0502",
          stopCount: 12,
          blockers,
          cadence: {
            photoCadenceDays: 7,
            cleaningCadenceLabel: cleaningLabel,
            healthAttestation: true,
          },
          healthOk: false,
          onToggleHealth: jest.fn(),
          onOpenBlocker: jest.fn(),
          onStart: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.dailyReadinessTitle);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.cadenceSummaryFew,
          { days: expectedDays, cleaning: cleaningLabel },
          locale,
        ),
      );
      expect(joined).toContain(copy.requiredBadge);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.blockerA11y,
          { title: blockers[0]!.title, sub: blockers[0]!.sub, cta: blockers[0]!.cta },
          locale,
        ),
      );
      expect(joined).toContain(copy.healthTitle);
      expect(joined).toContain(copy.healthBody);
      expect(joined).toContain(copy.healthConfirmA11y);
      expect(joined).toContain(copy.healthConfirmLabel);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.remainingStepsFew, { count: expectedRemaining }, locale),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.preShiftGateScreen, false],
    ["ar-SA", AR_STRINGS.preShiftGateScreen, true],
    ["ar-AE", AR_STRINGS.preShiftGateScreen, true],
  ] as const)(
    "renders cleared, readback, submitting, and error states in %s without English leakage",
    (locale, copy, assertNoLatin) => {
      const cleaningLabel = assertNoLatin ? "في كل وردية" : "every shift";
      const rawState = "cleared";
      const expectedState = formatFieldOpsReadbackState(
        rawState,
        assertNoLatin ? AR_STRINGS : EN_STRINGS,
      );
      const errorText = assertNoLatin ? "تعذّر حفظ التحقق" : "Unable to verify shift";

      renderIn(
        locale,
        React.createElement(MobileV2PreShiftGateScreen, {
          theme,
          locale,
          shiftId: "2026-0502",
          stopCount: 12,
          blockers: [],
          cadence: {
            photoCadenceDays: 1,
            cleaningCadenceLabel: cleaningLabel,
            healthAttestation: true,
          },
          healthOk: true,
          onToggleHealth: jest.fn(),
          onOpenBlocker: jest.fn(),
          onStart: jest.fn(),
          latestReadback: {
            passId: "1001",
            decisionLogId: "2002",
            shiftId: "2026-0502",
            state: rawState,
          },
        }),
      );

      const clearedJoined = collectVisibleAndAccessibleText().join(" ");
      expect(clearedJoined).toContain(copy.clearedTitle);
      expect(clearedJoined).toContain(copy.clearedSub);
      expect(clearedJoined).toContain(copy.startRouteCta);
      expect(clearedJoined).toContain(copy.shiftStartSavedTitle);
      expect(clearedJoined).toContain(
        formatFieldOpsTemplate(copy.shiftSavedState, { state: expectedState }, locale),
      );
      expect(clearedJoined).toContain(copy.shiftCheckRecorded);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }

      cleanup();

      renderIn(
        locale,
        React.createElement(MobileV2PreShiftGateScreen, {
          theme,
          locale,
          shiftId: "2026-0502",
          stopCount: 12,
          blockers: [],
          cadence: {
            photoCadenceDays: 2,
            cleaningCadenceLabel: cleaningLabel,
            healthAttestation: true,
          },
          healthOk: true,
          submitting: true,
          readbackError: errorText,
          onToggleHealth: jest.fn(),
          onOpenBlocker: jest.fn(),
          onStart: jest.fn(),
        }),
      );

      const submittingJoined = collectVisibleAndAccessibleText().join(" ");
      expect(submittingJoined).toContain(copy.startingRouteCta);
      expect(submittingJoined).toContain(copy.startingRouteA11y);
      expect(submittingJoined).toContain(copy.confirmationNeededTitle);
      expect(submittingJoined).toContain(errorText);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(submittingJoined).not.toMatch(/[\u2068\u2069]/);
      }
    },
  );

  test("isolates Latin cadence, blocker, and readback tokens with bidi markers only in Arabic", () => {
    const mixedBlocker: MobileV2PreShiftBlocker = {
      id: "kyc",
      icon: "shield",
      title: "KYC-01",
      sub: "ID-2026",
      cta: "Open KYC",
      severity: "high",
      route: "kyc",
    };

    renderIn(
      "ar-SA",
      React.createElement(MobileV2PreShiftGateScreen, {
        theme,
        locale: "ar-SA",
        shiftId: "RT-2026-0502-A",
        stopCount: 12,
        blockers: [mixedBlocker],
        cadence: {
          photoCadenceDays: 7,
          cleaningCadenceLabel: "every 24h",
          healthAttestation: false,
        },
        healthOk: false,
        onToggleHealth: jest.fn(),
        onOpenBlocker: jest.fn(),
        onStart: jest.fn(),
        latestReadback: {
          passId: "PASS-1",
          decisionLogId: "DEC-1",
          shiftId: "RT-2026-0502-A",
          state: "passed",
        },
      }),
    );

    const arJoined = collectVisibleAndAccessibleText().join(" ");
    expect(arJoined).toContain("\u2068every 24h\u2069");
    expect(arJoined).toContain(`\u2068${AR_STRINGS.cleaningScreen.readbackStates.passed}\u2069`);
    expect(arJoined).not.toContain("passed");
    expect(arJoined).toContain("\u2068KYC-01\u2069");
    expect(arJoined).toContain("خطوة واحدة متبقية");

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2PreShiftGateScreen, {
        theme,
        locale: "en-SA",
        shiftId: "RT-2026-0502-A",
        stopCount: 12,
        blockers: [mixedBlocker],
        cadence: {
          photoCadenceDays: 7,
          cleaningCadenceLabel: "every 24h",
          healthAttestation: false,
        },
        healthOk: false,
        onToggleHealth: jest.fn(),
        onOpenBlocker: jest.fn(),
        onStart: jest.fn(),
        latestReadback: {
          passId: "PASS-1",
          decisionLogId: "DEC-1",
          shiftId: "RT-2026-0502-A",
          state: "passed",
        },
      }),
    );

    const enJoined = collectVisibleAndAccessibleText().join(" ");
    expect(enJoined).toContain(
      "Cadences set by your hub admin · photos every 7d, cleaning every 24h.",
    );
    expect(enJoined).toContain("Shift saved - Passed");
    expect(enJoined).toContain("1 step remaining");
    expect(enJoined).not.toMatch(/[\u2068\u2069]/);
  });

  test("falls back to MobileV2ThemeProvider locale when locale prop is omitted", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2PreShiftGateScreen, {
        theme,
        shiftId: "2026-0502",
        stopCount: 5,
        blockers: [],
        cadence: {
          photoCadenceDays: 7,
          cleaningCadenceLabel: "في كل وردية",
          healthAttestation: true,
        },
        healthOk: true,
        onToggleHealth: jest.fn(),
        onOpenBlocker: jest.fn(),
        onStart: jest.fn(),
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(AR_STRINGS.preShiftGateScreen.dailyReadinessTitle);
    expect(joined).toContain(AR_STRINGS.preShiftGateScreen.clearedTitle);
    expect(untranslatedLatin()).toEqual([]);
  });
});
