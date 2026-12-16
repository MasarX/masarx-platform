/** @jest-environment jsdom */
// #2493: FieldOps pre-shift cleaning cadence and latest shift/cleaning readback
// states localize cleanly in EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE
// (Latin digits + RTL) with zero raw English enum or cadence leakage.
import * as React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { MOBILE_V2_PREVIEW_PRE_SHIFT } from "../../../apps/fieldops/src/fixtures/mobile-v2-pre-shift-fixtures";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsReadbackState,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import { MobileV2CleaningScreen } from "../../../apps/fieldops/src/mobile-v2-cleaning-screen";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { formatFieldOpsCleaningCadence } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MobileV2PreShiftGateScreen } from "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [{ granted: true }, jest.fn()],
  }),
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
const ARABIC_INDIC = /[٠-٩]/;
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

describe("formatFieldOpsCleaningCadence (#2493)", () => {
  test.each([
    ["en-SA", 0, "every shift"],
    ["en-SA", -4, "every shift"],
    ["en-SA", Number.NaN, "every shift"],
    ["en-SA", 1, "every 1h"],
    ["en-SA", 2, "every 2h"],
    ["en-SA", 6, "every 6h"],
    ["en-SA", 24, "every 24h"],
    ["en-SA", 100, "every 100h"],
    ["ar-SA", 0, "كل وردية"],
    ["ar-SA", -4, "كل وردية"],
    ["ar-SA", Number.NaN, "كل وردية"],
    ["ar-SA", 1, "كل ساعة"],
    ["ar-SA", 2, "كل ساعتين"],
    ["ar-SA", 6, "كل \u2068٦\u2069 ساعات"],
    ["ar-SA", 24, "كل \u2068٢٤\u2069 ساعة"],
    ["ar-SA", 100, "كل \u2068١٠٠\u2069 ساعة"],
    ["ar-AE", 0, "كل وردية"],
    ["ar-AE", 1, "كل ساعة"],
    ["ar-AE", 2, "كل ساعتين"],
    ["ar-AE", 6, "كل \u20686\u2069 ساعات"],
    ["ar-AE", 24, "كل \u206824\u2069 ساعة"],
    ["ar-AE", 100, "كل \u2068100\u2069 ساعة"],
  ] as const)("formats %s cleaning cadence for %s hours as %s", (locale, hours, expected) => {
    const formatted = formatFieldOpsCleaningCadence(hours, locale);
    expect(formatted).toBe(expected);
    if (locale.startsWith("ar")) {
      expect(formatted).not.toMatch(/[A-Za-z]{2,}/);
    }
    if (locale === "ar-AE") {
      expect(formatted).not.toMatch(ARABIC_INDIC);
    }
  });
});

describe("formatFieldOpsReadbackState (#2493)", () => {
  const knownStates = [
    "attested",
    "replayed",
    "recorded",
    "saved",
    "submitted",
    "verified",
    "completed",
    "pending",
    "failed",
    "cleared",
    "passed",
    "approved",
    "blocked",
    "blocked_health",
    "rejected",
  ] as const;

  test.each(knownStates)("localizes known readback state %s in EN and AR", (state) => {
    const enLabel = formatFieldOpsReadbackState(state, EN_STRINGS);
    const arLabel = formatFieldOpsReadbackState(state, AR_STRINGS);
    expect(enLabel).toBe(EN_STRINGS.cleaningScreen.readbackStates[state]);
    expect(arLabel).toBe(AR_STRINGS.cleaningScreen.readbackStates[state]);
    expect(arLabel).not.toMatch(/[A-Za-z]{2,}/);
  });

  test("normalizes casing, whitespace, and separators, and falls back safely for unknown or prototype keys", () => {
    expect(formatFieldOpsReadbackState("  CLEARED  ", AR_STRINGS)).toBe("معتمد");
    expect(formatFieldOpsReadbackState("blocked-health", EN_STRINGS)).toBe("Blocked (health check)");
    expect(formatFieldOpsReadbackState("BLOCKED HEALTH", AR_STRINGS)).toBe("محظور (الإقرار الصحي)");
    expect(formatFieldOpsReadbackState("unrecognized_state_token", EN_STRINGS)).toBe("Recorded");
    expect(formatFieldOpsReadbackState("unrecognized_state_token", AR_STRINGS)).toBe("مسجَّل");
    expect(formatFieldOpsReadbackState("", AR_STRINGS)).toBe("مسجَّل");
    expect(formatFieldOpsReadbackState("toString", AR_STRINGS)).toBe("مسجَّل");
    expect(formatFieldOpsReadbackState("__proto__", EN_STRINGS)).toBe("Recorded");
  });
});

describe("MobileV2PreShiftGateScreen & MobileV2CleaningScreen cadence and readback localization (#2493)", () => {
  test.each([
    [
      "en-SA",
      "Cadences set by your hub admin · photos every 1d, cleaning every 24h.",
      "Shift saved - Cleared",
      false,
      false,
    ],
    [
      "ar-SA",
      "الجدول الزمني يحدده مشرف المركز · الصور كل يوم، والتنظيف \u2068كل \u2068٢٤\u2069 ساعة\u2069.",
      "تم حفظ الوردية - \u2068معتمد\u2069",
      true,
      false,
    ],
    [
      "ar-AE",
      "الجدول الزمني يحدده مشرف المركز · الصور كل يوم، والتنظيف \u2068كل \u206824\u2069 ساعة\u2069.",
      "تم حفظ الوردية - \u2068معتمد\u2069",
      true,
      true,
    ],
  ] as const)(
    "renders localized 24h cleaning cadence and cleared readback state in %s without raw English leakage",
    (locale, expectedCadence, expectedReadback, assertNoLatin, assertLatinDigits) => {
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
            cleaningCadenceHours: 24,
            cleaningCadenceLabel: formatFieldOpsCleaningCadence(24, locale),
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
            state: "cleared",
          },
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(expectedCadence);
      expect(joined).toContain(expectedReadback);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(ARABIC_INDIC);
      }
    },
  );

  test.each([
    ["en-SA", "every shift", "Shift saved - Blocked (health check)", "Shift saved - Recorded", false],
    ["ar-SA", "كل وردية", "تم حفظ الوردية - \u2068محظور (الإقرار الصحي)\u2069", "تم حفظ الوردية - \u2068مسجَّل\u2069", true],
    ["ar-AE", "كل وردية", "تم حفظ الوردية - \u2068محظور (الإقرار الصحي)\u2069", "تم حفظ الوردية - \u2068مسجَّل\u2069", true],
  ] as const)(
    "localizes preview fixture every-shift cadence, blocked_health, and unknown readback fallback in %s",
    (locale, expectedCleaning, expectedBlocked, expectedFallback, assertNoLatin) => {
      renderIn(
        locale,
        React.createElement(MobileV2PreShiftGateScreen, {
          theme,
          locale,
          shiftId: "2026-0502",
          stopCount: 12,
          blockers: [],
          cadence: MOBILE_V2_PREVIEW_PRE_SHIFT.cadence,
          healthOk: false,
          onToggleHealth: jest.fn(),
          onOpenBlocker: jest.fn(),
          onStart: jest.fn(),
          latestReadback: {
            passId: "1001",
            decisionLogId: "2002",
            shiftId: "2026-0502",
            state: "blocked_health",
          },
        }),
      );

      const blockedJoined = collectVisibleAndAccessibleText().join(" ");
      expect(blockedJoined).toContain(expectedCleaning);
      expect(blockedJoined).toContain(expectedBlocked);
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
          cadence: MOBILE_V2_PREVIEW_PRE_SHIFT.cadence,
          healthOk: true,
          onToggleHealth: jest.fn(),
          onOpenBlocker: jest.fn(),
          onStart: jest.fn(),
          latestReadback: {
            passId: "1002",
            decisionLogId: "2003",
            shiftId: "2026-0502",
            state: "raw_unexpected_status",
          },
        }),
      );

      const fallbackJoined = collectVisibleAndAccessibleText().join(" ");
      expect(fallbackJoined).toContain(expectedFallback);
      expect(fallbackJoined).not.toContain("raw_unexpected_status");
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
    },
  );

  test.each([
    ["en-SA", "2 items logged - Cleared", "2 items logged - Recorded", false, false],
    ["ar-SA", "تم تسجيل عنصرين - \u2068معتمد\u2069", "تم تسجيل عنصرين - \u2068مسجَّل\u2069", true, false],
    ["ar-AE", "تم تسجيل عنصرين - \u2068معتمد\u2069", "تم تسجيل عنصرين - \u2068مسجَّل\u2069", true, true],
  ] as const)(
    "MobileV2CleaningScreen uses shared readback state formatter for cleared and unknown states in %s",
    (locale, expectedCleared, expectedFallback, assertNoLatin, assertLatinDigits) => {
      const items = assertNoLatin
        ? [
            { id: "cabin", label: "تنظيف المقصورة", sub: "لوحة القيادة" },
            { id: "cargo", label: "تنظيف الحمولة", sub: "سلسلة التبريد" },
          ]
        : [
            { id: "cabin", label: "Cabin wiped", sub: "Dashboard" },
            { id: "cargo", label: "Cargo swept", sub: "Cold chain" },
          ];

      renderIn(
        locale,
        React.createElement(MobileV2CleaningScreen, {
          theme,
          locale,
          items,
          checkedIds: ["cabin", "cargo"],
          photoCaptured: true,
          latestReadback: {
            checkId: "101",
            decisionLogId: "202",
            state: "cleared",
            itemCount: 2,
          },
          onToggleItem: jest.fn(),
          onCapturePhoto: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const clearedJoined = collectVisibleAndAccessibleText().join(" ");
      expect(clearedJoined).toContain(expectedCleared);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      if (assertLatinDigits) {
        expect(clearedJoined).not.toMatch(ARABIC_INDIC);
      }

      cleanup();

      renderIn(
        locale,
        React.createElement(MobileV2CleaningScreen, {
          theme,
          locale,
          items,
          checkedIds: ["cabin", "cargo"],
          photoCaptured: true,
          latestReadback: {
            checkId: "102",
            decisionLogId: "203",
            state: "unknown_cleaning_state",
            itemCount: 2,
          },
          onToggleItem: jest.fn(),
          onCapturePhoto: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const fallbackJoined = collectVisibleAndAccessibleText().join(" ");
      expect(fallbackJoined).toContain(expectedFallback);
      expect(fallbackJoined).not.toContain("unknown_cleaning_state");
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
    },
  );

  test("mobile-v2-preview-screen formats live pre-shift cleaning cadence via formatFieldOpsCleaningCadence", () => {
    const source = readFileSync(
      resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
      "utf8",
    );
    expect(source).toContain("formatFieldOpsCleaningCadence(hours, ctx.locale)");
    expect(source).not.toContain('hours <= 0 ? "every shift" : `every ${hours}h`');
  });
});
