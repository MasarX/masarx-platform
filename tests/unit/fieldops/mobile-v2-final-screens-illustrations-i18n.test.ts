/** @jest-environment jsdom */
// #302: Final FieldOps V2 screens (Inbox, Pre-shift Checklist, Role Select),
// runtime blocker (copy helper + screen), Skeleton, and all 5 illustrations
// localize all visible text, counts/percentages, timestamps, and accessible
// labels in EN (en-SA), ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin
// digits + RTL) with zero English leakage in Arabic and bidi isolation / LTR
// pinning for mixed-direction IDs.
import * as React from "react";
import { Animated } from "react-native";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  Skeleton,
  SkeletonCard,
  SkeletonLines,
  SkeletonList,
  type SkeletonVariant,
} from "../../../apps/fieldops/src/components/Skeleton";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  IllustrationDayComplete,
  IllustrationEmptyTasks,
  IllustrationLocationDenied,
  IllustrationOffline,
  IllustrationOutboxClear,
} from "../../../apps/fieldops/src/illustrations";
import { formatClockTime } from "../../../apps/fieldops/src/mobile-outbox-aging";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { ThemeProvider } from "../../../apps/fieldops/src/mobile-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  MobileV2InboxScreen,
  type MobileV2InboxChatMessage,
  type MobileV2InboxChatQuickReply,
  type MobileV2InboxNotification,
} from "../../../apps/fieldops/src/mobile-v2-inbox-screen";
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2PreShiftChecklistScreen,
  type MobileV2ChecklistItem,
} from "../../../apps/fieldops/src/mobile-v2-pre-shift-checklist-screen";
import {
  MobileV2RoleSelectScreen,
  type MobileV2RoleOption,
} from "../../../apps/fieldops/src/mobile-v2-role-select-screen";
import { MobileV2RuntimeBlockerScreen } from "../../../apps/fieldops/src/mobile-v2-runtime-blocker";
import {
  resolveMobileV2RuntimeBlockerCopy,
  type MobileV2RuntimeBlockerKind,
} from "../../../apps/fieldops/src/mobile-v2-runtime-blocker-copy";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// App modules must share the renderer's React instance.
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
const shellTokens = getTokensForTheme("light", "web");
const ARABIC_INDIC = /[٠-٩]/;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(
      ThemeProvider,
      {
        value: {
          tokens: shellTokens,
          appliedTheme: "light",
          mode: "light",
          setMode: () => undefined,
        },
      },
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: {
          ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
          locale: locale as MobileV2LocaleCode,
          direction: resolveDirectionForLocale(resolveLocaleCode(locale)),
        },
        children: child,
      }),
    ),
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

function flattenStrings(value: Record<string, unknown>, prefix = ""): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string") {
      out.push([path, child]);
    } else if (child && typeof child === "object" && !Array.isArray(child)) {
      out.push(...flattenStrings(child as Record<string, unknown>, path));
    }
  }
  return out;
}

beforeEach(() => {
  jest.spyOn(Animated, "loop").mockReturnValue({
    start: jest.fn(),
    stop: jest.fn(),
    reset: jest.fn(),
  });
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for final V2 screens, blocker, Skeleton, and illustrations (#302)", () => {
  test.each([
    "checklistScreen",
    "illustrations",
    "inboxScreen",
    "roleSelectScreen",
    "runtimeBlocker",
    "skeleton",
  ] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s with zero Latin leakage in Arabic",
    (section) => {
      const enEntries = new Map(flattenStrings(EN_STRINGS[section] as unknown as Record<string, unknown>));
      const arEntries = new Map(flattenStrings(AR_STRINGS[section] as unknown as Record<string, unknown>));
      expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
      for (const [key, arValue] of arEntries) {
        const enValue = enEntries.get(key) ?? "";
        expect(arValue.trim().length).toBeGreaterThan(0);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
        expect(arValue).not.toMatch(/\?{2,}/);
        expect(key.length).toBeGreaterThan(0);
      }
    },
  );
});

describe("MobileV2InboxScreen localization (#302)", () => {
  const fixedNow = Date.parse("2026-05-17T12:00:00Z");
  const enNotifs: ReadonlyArray<MobileV2InboxNotification> = [
    {
      id: "n1",
      category: "sla",
      title: "Stop SLA warning",
      body: "Deliver within the promised window.",
      atMs: Date.parse("2026-05-17T11:55:00Z"),
      read: false,
    },
    {
      id: "n2",
      category: "route",
      title: "Route updated",
      body: "One stop added near hub.",
      atMs: Date.parse("2026-05-17T11:40:00Z"),
      read: true,
    },
  ];
  const arNotifs: ReadonlyArray<MobileV2InboxNotification> = [
    {
      id: "n1",
      category: "sla",
      title: "تنبيه مهلة التسليم",
      body: "سلّم الشحنة ضمن الفترة المحددة.",
      atMs: Date.parse("2026-05-17T11:55:00Z"),
      read: false,
    },
    {
      id: "n2",
      category: "route",
      title: "تم تحديث المسار",
      body: "أُضيفت محطة جديدة بالقرب من المركز.",
      atMs: Date.parse("2026-05-17T11:40:00Z"),
      read: true,
    },
  ];
  const enChat: ReadonlyArray<MobileV2InboxChatMessage> = [
    {
      id: "m1",
      who: "dispatch",
      atMs: Date.parse("2026-05-17T09:15:00Z"),
      body: "Proceed to bay two.",
      pending: false,
    },
    {
      id: "m2",
      who: "me",
      atMs: Date.parse("2026-05-17T09:18:00Z"),
      body: "On my way.",
      pending: true,
    },
  ];
  const arChat: ReadonlyArray<MobileV2InboxChatMessage> = [
    {
      id: "m1",
      who: "dispatch",
      atMs: Date.parse("2026-05-17T09:15:00Z"),
      body: "توجّه إلى الرصيف الثاني.",
      pending: false,
    },
    {
      id: "m2",
      who: "me",
      atMs: Date.parse("2026-05-17T09:18:00Z"),
      body: "في طريقي الآن.",
      pending: true,
    },
  ];
  const enQuickReplies: ReadonlyArray<MobileV2InboxChatQuickReply> = [
    { id: "qr1", label: "Arrived" },
  ];
  const arQuickReplies: ReadonlyArray<MobileV2InboxChatQuickReply> = [
    { id: "qr1", label: "وصلت" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.inboxScreen, "ltr", false, false, "1"],
    ["ar-SA", AR_STRINGS.inboxScreen, "rtl", true, false, "١"],
    ["ar-AE", AR_STRINGS.inboxScreen, "rtl", true, true, "1"],
  ] as const)(
    "localizes tabs, unread labels, chat status, queued timestamps, quick replies, and empty states in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedMinuteDigit) => {
      jest.spyOn(Date, "now").mockReturnValue(fixedNow);
      const notifs = assertNoLatin ? arNotifs : enNotifs;
      const chat = assertNoLatin ? arChat : enChat;
      const quickReplies = assertNoLatin ? arQuickReplies : enQuickReplies;

      // 1. Notifications tab (explicit locale prop)
      const notifView = renderIn(
        locale,
        React.createElement(MobileV2InboxScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          activeTab: "notif",
          notifications: notifs,
          chat,
          chatOnline: true,
          chatQuickReplies: quickReplies,
        }),
      );
      const notifText = collectVisibleAndAccessibleText();
      expect(notifText).toContain(copy.tabs.notif);
      expect(notifText).toContain(copy.tabs.chat);
      expect(notifText).toContain(copy.tabs.broadcast);
      expect(notifText).toContain(
        formatFieldOpsTemplate(copy.unreadNotificationA11y, { title: notifs[0]!.title }, locale),
      );
      expect(notifText).toContain(notifs[1]!.title);
      expect(notifView.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      if (assertLatinDigits) {
        expect(notifText.join(" ")).not.toMatch(ARABIC_INDIC);
      }
      notifView.unmount();

      // 2. Chat tab online (context locale fallback without explicit locale prop)
      const chatView = renderIn(
        locale,
        React.createElement(MobileV2InboxScreen, {
          theme,
          timeZone: "Asia/Riyadh",
          activeTab: "chat",
          notifications: notifs,
          chat,
          chatOnline: true,
          chatQuickReplies: quickReplies,
        }),
      );
      const chatText = collectVisibleAndAccessibleText();
      const expectedOnline = formatFieldOpsTemplate(
        copy.onlineStatus,
        { minutes: expectedMinuteDigit },
        locale,
      );
      const expectedQueuedTime = formatFieldOpsTemplate(
        copy.chatTimeQueued,
        { time: formatClockTime(chat[1]!.atMs, locale, "Asia/Riyadh") },
        locale,
      );
      const expectedQuickReplyA11y = formatFieldOpsTemplate(
        copy.quickReplyA11y,
        { label: quickReplies[0]!.label },
        locale,
      );
      expect(chatText).toContain(expectedOnline);
      expect(chatText).toContain(expectedQueuedTime);
      expect(chatText).toContain(expectedQuickReplyA11y);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      if (assertLatinDigits) {
        expect(chatText.join(" ")).not.toMatch(ARABIC_INDIC);
      } else if (assertNoLatin) {
        expect(chatText.join(" ")).toMatch(ARABIC_INDIC);
      }
      chatView.unmount();

      // 3. Chat tab offline + empty chat
      const offlineView = renderIn(
        locale,
        React.createElement(MobileV2InboxScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          activeTab: "chat",
          notifications: [],
          chat: [],
          chatOnline: false,
          chatQuickReplies: [],
        }),
      );
      const offlineText = collectVisibleAndAccessibleText();
      expect(offlineText).toContain(copy.offlineStatus);
      expect(offlineText).toContain(copy.emptyChat);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      offlineView.unmount();

      // 4. Empty broadcasts + empty notifications tabs
      const emptyBroadcastView = renderIn(
        locale,
        React.createElement(MobileV2InboxScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          activeTab: "broadcast",
          notifications: [],
          chat: [],
          chatOnline: true,
          chatQuickReplies: [],
        }),
      );
      expect(collectVisibleAndAccessibleText()).toContain(copy.emptyBroadcasts);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      emptyBroadcastView.unmount();

      const emptyNotifView = renderIn(
        locale,
        React.createElement(MobileV2InboxScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          activeTab: "notif",
          notifications: [],
          chat: [],
          chatOnline: true,
          chatQuickReplies: [],
        }),
      );
      expect(collectVisibleAndAccessibleText()).toContain(copy.emptyNotifications);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      emptyNotifView.unmount();
    },
  );
});

describe("Runtime blocker copy helper and screen localization (#302)", () => {
  const kinds: ReadonlyArray<MobileV2RuntimeBlockerKind> = [
    "configuration",
    "clientCredential",
    "mobileV2Unavailable",
  ];

  test("defaults to English when locale is omitted", () => {
    const copy = resolveMobileV2RuntimeBlockerCopy({ kind: "configuration", appName: "  " });
    expect(copy).toEqual({
      title: EN_STRINGS.runtimeBlocker.defaultAppName,
      heading: EN_STRINGS.runtimeBlocker.configurationHeading,
      message: EN_STRINGS.runtimeBlocker.configurationMessage,
      actionLabel: EN_STRINGS.runtimeBlocker.configurationAction,
    });
  });

  test.each([
    ["en-SA", EN_STRINGS.runtimeBlocker, "ltr", false],
    ["ar-SA", AR_STRINGS.runtimeBlocker, "rtl", true],
    ["ar-AE", AR_STRINGS.runtimeBlocker, "rtl", true],
  ] as const)(
    "resolves all runtime blocker kinds and renders idle + retrying states in %s",
    (locale, catalog, dir, assertNoLatin) => {
      for (const kind of kinds) {
        const resolved = resolveMobileV2RuntimeBlockerCopy({ kind, appName: "  ", locale });
        expect(resolved.title).toBe(catalog.defaultAppName);
        if (assertNoLatin) {
          expect(Object.values(resolved).join(" ")).not.toMatch(/[A-Za-z]{2,}/);
        }

        const idleView = renderIn(
          locale,
          React.createElement(MobileV2RuntimeBlockerScreen, {
            kind,
            onRetry: jest.fn(),
          }),
        );
        const idleText = collectVisibleAndAccessibleText();
        expect(idleText).toContain(resolved.title);
        expect(idleText).toContain(resolved.heading);
        expect(idleText).toContain(resolved.message);
        expect(idleText).toContain(resolved.actionLabel);
        expect(idleView.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        }
        idleView.unmount();

        const retryingView = renderIn(
          locale,
          React.createElement(MobileV2RuntimeBlockerScreen, {
            kind,
            locale,
            retrying: true,
            onRetry: jest.fn(),
          }),
        );
        const retryingText = collectVisibleAndAccessibleText();
        expect(retryingText).toContain(catalog.checking);
        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        }
        retryingView.unmount();
      }
    },
  );
});

describe("MobileV2PreShiftChecklistScreen localization (#302)", () => {
  const enItems: ReadonlyArray<MobileV2ChecklistItem> = [
    { id: "brakes", label: "Brakes", sub: "Pedal firm" },
    { id: "lights", label: "Lights", sub: "Headlamps clear" },
  ];
  const arItems: ReadonlyArray<MobileV2ChecklistItem> = [
    { id: "brakes", label: "المكابح", sub: "استجابة ثابتة" },
    { id: "lights", label: "المصابيح", sub: "إضاءة واضحة" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.checklistScreen, "ltr", false, false, "80"],
    ["ar-SA", AR_STRINGS.checklistScreen, "rtl", true, false, "٨٠"],
    ["ar-AE", AR_STRINGS.checklistScreen, "rtl", true, true, "80"],
  ] as const)(
    "localizes checklist labels, percentage callout, and incomplete/ready CTA in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedPercent) => {
      const items = assertNoLatin ? arItems : enItems;
      const expectedWhyBody = formatFieldOpsTemplate(
        copy.whyBody,
        { percent: formatMobileV2Number(80, locale) },
        locale,
      );
      expect(expectedWhyBody).toContain(expectedPercent);

      // Incomplete state (context fallback)
      const incompleteView = renderIn(
        locale,
        React.createElement(MobileV2PreShiftChecklistScreen, {
          theme,
          items,
          checkedIds: ["brakes"],
          onToggle: jest.fn(),
          onConfirm: jest.fn(),
        }),
      );
      const incompleteText = collectVisibleAndAccessibleText();
      expect(incompleteText).toContain(copy.whyTitle);
      expect(incompleteText).toContain(expectedWhyBody);
      expect(incompleteText).toContain(copy.incompleteCta);
      expect(incompleteText).toContain(copy.incompleteA11y);
      expect(incompleteText).toContain(
        formatFieldOpsTemplate(copy.itemA11y, { label: items[0]!.label, sub: items[0]!.sub }, locale),
      );
      expect(incompleteView.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      if (assertLatinDigits) {
        expect(incompleteText.join(" ")).not.toMatch(ARABIC_INDIC);
      } else if (assertNoLatin) {
        expect(incompleteText.join(" ")).toMatch(ARABIC_INDIC);
      }
      incompleteView.unmount();

      // Complete state (explicit locale prop)
      const readyView = renderIn(
        locale,
        React.createElement(MobileV2PreShiftChecklistScreen, {
          theme,
          locale,
          items,
          checkedIds: ["brakes", "lights"],
          onToggle: jest.fn(),
          onConfirm: jest.fn(),
        }),
      );
      const readyText = collectVisibleAndAccessibleText();
      expect(readyText).toContain(copy.confirmCta);
      expect(readyText).toContain(copy.confirmA11y);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      readyView.unmount();
    },
  );
});

describe("MobileV2RoleSelectScreen localization (#302)", () => {
  const enRoles: ReadonlyArray<MobileV2RoleOption> = [
    { id: "driver", icon: "truck", title: "Driver", sub: "Last-mile delivery" },
    { id: "loader", icon: "box", title: "Loader", sub: "Bay staging and sorting" },
  ];
  const arRoles: ReadonlyArray<MobileV2RoleOption> = [
    { id: "driver", icon: "truck", title: "سائق", sub: "توصيل الميل الأخير" },
    { id: "loader", icon: "box", title: "عامل تحميل", sub: "فرز وتجهيز الأرصفة" },
  ];

  test.each([
    ["en-SA", EN_STRINGS.roleSelectScreen, "ltr", false],
    ["ar-SA", AR_STRINGS.roleSelectScreen, "rtl", true],
    ["ar-AE", AR_STRINGS.roleSelectScreen, "rtl", true],
  ] as const)(
    "localizes single/multi-role headings, selected chip, CTA, and bidi-isolated footer in %s",
    (locale, copy, dir, assertNoLatin) => {
      const roles = assertNoLatin ? arRoles : enRoles;
      const displayName = assertNoLatin ? "طارق الحربي" : "Tariq Alharbi";
      const employeeId = "1042";

      // Multi-role view (context locale fallback)
      const multiView = renderIn(
        locale,
        React.createElement(MobileV2RoleSelectScreen, {
          theme,
          availableRoles: roles,
          selectedRoleId: "driver",
          employeeId,
          displayName,
          onSelect: jest.fn(),
          onStart: jest.fn(),
        }),
      );
      const multiText = collectVisibleAndAccessibleText();
      const expectedCta = formatFieldOpsTemplate(copy.startShiftAs, { role: roles[0]!.title }, locale);
      expect(multiText).toContain(copy.headingMulti);
      expect(multiText).toContain(copy.subtitleMulti);
      expect(multiText).toContain(copy.selected);
      expect(multiText).toContain(expectedCta);
      expect(multiText).toContain(
        formatFieldOpsTemplate(copy.roleOptionA11y, { title: roles[0]!.title, sub: roles[0]!.sub }, locale),
      );
      expect(multiText.join(" ")).toContain(copy.signedInAsPrefix);
      expect(multiText.join(" ")).toContain(isolateFieldOpsValue(displayName, locale));
      const ltrNodes = Array.from(multiView.container.querySelectorAll('[dir="ltr"]:not([lang])')).map(
        (el) => el.textContent,
      );
      expect(ltrNodes).toContain(employeeId);
      expect(multiView.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      multiView.unmount();

      // Single-role view (explicit locale prop)
      const singleView = renderIn(
        locale,
        React.createElement(MobileV2RoleSelectScreen, {
          theme,
          locale,
          availableRoles: [roles[0]!],
          selectedRoleId: "driver",
          employeeId,
          displayName,
          onSelect: jest.fn(),
          onStart: jest.fn(),
        }),
      );
      const singleText = collectVisibleAndAccessibleText();
      expect(singleText).toContain(copy.headingSingle);
      expect(singleText).toContain(copy.subtitleSingle);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      singleView.unmount();

      // Empty roles fallback CTA
      const emptyView = renderIn(
        locale,
        React.createElement(MobileV2RoleSelectScreen, {
          theme,
          locale,
          availableRoles: [],
          selectedRoleId: null,
          employeeId,
          displayName,
          onSelect: jest.fn(),
          onStart: jest.fn(),
        }),
      );
      expect(collectVisibleAndAccessibleText()).toContain(copy.startShift);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      emptyView.unmount();
    },
  );
});

describe("Skeleton and Illustration accessibility label localization (#302)", () => {
  const skeletonVariants: ReadonlyArray<SkeletonVariant> = [
    "pill",
    "task-card",
    "outbox-row",
    "stop-card",
    "chip",
    "banner",
  ];

  test.each([
    ["en-SA", EN_STRINGS.skeleton.loadingLabel, false],
    ["ar-SA", AR_STRINGS.skeleton.loadingLabel, true],
    ["ar-AE", AR_STRINGS.skeleton.loadingLabel, true],
  ] as const)(
    "localizes Skeleton variants and composite helpers via context and explicit locale in %s",
    (locale, expectedLabel, assertNoLatin) => {
      for (const variant of skeletonVariants) {
        const view = renderIn(
          locale,
          React.createElement(Skeleton, { variant, testID: `sk-${variant}` }),
        );
        expect(view.getByTestId(`sk-${variant}`).getAttribute("aria-label")).toBe(expectedLabel);
        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        }
        view.unmount();
      }

      const compositeView = renderIn(
        "en-SA",
        React.createElement(
          React.Fragment,
          null,
          React.createElement(SkeletonLines, { lines: 2, locale, testID: "sk-lines" }),
          React.createElement(SkeletonCard, { locale, testID: "sk-card" }),
          React.createElement(SkeletonList, { rows: 1, locale, testID: "sk-list" }),
        ),
      );
      expect(compositeView.getByTestId("sk-lines-0").getAttribute("aria-label")).toBe(expectedLabel);
      expect(compositeView.getByTestId("sk-card-title").getAttribute("aria-label")).toBe(expectedLabel);
      expect(compositeView.getByTestId("sk-list-card-0-title").getAttribute("aria-label")).toBe(expectedLabel);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
      compositeView.unmount();
    },
  );

  const illustrationCases = [
    ["IllustrationDayComplete", IllustrationDayComplete, "day-complete-illustration", "dayComplete"],
    ["IllustrationEmptyTasks", IllustrationEmptyTasks, "empty-tasks-illustration", "emptyTasks"],
    ["IllustrationLocationDenied", IllustrationLocationDenied, "location-denied-illustration", "locationDenied"],
    ["IllustrationOffline", IllustrationOffline, "offline-illustration", "offline"],
    ["IllustrationOutboxClear", IllustrationOutboxClear, "outbox-clear-illustration", "outboxClear"],
  ] as const;

  test.each([
    ["en-SA", EN_STRINGS.illustrations, false],
    ["ar-SA", AR_STRINGS.illustrations, true],
    ["ar-AE", AR_STRINGS.illustrations, true],
  ] as const)(
    "localizes all 5 illustration accessible labels via context and explicit locale in %s",
    (locale, copy, assertNoLatin) => {
      for (const [, IllustrationComponent, testID, key] of illustrationCases) {
        // Context fallback
        const ctxView = renderIn(locale, React.createElement(IllustrationComponent, { size: 96 }));
        expect(ctxView.getByTestId(testID).getAttribute("aria-label")).toBe(copy[key]);
        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        }
        ctxView.unmount();

        // Explicit locale override
        const explicitView = renderIn(
          "en-SA",
          React.createElement(IllustrationComponent, { size: 96, locale }),
        );
        expect(explicitView.getByTestId(testID).getAttribute("aria-label")).toBe(copy[key]);
        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        }
        explicitView.unmount();
      }
    },
  );
});
