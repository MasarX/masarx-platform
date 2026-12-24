/** @jest-environment jsdom */
// #302 / #1530: FieldOps V2 operational bottom sheets (Break, Transfer,
// Support, Reschedule, Receive, Reassign) localize all visible labels,
// headings, chips, placeholders, numbers, timestamps, and accessible names in
// en-SA, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin digits + RTL)
// with zero English leakage in Arabic and locale-aware bidi isolation.
import * as React from "react";
import { AccessibilityInfo } from "react-native";
import { cleanup, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  createFieldOpsTimeFormatter,
  formatFieldOpsTemplate,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MobileV2BreakSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-break";
import { resolveMobileV2ReceiveSubtitle } from "../../../apps/fieldops/src/mobile-v2-sheet-readiness";
import {
  MobileV2ReassignSheet,
  type MobileV2ReassignCandidate,
} from "../../../apps/fieldops/src/mobile-v2-sheet-reassign";
import { MobileV2ReceiveSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-receive";
import {
  MobileV2RescheduleSheet,
  type MobileV2RescheduleWindow,
} from "../../../apps/fieldops/src/mobile-v2-sheet-reschedule";
import {
  MobileV2SupportSheet,
  type MobileV2SupportChatMessage,
  type MobileV2SupportTopic,
} from "../../../apps/fieldops/src/mobile-v2-sheet-support";
import {
  MobileV2TransferSheet,
  type MobileV2TransferBay,
  type MobileV2TransferHub,
  type MobileV2TransferParcel,
} from "../../../apps/fieldops/src/mobile-v2-sheet-transfer";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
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

function flattenStrings(
  obj: Readonly<Record<string, unknown>>,
  prefix = "",
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.push([path, value]);
    } else if (value !== null && typeof value === "object") {
      out.push(...flattenStrings(value as Readonly<Record<string, unknown>>, path));
    }
  }
  return out;
}

function collectVisibleAndAccessibleText(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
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

// Natural Arabic zero/one/two plural templates omit the explicit numeral
// placeholder (e.g. "ساعتين", "طردين", "لا توجد محطات") while English keeps it.
const NATURAL_ARABIC_OMITTED_COUNT_KEYS = new Set<string>([
  "durationMinOne",
  "durationMinTwo",
  "drivingHoursOne",
  "drivingHoursTwo",
  "transferParcelsOne",
  "transferParcelsTwo",
  "capacityZero",
  "capacityOne",
  "capacityTwo",
]);

beforeEach(() => {
  // Reduced motion on so MobileV2BottomSheet mounts synchronously without slide timers.
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest
    .spyOn(AccessibilityInfo, "addEventListener")
    .mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for operational bottom sheets (#302, #1530)", () => {
  test.each([
    "breakSheet",
    "transferSheet",
    "supportSheet",
    "rescheduleSheet",
    "receiveSheet",
    "reassignSheet",
  ] as const)(
    "EN and AR catalogs define identical keys and valid placeholders for %s with zero Latin leakage in Arabic",
    (section) => {
      const enEntries = new Map(
        flattenStrings(EN_STRINGS[section] as unknown as Record<string, unknown>),
      );
      const arEntries = new Map(
        flattenStrings(AR_STRINGS[section] as unknown as Record<string, unknown>),
      );
      expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
      for (const [key, arValue] of arEntries) {
        const enValue = enEntries.get(key) ?? "";
        expect(arValue.trim().length).toBeGreaterThan(0);
        expect(arValue).not.toMatch(/\?{2,}/);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        if (NATURAL_ARABIC_OMITTED_COUNT_KEYS.has(key)) {
          for (const placeholder of arPlaceholders) {
            expect(enPlaceholders).toContain(placeholder);
          }
        } else {
          expect(arPlaceholders).toEqual(enPlaceholders);
        }
        expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
      }
    },
  );
});

describe("MobileV2BreakSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.breakSheet, "ltr", false, false, "30", "4", "15", "45"],
    ["ar-SA", AR_STRINGS.breakSheet, "rtl", true, false, "٣٠", "٤", "١٥", "٤٥"],
    ["ar-AE", AR_STRINGS.breakSheet, "rtl", true, true, "30", "4", "15", "45"],
  ] as const)(
    "renders idle break sheet with localized copy, digits, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedMin, expectedHr, p15, p45) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2BreakSheet, {
          theme,
          visible: true,
          onClose: noop,
          durationMin: 30,
          mandatoryAfterMin: 240,
          nowMs: Date.UTC(2026, 11, 7, 12, 0, 0),
          onStart: noop,
          onEnd: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.idleTitle);
      expect(texts).toContain(copy.whileOnBreakTitle);
      expect(texts).toContain(copy.minuteUnitShort);
      expect(texts).toContain(p15);
      expect(texts).toContain(expectedMin);
      expect(texts).toContain(p45);
      expect(joined).toContain(expectedHr);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.startBreakCta, { minutes: expectedMin }, locale),
      );
      expect(texts).toContain(
        formatFieldOpsTemplate(
          selectFieldOpsPluralForm(copy, "startBreakA11y", locale, 30),
          { minutes: expectedMin },
          locale,
        ),
      );
      expect(texts).toContain(
        formatFieldOpsTemplate(
          copy.whileOnBreakBody,
          { reminderMinutes: formatMobileV2Number(5, locale) },
          locale,
        ),
      );

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.breakSheet.idleTitle);
        expect(texts).not.toContain(EN_STRINGS.breakSheet.whileOnBreakTitle);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.breakSheet, false, false, "00:25", "30"],
    ["ar-SA", AR_STRINGS.breakSheet, true, false, "٠٠:٢٥", "٣٠"],
    ["ar-AE", AR_STRINGS.breakSheet, true, true, "00:25", "30"],
  ] as const)(
    "renders ongoing break countdown LTR with zoned start time and localized digits in %s",
    (locale, copy, assertNoLatin, assertLatinDigits, expectedCountdown, expectedMin) => {
      const startedAt = Date.UTC(2026, 11, 7, 11, 30, 0);
      const nowMs = Date.UTC(2026, 11, 7, 11, 35, 0);
      const view = renderIn(
        locale,
        React.createElement(MobileV2BreakSheet, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          visible: true,
          onClose: noop,
          durationMin: 30,
          mandatoryAfterMin: 240,
          ongoingStartedAt: startedAt,
          nowMs,
          onStart: noop,
          onEnd: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      const expectedTime = createFieldOpsTimeFormatter(locale, "Asia/Riyadh").format(
        new Date(startedAt),
      );
      expect(texts).toContain(copy.ongoingTitle);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.ongoingSubtitle, { time: expectedTime }, locale),
      );
      expect(texts).toContain(copy.resumeRouteCta);
      expect(texts).toContain(copy.ongoingDispatchInfo);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.timeRemainingCaption, { minutes: expectedMin }, locale),
      );

      const countdownEl = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).find(
        (el) => el.textContent === expectedCountdown,
      );
      expect(countdownEl).toBeDefined();

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.breakSheet.ongoingTitle);
        expect(texts).not.toContain(EN_STRINGS.breakSheet.resumeRouteCta);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );

  test("uses natural Arabic dual form for 2-hour driving threshold", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2BreakSheet, {
        theme,
        locale: "ar-SA",
        visible: true,
        onClose: noop,
        durationMin: 15,
        mandatoryAfterMin: 120,
        nowMs: Date.UTC(2026, 11, 7, 12, 0, 0),
        onStart: noop,
        onEnd: noop,
      }),
    );
    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(AR_STRINGS.breakSheet.drivingHoursTwo);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2TransferSheet localization (#302, #1530)", () => {
  const enParcels: ReadonlyArray<MobileV2TransferParcel> = [
    { id: "1001", sku: "SKU-1", dest: "Route 8" },
    { id: "1002", sku: "SKU-2", dest: "Route 9" },
    { id: "1003", sku: "SKU-3", dest: "Route 10" },
  ];
  const arParcels: ReadonlyArray<MobileV2TransferParcel> = [
    { id: "1001", sku: "طرد-1", dest: "مسار الشمال" },
    { id: "1002", sku: "طرد-2", dest: "مسار الشرق" },
    { id: "1003", sku: "طرد-3", dest: "مسار الجنوب" },
  ];
  const enBays: ReadonlyArray<MobileV2TransferBay> = [{ id: "b", label: "Bay B" }];
  const arBays: ReadonlyArray<MobileV2TransferBay> = [{ id: "b", label: "الرصيف ب" }];

  test.each([
    ["en-SA", EN_STRINGS.transferSheet, "ltr", false, false, "2/3", "Transfer 2 parcels"],
    ["ar-SA", AR_STRINGS.transferSheet, "rtl", true, false, "٢/٣", "نقل طردين"],
    ["ar-AE", AR_STRINGS.transferSheet, "rtl", true, true, "2/3", "نقل طردين"],
  ] as const)(
    "renders inter-bay transfer sheet with localized copy, digits, and dual form in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedProgress, expectedCta) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2TransferSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          bayLabel: assertNoLatin ? "الرصيف أ" : "Bay A",
          parcels: assertNoLatin ? arParcels : enParcels,
          selectedIds: ["1001", "1002"],
          targetBays: assertNoLatin ? arBays : enBays,
          targetBayId: "b",
          onToggleParcel: noop,
          onSelectBay: noop,
          onConfirm: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.interBayTitle);
      expect(texts).toContain(copy.targetBayHeading);
      expect(texts).toContain(copy.eodReconcileHint);
      expect(texts).toContain(copy.confirmTransferA11y);
      expect(texts).toContain(expectedCta);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.parcelsSelectedHeadingFew, { progress: expectedProgress }, locale),
      );

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.transferSheet.interBayTitle);
        expect(texts).not.toContain(EN_STRINGS.transferSheet.targetBayHeading);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.transferSheet, false],
    ["ar-SA", AR_STRINGS.transferSheet, true],
    ["ar-AE", AR_STRINGS.transferSheet, true],
  ] as const)(
    "renders inter-hub transfer mode with bidi-isolated hub codes in %s",
    (locale, copy, isArabic) => {
      const hubs: ReadonlyArray<MobileV2TransferHub> = [
        {
          id: "ryd",
          name: isArabic ? "الرياض جنوب" : "Riyadh South",
          code: "HUB-RYD-02",
          etaLabel: isArabic ? "ساعتان" : "ETA 2h",
        },
      ];
      renderIn(
        locale,
        React.createElement(MobileV2TransferSheet, {
          theme,
          locale,
          mode: "inter-hub",
          visible: true,
          onClose: noop,
          bayLabel: "",
          parcels: [],
          selectedIds: [],
          targetBays: [],
          targetBayId: null,
          hubDestinations: hubs,
          selectedHubId: "ryd",
          onSelectHub: noop,
          onToggleParcel: noop,
          onSelectBay: noop,
          onConfirm: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      expect(texts).toContain(copy.interHubTitle);
      expect(texts).toContain(copy.interHubSubtitle);
      expect(texts).toContain(copy.openManifestCta);
      const expectedMeta = `${isolateFieldOpsValue("HUB-RYD-02", locale)} · ${isolateFieldOpsValue(
        hubs[0]!.etaLabel,
        locale,
      )}`;
      // #2143: the Latin hub code renders in its own monospace run, so match the line's full text.
      expect(screen.getByText((own, el) => own !== "" && el?.textContent === expectedMeta)).toBeTruthy();
      if (!isArabic) {
        expect(expectedMeta).not.toContain("\u2068");
      }
    },
  );
});

describe("MobileV2SupportSheet localization (#302, #1530)", () => {
  const enTopics: ReadonlyArray<MobileV2SupportTopic> = [
    { id: "app", label: "App crash", icon: "alert", severity: "high" },
    { id: "scan", label: "Scanner issue", icon: "scan", severity: "med" },
    { id: "wallet", label: "Wallet question", icon: "cash", severity: "low" },
  ];
  const arTopics: ReadonlyArray<MobileV2SupportTopic> = [
    { id: "app", label: "توقف التطبيق", icon: "alert", severity: "high" },
    { id: "scan", label: "مشكلة في الماسح", icon: "scan", severity: "med" },
    { id: "wallet", label: "استفسار المحفظة", icon: "cash", severity: "low" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.supportSheet, "ltr", false, false, "1"],
    ["ar-SA", AR_STRINGS.supportSheet, "rtl", true, false, "١"],
    ["ar-AE", AR_STRINGS.supportSheet, "rtl", true, true, "1"],
  ] as const)(
    "renders topic-picker support sheet with localized severities and copy in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedMin) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2SupportSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          topics: assertNoLatin ? arTopics : enTopics,
          selectedTopicId: "app",
          message: assertNoLatin ? "التطبيق لا يستجيب" : "App froze on scan",
          onSelectTopic: noop,
          onMessageChange: noop,
          onSubmit: noop,
          onCallSupport: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.topicTitle);
      expect(texts).toContain(copy.topicSubtitle);
      expect(texts).toContain(copy.severities.high);
      expect(texts).toContain(copy.severities.med);
      expect(texts).toContain(copy.severities.low);
      expect(texts).toContain(copy.describeIssueHeading);
      expect(texts).toContain(copy.describeIssuePlaceholder);
      expect(texts).toContain(copy.callCta);
      expect(texts).toContain(copy.callA11y);
      expect(texts).toContain(copy.sendToDispatchCta);
      expect(texts).toContain(copy.submitA11y);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.onlineReplyHint, { minutes: expectedMin }, locale),
      );

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain("high");
        expect(texts).not.toContain("med");
        expect(texts).not.toContain("low");
        expect(texts).not.toContain(EN_STRINGS.supportSheet.topicTitle);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS, false, false, "1"],
    ["ar-SA", AR_STRINGS, true, false, "١"],
    ["ar-AE", AR_STRINGS, true, true, "1"],
  ] as const)(
    "renders dispatch chat mode with localized title, subtitle, and composer in %s",
    (locale, strings, assertNoLatin, assertLatinDigits, expectedMin) => {
      const messages: ReadonlyArray<MobileV2SupportChatMessage> = [
        {
          id: "m1",
          author: "dispatch",
          text: assertNoLatin ? "أهلاً عمر، محطة المستشفى أولوية." : "Hi Omar, hospital stop is priority.",
          timeLabel: assertNoLatin ? (assertLatinDigits ? "9:07" : "٩:٠٧") : "9:07",
        },
      ];
      const replies = assertNoLatin ? ["سأتأخر قليلًا"] : ["Running late"];
      renderIn(
        locale,
        React.createElement(MobileV2SupportSheet, {
          theme,
          locale,
          mode: "chat",
          visible: true,
          onClose: noop,
          topics: [],
          selectedTopicId: null,
          message: "",
          chatMessages: messages,
          quickReplies: replies,
          onSelectTopic: noop,
          onMessageChange: noop,
          onSubmit: noop,
          onCallSupport: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(texts).toContain(strings.supportSheet.chatTitle);
      expect(texts).toContain(
        formatFieldOpsTemplate(
          strings.supportSheet.chatSubtitle,
          { minutes: expectedMin },
          locale,
        ),
      );
      expect(texts).toContain(strings.supportSheet.chatInputPlaceholder);
      expect(texts).toContain(strings.actionAccessibility.sendMessage);
      expect(texts).toContain(
        formatFieldOpsTemplate(
          strings.supportSheet.quickReplyA11y,
          { reply: replies[0]! },
          locale,
        ),
      );

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.supportSheet.chatTitle);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );
});

describe("MobileV2RescheduleSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.rescheduleSheet, "ltr", false],
    ["ar-SA", AR_STRINGS.rescheduleSheet, "rtl", true],
    ["ar-AE", AR_STRINGS.rescheduleSheet, "rtl", true],
  ] as const)(
    "renders windows, fit chips, readback confirmation, and note field in %s",
    (locale, copy, dir, assertNoLatin) => {
      const windows: ReadonlyArray<MobileV2RescheduleWindow> = [
        {
          id: "w1",
          label: assertNoLatin ? "غدًا · صباحًا" : "Tomorrow · Morning",
          startIso: "2026-12-08T09:00:00Z",
          endIso: "2026-12-08T12:00:00Z",
          fit: "good",
        },
        {
          id: "w2",
          label: assertNoLatin ? "غدًا · مساءً" : "Tomorrow · Evening",
          startIso: "2026-12-08T14:00:00Z",
          endIso: "2026-12-08T17:00:00Z",
          fit: "ok",
        },
        {
          id: "w3",
          label: assertNoLatin ? "بعد غد" : "Day after",
          startIso: "2026-12-09T09:00:00Z",
          endIso: "2026-12-09T12:00:00Z",
          fit: "poor",
        },
      ];

      const view = renderIn(
        locale,
        React.createElement(MobileV2RescheduleSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          stopRef: assertNoLatin ? "محطة-104" : "STOP-104",
          currentWindow: assertNoLatin ? "اليوم" : "Today",
          suggestedWindows: windows,
          selectedWindowId: "w1",
          noteText: "",
          latestReschedule: {
            decisionLogId: "dec-1",
            state: "rescheduled",
            windowLabel: assertNoLatin ? "غدًا" : "Tomorrow",
            note: null,
            submittedAt: "2026-12-07T12:00:00Z",
          },
          onSelectWindow: noop,
          onNoteChange: noop,
          onConfirm: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.title);
      expect(texts).toContain(copy.confirmWindowA11y);
      expect(texts).toContain(copy.confirmWindowCta);
      expect(texts).toContain(copy.confirmedHeading);
      expect(texts).toContain(copy.requestRecorded);
      expect(texts).toContain(copy.fit.good);
      expect(texts).toContain(copy.fit.ok);
      expect(texts).toContain(copy.fit.poor);
      expect(texts).toContain(copy.noteHeading);
      expect(texts).toContain(copy.notePlaceholder);
      expect(texts).toContain(
        formatFieldOpsTemplate(
          copy.confirmedWindowSummary,
          { window: assertNoLatin ? "غدًا" : "Tomorrow", state: copy.states.rescheduled },
          locale,
        ),
      );

      const isoEl = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).find(
        (el) => el.textContent === "2026-12-08T09:00:00Z → 2026-12-08T12:00:00Z",
      );
      expect(isoEl).toBeDefined();

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.rescheduleSheet.title);
        expect(texts).not.toContain(EN_STRINGS.rescheduleSheet.fit.good);
        expect(texts).not.toContain(EN_STRINGS.rescheduleSheet.confirmedHeading);
        expect(texts).not.toContain(EN_STRINGS.rescheduleSheet.noteHeading);
      }
    },
  );

  test("renders localized empty windows message in Arabic with zero English leakage", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2RescheduleSheet, {
        theme,
        locale: "ar-SA",
        visible: true,
        onClose: noop,
        stopRef: "محطة-104",
        currentWindow: "اليوم",
        suggestedWindows: [],
        selectedWindowId: null,
        noteText: "",
        onSelectWindow: noop,
        onNoteChange: noop,
        onConfirm: noop,
      }),
    );

    const texts = collectVisibleAndAccessibleText();
    expect(texts).toContain(AR_STRINGS.rescheduleSheet.noWindowsAvailable);
    expect(texts).toContain(AR_STRINGS.rescheduleSheet.pickWindowCta);
    expect(untranslatedLatin()).toEqual([]);
  });
});

describe("MobileV2ReceiveSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.receiveSheet, "ltr", false, false, "4", "12", "3", "2", "137"],
    ["ar-SA", AR_STRINGS.receiveSheet, "rtl", true, false, "٤", "١٢", "٣", "٢", "١٣٧"],
    ["ar-AE", AR_STRINGS.receiveSheet, "rtl", true, true, "4", "12", "3", "2", "137"],
  ] as const)(
    "renders receive sheet with localized subtitle, LTR fraction digits, and reconciliation chips in %s",
    (
      locale,
      copy,
      dir,
      assertNoLatin,
      assertLatinDigits,
      expectedScanned,
      expectedTotal,
      expectedMissing,
      expectedSurplus,
      expectedVerified,
    ) => {
      const supplier = assertNoLatin ? "بيان-7740" : "WB-RYD-7740";
      const view = renderIn(
        locale,
        React.createElement(MobileV2ReceiveSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          supplier,
          onSupplierChange: noop,
          expectedCount: 12,
          scannedCount: 4,
          onScanParcel: noop,
          onConfirm: noop,
          missingCount: 3,
          surplusCount: 2,
          verifiedCount: 137,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.title);
      expect(texts).toContain(
        resolveMobileV2ReceiveSubtitle({ manifestId: supplier, locale }),
      );
      expect(texts).toContain(copy.closeManifestA11y);
      expect(texts).toContain(copy.closeManifestCta);
      expect(texts).toContain(copy.supplierLabel);
      expect(texts).toContain(copy.supplierA11y);
      expect(texts).toContain(copy.scannedLabel);
      expect(texts).toContain(copy.scanNextParcelCta);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.missingChipFew, { count: expectedMissing }, locale),
      );
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.surplusChipTwo, { count: expectedSurplus }, locale),
      );
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.verifiedChipMany, { count: expectedVerified }, locale),
      );

      const fractionEl = Array.from(view.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).find(
        (el) => el.textContent === `${expectedScanned} / ${expectedTotal}`,
      );
      expect(fractionEl).toBeDefined();

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.receiveSheet.title);
        expect(texts).not.toContain(EN_STRINGS.receiveSheet.scanNextParcelCta);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );
});

describe("MobileV2ReassignSheet localization (#302, #1530)", () => {
  test.each([
    ["en-SA", EN_STRINGS.reassignSheet, "ltr", false, false, "1.4", "5", "4 stops", "0 stops"],
    ["ar-SA", AR_STRINGS.reassignSheet, "rtl", true, false, "١٫٤", "٥", "⁨٤⁩ محطات", "لا توجد محطات"],
    ["ar-AE", AR_STRINGS.reassignSheet, "rtl", true, true, "1.4", "5", "⁨4⁩ محطات", "لا توجد محطات"],
  ] as const)(
    "renders reassign sheet with localized candidates, decimal distance, capacity plurals, and ETA in %s",
    (
      locale,
      copy,
      dir,
      assertNoLatin,
      assertLatinDigits,
      expectedDist,
      expectedEta,
      expectedFewCap,
      expectedZeroCap,
    ) => {
      const candidates: ReadonlyArray<MobileV2ReassignCandidate> = [
        {
          id: assertNoLatin ? "سائق-1" : "DRV-1",
          name: assertNoLatin ? "عمر السعدي" : "Omar Al-Saadi",
          code: null,
          etaMin: 5,
          capacityLeft: 4,
          distanceKm: 1.4,
        },
        {
          id: assertNoLatin ? "سائق-2" : "DRV-2",
          name: assertNoLatin ? "خالد الحربي" : "Khalid Al-Harbi",
          code: null,
          etaMin: 8,
          capacityLeft: 0,
          distanceKm: 2.0,
        },
        {
          id: assertNoLatin ? "سائق-3" : "DRV-3",
          name: assertNoLatin ? "فهد العتيبي" : "Fahad Al-Otaibi",
          code: null,
          etaMin: 3,
          capacityLeft: 2,
          distanceKm: 0.9,
        },
      ];
      const stopRef = assertNoLatin ? "محطة-204" : "MX-204";
      const view = renderIn(
        locale,
        React.createElement(MobileV2ReassignSheet, {
          theme,
          locale,
          visible: true,
          onClose: noop,
          stopRef,
          candidates,
          selectedDriverId: candidates[0]!.id,
          reasonText: "",
          onSelectDriver: noop,
          onReasonChange: noop,
          onConfirm: noop,
        }),
      );

      const texts = collectVisibleAndAccessibleText();
      const joined = texts.join(" ");
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      expect(texts).toContain(copy.title);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.defaultSubtitle, { stopRef }, locale),
      );
      expect(texts).toContain(copy.submitA11y);
      expect(texts).toContain(copy.submitCta);
      expect(texts).toContain(copy.reasonHeading);
      expect(texts).toContain(copy.reasonPlaceholder);
      expect(texts).toContain(copy.dispatchApprovalHint);
      expect(texts).toContain(
        formatFieldOpsTemplate(copy.etaChip, { minutes: expectedEta }, locale),
      );
      expect(joined).toContain(expectedDist);
      expect(joined).toContain(expectedFewCap);
      expect(joined).toContain(expectedZeroCap);
      if (assertNoLatin) {
        expect(joined).toContain(AR_STRINGS.reassignSheet.capacityTwo);
        expect(untranslatedLatin()).toEqual([]);
        expect(texts).not.toContain(EN_STRINGS.reassignSheet.title);
        expect(texts).not.toContain(EN_STRINGS.reassignSheet.submitCta);
        expect(texts).not.toContain(EN_STRINGS.reassignSheet.reasonHeading);
      }
      if (assertLatinDigits) {
        expect(joined).not.toMatch(/[\u0660-\u0669]/);
      }
    },
  );
});
