/** @jest-environment jsdom */
// #302 / #1530: Final eight FieldOps bottom sheets (task-filters, permissions,
// notif-prefs, eod-recon, switch-lang, saved-views, note, and base BottomSheet)
// localize all visible copy, placeholders, counts, fractions, and accessible
// names in en-SA, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin digits +
// RTL) with zero English leakage in Arabic and bidi isolation for mixed-direction
// tokens.
import * as React from "react";
import { AccessibilityInfo } from "react-native";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { BottomSheet } from "../../../apps/fieldops/src/components/BottomSheet";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { ThemeProvider } from "../../../apps/fieldops/src/mobile-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2EODReconSheet,
  type MobileV2EODReconRow,
} from "../../../apps/fieldops/src/mobile-v2-sheet-eod-recon";
import { MobileV2NoteSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-note";
import {
  MobileV2NotifPrefsSheet,
  type MobileV2NotifChannel,
} from "../../../apps/fieldops/src/mobile-v2-sheet-notif-prefs";
import {
  MobileV2PermissionsSheet,
  type MobileV2PermissionItem,
} from "../../../apps/fieldops/src/mobile-v2-sheet-permissions";
import {
  MobileV2SavedViewsSheet,
  type MobileV2SavedViewRow,
} from "../../../apps/fieldops/src/mobile-v2-sheet-saved-views";
import {
  MobileV2SwitchLangSheet,
  type MobileV2LangOption,
} from "../../../apps/fieldops/src/mobile-v2-sheet-switch-lang";
import {
  MobileV2TaskFiltersSheet,
  type MobileV2FilterFieldSpec,
} from "../../../apps/fieldops/src/mobile-v2-sheet-task-filters";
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
const noop = () => undefined;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
const shellThemeValue = {
  tokens: getTokensForTheme("light"),
  appliedTheme: "light" as const,
  mode: "light" as const,
  setMode: noop,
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
    const text = node.textContent ?? "";
    if (text.length > 0) values.push(text);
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

beforeEach(() => {
  // Reduced motion on so MobileV2BottomSheet mounts synchronously without slide timers.
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: noop } as never);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

const UTILITY_SHEET_SECTIONS = [
  "bottomSheet",
  "eodReconSheet",
  "noteSheet",
  "notifPrefsSheet",
  "permissionsSheet",
  "savedViewsSheet",
  "switchLangSheet",
  "taskFiltersSheet",
] as const;

describe("FieldOps i18n catalog parity for utility and base bottom sheets (#302, #1530)", () => {
  test.each(UTILITY_SHEET_SECTIONS)(
    "EN and AR catalogs define identical keys and placeholders for %s with clean Arabic copy",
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
        expect(value).not.toMatch(/\?{2,}/);
        expect(key.length).toBeGreaterThan(0);
      }
    },
  );
});

describe("MobileV2TaskFiltersSheet localization (#302, #1530)", () => {
  const enFields: ReadonlyArray<MobileV2FilterFieldSpec> = [
    {
      key: "status",
      label: "Status",
      kind: "enum",
      options: [{ value: "pending", label: "Pending" }],
    },
    { key: "area", label: "Area", kind: "enum", options: [] },
    { key: "cod", label: "Has COD", kind: "bool" },
  ];
  const arFields: ReadonlyArray<MobileV2FilterFieldSpec> = [
    {
      key: "status",
      label: "الحالة",
      kind: "enum",
      options: [{ value: "pending", label: "قيد الانتظار" }],
    },
    { key: "area", label: "المنطقة", kind: "enum", options: [] },
    { key: "cod", label: "يتضمن دفعًا عند الاستلام", kind: "bool" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.taskFiltersSheet, "ltr", false, false, "3"],
    ["ar-SA", AR_STRINGS.taskFiltersSheet, "rtl", true, false, "٣"],
    ["ar-AE", AR_STRINGS.taskFiltersSheet, "rtl", true, true, "3"],
  ] as const)(
    "renders localized filter controls, count digits, and empty options in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedCount) => {
      const fields = assertNoLatin ? arFields : enFields;
      const view = renderIn(
        locale,
        React.createElement(MobileV2TaskFiltersSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          fields,
          filters: { status: ["pending"], cod: true },
          activeCount: 3,
          onChange: noop,
          onApply: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.defaultTitle);
      expect(values).toContain(
        formatFieldOpsTemplate(copy.activeSubtitleFew, { count: expectedCount }, locale),
      );
      expect(values).toContain(copy.clearAllA11y);
      expect(values).toContain(copy.clearCta);
      expect(values).toContain(copy.applyA11y);
      expect(values).toContain(copy.applyCta);
      expect(values).toContain(copy.noOptions);
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.optionA11y,
          { field: fields[0]!.label, option: fields[0]!.options![0]!.label },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
      if (assertLatinDigits) {
        expect(values.some((v) => /[٠-٩]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2PermissionsSheet localization (#302, #1530)", () => {
  const enItems: ReadonlyArray<MobileV2PermissionItem> = [
    { id: "camera", label: "Camera", status: "granted", required: true },
    { id: "mic", label: "Microphone", status: "pending", required: false },
    { id: "loc", label: "Location", status: "denied", required: true, description: "Live route updates" },
  ];
  const arItems: ReadonlyArray<MobileV2PermissionItem> = [
    { id: "camera", label: "الكاميرا", status: "granted", required: true },
    { id: "mic", label: "الميكروفون", status: "pending", required: false },
    { id: "loc", label: "الموقع", status: "denied", required: true, description: "تحديثات المسار المباشرة" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.permissionsSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.permissionsSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.permissionsSheet, "rtl", true],
  ] as const)(
    "renders localized permission statuses, fallback labels, and helper copy in %s",
    (locale, copy, dir, assertNoLatin) => {
      const items = assertNoLatin ? arItems : enItems;
      const view = renderIn(
        locale,
        React.createElement(MobileV2PermissionsSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          items,
          onRequest: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.title);
      expect(values).toContain(copy.subtitle);
      expect(values).toContain(copy.statusGranted);
      expect(values).toContain(copy.statusPending);
      expect(values).toContain(copy.statusDenied);
      expect(values).toContain(copy.requiredLabel);
      expect(values).toContain(copy.optionalLabel);
      expect(values).toContain(copy.settingsHelper);
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.permissionA11y,
          { label: items[0]!.label, status: copy.statusGranted },
          locale,
        ),
      );
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.permissionA11y,
          { label: items[1]!.label, status: copy.statusPending },
          locale,
        ),
      );
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.permissionA11y,
          { label: items[2]!.label, status: copy.statusDenied },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2NotifPrefsSheet localization (#302, #1530)", () => {
  const enChannels: ReadonlyArray<MobileV2NotifChannel> = [
    { id: "sla", label: "SLA alerts", description: "Stop window closing soon", enabled: true },
  ];
  const arChannels: ReadonlyArray<MobileV2NotifChannel> = [
    { id: "sla", label: "تنبيهات مستوى الخدمة", description: "اقتراب إغلاق نافذة المحطة", enabled: true },
  ];

  test.each([
    ["en-SA", EN_STRINGS.notifPrefsSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.notifPrefsSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.notifPrefsSheet, "rtl", true],
  ] as const)(
    "renders localized notification headers, toggle a11y, sync hint, and done CTA in %s",
    (locale, copy, dir, assertNoLatin) => {
      const channels = assertNoLatin ? arChannels : enChannels;
      const view = renderIn(
        locale,
        React.createElement(MobileV2NotifPrefsSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          channels,
          onToggle: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.title);
      expect(values).toContain(copy.subtitle);
      expect(values).toContain(
        formatFieldOpsTemplate(copy.toggleChannelA11y, { label: channels[0]!.label }, locale),
      );
      expect(values).toContain(copy.syncHint);
      expect(values).toContain(copy.doneA11y);
      expect(values).toContain(copy.doneCta);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2EODReconSheet localization (#302, #1530)", () => {
  const enRows: ReadonlyArray<MobileV2EODReconRow> = [
    { id: "in", label: "Inbound received", count: 7, expected: 9, tone: "warning" },
    { id: "out", label: "Outbound loaded", count: 14, expected: 14, tone: "success" },
  ];
  const arRows: ReadonlyArray<MobileV2EODReconRow> = [
    { id: "in", label: "الوارد المستلم", count: 7, expected: 9, tone: "warning" },
    { id: "out", label: "الصادر المحمّل", count: 14, expected: 14, tone: "success" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.eodReconSheet, "ltr", false, false, "7", "9", "1"],
    ["ar-SA", AR_STRINGS.eodReconSheet, "rtl", true, false, "٧", "٩", "١"],
    ["ar-AE", AR_STRINGS.eodReconSheet, "rtl", true, true, "7", "9", "1"],
  ] as const)(
    "renders localized headings, LTR-pinned count fractions, and variance count in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedCount, expectedTarget, expectedVariance) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2EODReconSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          rows: assertNoLatin ? arRows : enRows,
          onConfirm: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.title);
      expect(values).toContain(copy.subtitle);
      expect(values).toContain(copy.submitA11y);
      expect(values).toContain(copy.submitCta);
      expect(values).toContain(expectedCount);
      expect(values).toContain(` / ${expectedTarget}`);
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.varianceHint,
          { count: formatMobileV2Number(1, locale) },
          locale,
        ),
      );
      expect(formatMobileV2Number(1, locale)).toBe(expectedVariance);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const ltrFractions = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]'))
        .map((el) => el.textContent);
      expect(ltrFractions).toContain(`${expectedCount} / ${expectedTarget}`);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
      if (assertLatinDigits) {
        expect(values.some((v) => /[٠-٩]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2SwitchLangSheet localization (#302, #1530)", () => {
  const languages: ReadonlyArray<MobileV2LangOption> = [
    { id: "en-SA", label: "English", nativeLabel: "English", dir: "ltr" },
    { id: "ar-SA", label: "Arabic", nativeLabel: "العربية", dir: "rtl" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.switchLangSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.switchLangSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.switchLangSheet, "rtl", true],
  ] as const)(
    "preserves autonyms and LTR pinning while localizing labels, badge, and a11y in %s",
    (locale, copy, dir, isArabic) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2SwitchLangSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          currentLangId: isArabic ? "ar-SA" : "en-SA",
          languages,
          onSelect: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.title);
      expect(values).toContain(copy.subtitle);
      expect(values).toContain(copy.currentBadge);
      expect(values).toContain("English");
      expect(values).toContain("العربية");
      expect(values).toContain("en-SA · LTR");
      expect(values).toContain("ar-SA · RTL");
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.selectLanguageA11y,
          { language: isArabic ? "العربية" : "Arabic" },
          locale,
        ),
      );
      expect(values).toContain(
        formatFieldOpsTemplate(
          copy.selectLanguageA11y,
          { language: "English" },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const ltrTokens = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]'))
        .map((el) => el.textContent);
      expect(ltrTokens).toContain("English");
      expect(ltrTokens).toContain("en-SA · LTR");
      expect(ltrTokens).toContain("ar-SA · RTL");

      if (isArabic) {
        // Only the intentional autonym and technical locale/direction codes carry Latin letters.
        const latinValues = untranslatedLatin();
        expect(latinValues.sort()).toEqual(
          [
            "English",
            "ar-SA · RTL",
            "en-SA · LTR",
            formatFieldOpsTemplate(copy.selectLanguageA11y, { language: "English" }, locale),
          ].sort(),
        );
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2SavedViewsSheet localization (#302, #1530)", () => {
  const enViews: ReadonlyArray<MobileV2SavedViewRow> = [
    { id: "urgent", name: "Urgent stops", emoji: "⚡", builtin: true, summary: "Grouped by urgency" },
  ];
  const arViews: ReadonlyArray<MobileV2SavedViewRow> = [
    { id: "urgent", name: "المحطات العاجلة", emoji: "⚡", builtin: true, summary: "مجمّعة حسب الأولوية" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.savedViewsSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.savedViewsSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.savedViewsSheet, "rtl", true],
  ] as const)(
    "renders localized saved-views copy, built-in badge, and a11y label in %s",
    (locale, copy, dir, assertNoLatin) => {
      const views = assertNoLatin ? arViews : enViews;
      const view = renderIn(
        locale,
        React.createElement(MobileV2SavedViewsSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          views,
          activeId: "urgent",
          onPick: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.title);
      expect(values).toContain(copy.subtitle);
      expect(values).toContain(copy.builtInBadge);
      expect(values).toContain(
        formatFieldOpsTemplate(copy.savedViewA11y, { name: views[0]!.name }, locale),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );
});

describe("MobileV2NoteSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.noteSheet, "ltr", false, "Operator note", "Why is this parcel on hold?", "Confirm"],
    ["ar-SA", AR_STRINGS.noteSheet, "rtl", true, "ملاحظة المشغّل", "ما سبب تعليق هذا الطرد؟", "تأكيد"],
    ["ar-AE", AR_STRINGS.noteSheet, "rtl", true, "ملاحظة المشغّل", "ما سبب تعليق هذا الطرد؟", "تأكيد"],
  ] as const)(
    "renders localized fallback placeholder and required message in %s",
    (locale, copy, dir, assertNoLatin, title, prompt, confirmLabel) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2NoteSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          title,
          prompt,
          value: "",
          onChangeValue: noop,
          confirmLabel,
          onConfirm: noop,
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.placeholderFallback);
      expect(values).toContain(copy.requiredFallback);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const input = view.container.querySelector("textarea, input") as HTMLElement | null;
      expect(input).not.toBeNull();
      expect(input?.getAttribute("placeholder")).toBe(copy.placeholderFallback);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );
});

describe("Base BottomSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.bottomSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.bottomSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.bottomSheet, "rtl", true],
  ] as const)(
    "resolves localized fallback dialog label, backdrop label, and close label from theme context in %s",
    (locale, copy, dir, assertNoLatin) => {
      const view = render(
        React.createElement(ThemeProvider, {
          value: shellThemeValue,
          children: React.createElement(MobileV2ThemeProvider, {
            storage,
            initialPrefs: {
              ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
              locale: locale as MobileV2LocaleCode,
              direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
            },
            children: React.createElement(BottomSheet, {
              visible: true,
              onDismiss: noop,
              children: React.createElement("span", null, assertNoLatin ? "المحتوى" : "Content"),
            }),
          }),
        }),
      );

      const values = collectVisibleAndAccessibleText();
      expect(values).toContain(copy.defaultLabel);
      expect(values).toContain(copy.closeBackdropA11y);
      expect(values).toContain(copy.closeA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const dialog = view.container.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute("aria-label")).toBe(copy.defaultLabel);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(values.some((v) => /[\u2068\u2069]/.test(v))).toBe(false);
      }
    },
  );

  test("honors explicit locale prop override on BottomSheet without MobileV2ThemeProvider", () => {
    const view = render(
      React.createElement(ThemeProvider, {
        value: shellThemeValue,
        children: React.createElement(BottomSheet, {
          visible: true,
          locale: "ar-SA",
          onDismiss: noop,
          children: React.createElement("span", null, "تفاصيل"),
        }),
      }),
    );

    const values = collectVisibleAndAccessibleText();
    expect(values).toContain(AR_STRINGS.bottomSheet.defaultLabel);
    expect(values).toContain(AR_STRINGS.bottomSheet.closeBackdropA11y);
    expect(values).toContain(AR_STRINGS.bottomSheet.closeA11y);
    expect(untranslatedLatin()).toEqual([]);
    expect(view.container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
      AR_STRINGS.bottomSheet.defaultLabel,
    );
  });
});
