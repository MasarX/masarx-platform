/** @jest-environment jsdom */
// #302: FieldOps V2 Settlements, Hold Queue, and Cleaning screens localize all
// visible copy, pluralized counts, timestamps, currency amounts, and accessible
// names in EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin digits + RTL)
// with zero English leakage in Arabic and bidi isolation for mixed-direction IDs.
import * as React from "react";
import { AccessibilityInfo } from "react-native";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  isolateFieldOpsValue,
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
  MobileV2CleaningScreen,
  type MobileV2CleaningItem,
} from "../../../apps/fieldops/src/mobile-v2-cleaning-screen";
import {
  MobileV2HoldQueueScreen,
  type MobileV2HoldDecisionSummary,
  type MobileV2HoldItem,
} from "../../../apps/fieldops/src/mobile-v2-hold-queue-screen";
import {
  EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
  MobileV2SettlementsScreen,
  type MobileV2SettlementLedgerEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-settlements-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const mockRequestCameraPermission = jest.fn();
const mockUseCameraPermissions = jest.fn();

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => {
    const mockReact = jest.requireActual<typeof import("react")>("react");
    const CameraView = mockReact.forwardRef((_props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) => {
      mockReact.useImperativeHandle(ref, () => ({
        takePictureAsync: async () => ({ base64: "AAAA" }),
      }));
      return null;
    });
    return {
      CameraView,
      useCameraPermissions: () => mockUseCameraPermissions(),
    };
  },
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
  mockRequestCameraPermission.mockReset().mockResolvedValue({ granted: true });
  mockUseCameraPermissions.mockReset().mockReturnValue([{ granted: true }, mockRequestCameraPermission]);
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for Settlements, Hold Queue, and Cleaning (#302)", () => {
  test.each(["holdQueueScreen", "cleaningScreen"] as const)(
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
      }
    },
  );

  test("EN and AR settlements screen keys match with identical placeholders and zero Latin leakage in Arabic", () => {
    const settlementKeys = [
      "expectedLabel",
      "collectedLabel",
      "remittedLabel",
      "varianceLabel",
      "updateConfirmed",
      "statusBatchesZero",
      "statusBatchesOne",
      "statusBatchesTwo",
      "statusBatchesFew",
      "statusBatchesMany",
      "statusBatchesOther",
      "refresh",
      "refreshStatusA11y",
      "lastResolved",
      "updatePending",
      "batchesHeading",
      "emptyTitle",
      "emptyBody",
      "batchMeta",
      "batchUpdated",
      "kinds",
      "scopeTypes",
    ] as const;

    const enSubset = Object.fromEntries(settlementKeys.map((key) => [key, EN_STRINGS.settlements[key]]));
    const arSubset = Object.fromEntries(settlementKeys.map((key) => [key, AR_STRINGS.settlements[key]]));
    const enEntries = new Map(flattenStrings(enSubset));
    const arEntries = new Map(flattenStrings(arSubset));

    expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
    for (const [key, arValue] of arEntries) {
      const enValue = enEntries.get(key) ?? "";
      expect(arValue.trim().length).toBeGreaterThan(0);
      const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
      const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
      expect(arPlaceholders).toEqual(enPlaceholders);
      expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});

describe("MobileV2SettlementsScreen localization (#302)", () => {
  const buildEnvelope = (arabic: boolean): MobileV2SettlementLedgerEnvelope => ({
    settlements: [
      {
        id: "100120023003",
        title: arabic ? "تسوية وردية السائق" : "Driver shift settlement",
        kind: "cod",
        scopeType: "driver_shift",
        status: "posted",
        expectedAmount: 1250,
        collectedAmount: 1240,
        remittedAmount: 1240,
        varianceAmount: -10,
        currency: "AED",
        windowLabel: arabic ? "اليوم" : "Today",
        updatedAt: "2026-05-29T08:15:00.000Z",
      },
      {
        id: "400450056006",
        title: arabic ? "تسوية مستحقات إضافية" : "Extra payout batch",
        kind: "payout",
        scopeType: "route",
        status: "locked",
        expectedAmount: 300,
        collectedAmount: 300,
        remittedAmount: 300,
        varianceAmount: 0,
        currency: "AED",
        windowLabel: arabic ? "الأمس" : "Yesterday",
        updatedAt: null,
      },
    ],
    summary: {
      count: 2,
      expectedAmount: 1550,
      collectedAmount: 1540,
      remittedAmount: 1540,
      varianceAmount: -10,
      currency: "AED",
    },
    readback: {
      source: "resolve_fieldops_settlements_v1",
      count: 2,
      resolvedAt: "2026-05-29T09:30:00.000Z",
    },
  });

  test.each([
    ["en-SA", EN_STRINGS.settlements, "ltr", false, false, "1,550", "2"],
    ["ar-SA", AR_STRINGS.settlements, "rtl", true, false, "١٬٥٥٠", "٢"],
    ["ar-AE", AR_STRINGS.settlements, "rtl", true, true, "1,550", "2"],
  ] as const)(
    "renders populated settlements with localized labels, plural counts, dates, currency, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedTotalDigits, expectedCountDigits) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2SettlementsScreen, {
          theme,
          locale,
          timeZone: "Asia/Riyadh",
          data: buildEnvelope(assertNoLatin),
          onRefresh: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.expectedLabel);
      expect(joined).toContain(copy.collectedLabel);
      expect(joined).toContain(copy.remittedLabel);
      expect(joined).toContain(copy.varianceLabel);
      expect(joined).toContain(copy.updateConfirmed);
      expect(joined).toContain(copy.refresh);
      expect(joined).toContain(copy.refreshStatusA11y);
      expect(joined).toContain(copy.batchesHeading);
      expect(joined).toContain(copy.updatePending);
      expect(joined).toContain(copy.kinds.cod);
      expect(joined).toContain(copy.scopeTypes.driver_shift);
      expect(joined).toContain(copy.states.posted);
      expect(joined).toContain(copy.states.locked);
      expect(joined).toContain(expectedTotalDigits);
      expect(joined).toContain(expectedCountDigits);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.statusBatchesTwo,
          { count: formatMobileV2Number(2, locale) },
          locale,
        ),
      );
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.lastResolved,
          { time: formatFieldOpsDateTime("2026-05-29T09:30:00.000Z", locale, "Asia/Riyadh") },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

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
    ["en-SA", EN_STRINGS.settlements, false],
    ["ar-SA", AR_STRINGS.settlements, true],
    ["ar-AE", AR_STRINGS.settlements, true],
  ] as const)("renders localized empty state in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2SettlementsScreen, {
        theme,
        locale,
        data: {
          ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER,
          summary: { ...EMPTY_MOBILE_V2_SETTLEMENT_LEDGER.summary, currency: "AED" },
        },
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(copy.emptyTitle);
    expect(joined).toContain(copy.emptyBody);
    expect(joined).toContain(copy.updatePending);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    } else {
      expect(joined).not.toMatch(/[\u2068\u2069]/);
    }
  });

  test("isolates Latin settlement batch IDs only in Arabic and respects timeZone", () => {
    const data: MobileV2SettlementLedgerEnvelope = {
      settlements: [
        {
          id: "STL-99887766",
          title: "دفعة الاختبار",
          kind: "cod",
          scopeType: "driver_shift",
          status: "posted",
          expectedAmount: 500,
          collectedAmount: 500,
          remittedAmount: 500,
          varianceAmount: 0,
          currency: "SAR",
          windowLabel: "اليوم",
          updatedAt: "2026-05-17T21:15:00.000Z",
        },
      ],
      summary: {
        count: 1,
        expectedAmount: 500,
        collectedAmount: 500,
        remittedAmount: 500,
        varianceAmount: 0,
        currency: "SAR",
      },
      readback: {
        source: "resolve_fieldops_settlements_v1",
        count: 1,
        resolvedAt: "2026-05-17T21:15:00.000Z",
      },
    };

    renderIn(
      "ar-SA",
      React.createElement(MobileV2SettlementsScreen, {
        theme,
        locale: "ar-SA",
        timeZone: "Asia/Riyadh",
        data,
      }),
    );
    const arText = document.body.textContent ?? "";
    expect(arText).toContain("\u2068STL-9988\u2069");
    expect(arText).toContain(formatMobileV2CurrencyCompact(500, "SAR", { locale: "ar-SA" }));

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2SettlementsScreen, {
        theme,
        locale: "en-SA",
        timeZone: "America/New_York",
        data,
      }),
    );
    const enText = document.body.textContent ?? "";
    expect(enText).toContain("Latest status includes 1 batch");
    expect(enText).toContain("Settlement batch STL-9988 updated May 17, 2026, 5:15 PM");
    expect(enText).toContain("Last resolved May 17, 2026, 5:15 PM");
    expect(enText).not.toMatch(/[\u2068\u2069]/);
  });
});

describe("MobileV2HoldQueueScreen localization (#302)", () => {
  const NOW = new Date("2026-05-17T12:00:00.000Z");
  const AT_22_MIN_AGO = Date.parse("2026-05-17T11:38:00.000Z");

  const buildItems = (arabic: boolean): ReadonlyArray<MobileV2HoldItem> => [
    {
      id: "101",
      parcel: "784512",
      reason: "addr",
      note: arabic ? "العنوان يحتاج تحديثًا من خدمة العملاء." : "Address needs update from CS.",
      atMs: AT_22_MIN_AGO,
    },
    {
      id: "102",
      parcel: "784516",
      reason: "damage",
      note: arabic ? "تضرر الصندوق الخارجي." : "Outer carton crushed.",
      atMs: AT_22_MIN_AGO,
    },
    {
      id: "103",
      parcel: "784520",
      reason: "wrong_route",
      note: arabic ? "تم فرزه لمسار خاطئ." : "Sorted to wrong route.",
      atMs: AT_22_MIN_AGO,
    },
    {
      id: "104",
      parcel: "784524",
      reason: "other",
      note: arabic ? "بانتظار مراجعة المشرف." : "Awaiting supervisor review.",
      atMs: AT_22_MIN_AGO,
    },
  ];

  const latestDecision: MobileV2HoldDecisionSummary = {
    holdId: "1122334455",
    action: "reinduct",
    status: "resolved",
    decisionLogId: "9988776655",
  };

  test.each([
    ["en-SA", EN_STRINGS.holdQueueScreen, "ltr", false, false, "22"],
    ["ar-SA", AR_STRINGS.holdQueueScreen, "rtl", true, false, "٢٢"],
    ["ar-AE", AR_STRINGS.holdQueueScreen, "rtl", true, true, "22"],
  ] as const)(
    "renders populated hold queue with localized reasons, actions, status chip, minutes, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedMinutes) => {
      jest.useFakeTimers({
        now: NOW,
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
      try {
        const view = renderIn(
          locale,
          React.createElement(MobileV2HoldQueueScreen, {
            theme,
            locale,
            items: buildItems(assertNoLatin),
            latestDecision,
            resolving: true,
            onResolve: jest.fn(),
          }),
        );

        const joined = collectVisibleAndAccessibleText().join(" ");
        expect(joined).toContain(copy.latestDecisionSaved);
        expect(joined).toContain(copy.decisionStatuses.resolved);
        expect(joined).toContain(copy.decisionActions.reinduct);
        expect(joined).toContain(copy.confirmingDecision);
        expect(joined).toContain(copy.reasons.addr);
        expect(joined).toContain(copy.reasons.damage);
        expect(joined).toContain(copy.reasons.wrong_route);
        expect(joined).toContain(copy.reasons.other);
        expect(joined).toContain(copy.reinduct);
        expect(joined).toContain(copy.returnToMerchant);
        expect(joined).toContain(
          formatFieldOpsTemplate(copy.minutesHeld, { minutes: expectedMinutes }, locale),
        );
        expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

        if (assertNoLatin) {
          expect(untranslatedLatin()).toEqual([]);
        } else {
          expect(joined).not.toMatch(/[\u2068\u2069]/);
        }
        // Every other decision, with Destroy on its own, is in the sheet behind the "more" button.
        const parcel = buildItems(assertNoLatin)[0]!.parcel;
        fireEvent.click(screen.getByRole("button", { name: formatFieldOpsTemplate(copy.moreA11y, { parcel }, locale) }));
        const inSheet = collectVisibleAndAccessibleText().join(" ");
        expect(inSheet).toContain(copy.destroy);
        expect(inSheet).toContain(copy.destroyHint);
        expect(inSheet).toContain(formatFieldOpsTemplate(copy.minutesOnHold, { minutes: expectedMinutes }, locale));
        if (assertLatinDigits) {
          expect(joined).not.toMatch(ARABIC_INDIC);
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.holdQueueScreen, false],
    ["ar-SA", AR_STRINGS.holdQueueScreen, true],
    ["ar-AE", AR_STRINGS.holdQueueScreen, true],
  ] as const)("renders localized empty state in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2HoldQueueScreen, {
        theme,
        locale,
        items: [],
        onResolve: jest.fn(),
      }),
    );

    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain(copy.emptyTitle);
    expect(joined).toContain(copy.emptyBody);
    if (assertNoLatin) {
      expect(untranslatedLatin()).toEqual([]);
    } else {
      expect(joined).not.toMatch(/[\u2068\u2069]/);
    }
  });

  test("isolates Latin parcel and decision IDs with bidi markers only in Arabic", () => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
    });
    try {
      const latinItem: MobileV2HoldItem = {
        id: "h-1",
        parcel: "DLX-784512",
        reason: "damage",
        note: "طرد متضرر",
        atMs: AT_22_MIN_AGO,
      };
      const decision: MobileV2HoldDecisionSummary = {
        holdId: "HLD-11223344",
        action: "escalate",
        status: "escalated",
        decisionLogId: "DEC-55667788",
      };

      renderIn(
        "ar-SA",
        React.createElement(MobileV2HoldQueueScreen, {
          theme,
          locale: "ar-SA",
          items: [latinItem],
          latestDecision: decision,
          onResolve: jest.fn(),
        }),
      );
      const arJoined = collectVisibleAndAccessibleText().join(" ");
      expect(arJoined).toContain("\u2068HLD-1122\u2069");
      // #2143: the Latin decision id renders in its own monospace run, so match the decision line's full text.
      expect(screen.getByText((own, el) => own !== "" && el?.textContent === formatFieldOpsTemplate(
        AR_STRINGS.holdQueueScreen.decisionRef, { decisionId: "DEC-5566" }, "ar-SA",
      ))).toBeTruthy();
      expect(arJoined).toContain(isolateFieldOpsValue("DLX-784512", "ar-SA"));
      expect(arJoined).toContain(AR_STRINGS.holdQueueScreen.decisionStatuses.escalated);

      cleanup();

      renderIn(
        "en-SA",
        React.createElement(MobileV2HoldQueueScreen, {
          theme,
          locale: "en-SA",
          items: [{ ...latinItem, note: "Outer carton crushed" }],
          latestDecision: decision,
          onResolve: jest.fn(),
        }),
      );
      const enJoined = collectVisibleAndAccessibleText().join(" ");
      expect(enJoined).toContain("Returned to merchant, HLD-1122");
      expect(enJoined).toContain("Decision DEC-5566");
      expect(enJoined).toContain("Return to merchant: DLX-784512");
      fireEvent.click(screen.getByRole("button", { name: "More decisions for DLX-784512" }));
      const sheet = collectVisibleAndAccessibleText().join(" ");
      expect(sheet).toContain("Send back to sorting: DLX-784512");
      expect(sheet).toContain("Destroy parcel DLX-784512");
      expect(enJoined).not.toMatch(/[\u2068\u2069]/);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a reason filter narrows the list, and a decision from the sheet reports the parcel's hold", () => {
    const onResolve = jest.fn();
    renderIn("en-SA", React.createElement(MobileV2HoldQueueScreen, { theme, locale: "en-SA", items: buildItems(false), onResolve }));
    const more = () => screen.getAllByRole("button", { name: /^More decisions for / });
    const total = more().length;
    expect(total).toBeGreaterThan(1);

    const damaged = buildItems(false).filter((item) => item.reason === "damage");
    fireEvent.click(screen.getByRole("button", { name: `Damaged ${damaged.length}` }));
    expect(more()).toHaveLength(damaged.length);

    fireEvent.click(more()[0]!);
    fireEvent.click(screen.getByRole("button", { name: `Send back to sorting: ${damaged[0]!.parcel}` }));
    expect(onResolve).toHaveBeenCalledWith(damaged[0]!.id, "requeue");

    fireEvent.click(more()[0]!);
    fireEvent.click(screen.getByRole("button", { name: `Destroy parcel ${damaged[0]!.parcel}` }));
    expect(onResolve).toHaveBeenLastCalledWith(damaged[0]!.id, "destroy");
  });
});

describe("MobileV2CleaningScreen localization (#302)", () => {
  const enItems: ReadonlyArray<MobileV2CleaningItem> = [
    { id: "cabin", label: "Cabin wiped", sub: "Dashboard and seats" },
    { id: "cargo", label: "Cargo bay swept", sub: "Cold-chain ready" },
  ];
  const arItems: ReadonlyArray<MobileV2CleaningItem> = [
    { id: "cabin", label: "تنظيف المقصورة", sub: "لوحة القيادة والمقاعد" },
    { id: "cargo", label: "تنظيف مقصورة الحمولة", sub: "جاهزة لسلسلة التبريد" },
  ];

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "2"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "٢"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "2"],
  ] as const)(
    "renders ready + saved cleaning attestation with localized copy, digits, states, and direction in %s",
    (locale, strings, dir, assertNoLatin, assertLatinDigits, expectedItemCount) => {
      const copy = strings.cleaningScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2CleaningScreen, {
          theme,
          locale,
          items: assertNoLatin ? arItems : enItems,
          checkedIds: ["cabin", "cargo"],
          photoCaptured: true,
          latestReadback: {
            checkId: "101",
            decisionLogId: "202",
            state: "attested",
            itemCount: 2,
          },
          onToggleItem: jest.fn(),
          onCapturePhoto: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.bannerInfo);
      expect(joined).toContain(copy.photoCapturedA11y);
      expect(joined).toContain(copy.capturedBadge);
      expect(joined).toContain(copy.cleaningSaved);
      expect(joined).toContain(copy.savedToChecklist);
      expect(joined).toContain(copy.submitReadyCta);
      expect(joined).toContain(copy.submitReadyA11y);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.loggedItemsTwo,
          { count: expectedItemCount, state: copy.readbackStates.attested },
          locale,
        ),
      );
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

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
    ["en-SA", EN_STRINGS, false],
    ["ar-SA", AR_STRINGS, true],
    ["ar-AE", AR_STRINGS, true],
  ] as const)(
    "renders incomplete, submitting, and camera states without English leakage in %s",
    async (locale, strings, assertNoLatin) => {
      const copy = strings.cleaningScreen;
      renderIn(
        locale,
        React.createElement(MobileV2CleaningScreen, {
          theme,
          locale,
          items: assertNoLatin ? arItems : enItems,
          checkedIds: [],
          photoCaptured: false,
          requireCameraCapture: true,
          readbackError: assertNoLatin ? "تعذّر التحقق من السجل." : "Could not confirm record.",
          onToggleItem: jest.fn(),
          onCapturePhoto: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      const initialJoined = collectVisibleAndAccessibleText().join(" ");
      expect(initialJoined).toContain(copy.takePhotoA11y);
      expect(initialJoined).toContain(copy.tapToCapturePhoto);
      expect(initialJoined).toContain(copy.confirmationNeeded);
      expect(initialJoined).toContain(copy.submitIncompleteCta);
      expect(initialJoined).toContain(copy.submitIncompleteA11y);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.takePhotoA11y }));
      });
      const cameraJoined = collectVisibleAndAccessibleText().join(" ");
      expect(cameraJoined).toContain(copy.captureEvidence);
      expect(cameraJoined).toContain(strings.confirm.cancelButton);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(cameraJoined).not.toMatch(/[\u2068\u2069]/);
      }

      cleanup();

      mockUseCameraPermissions.mockReturnValue([{ granted: false }, mockRequestCameraPermission]);
      mockRequestCameraPermission.mockResolvedValue({ granted: false });

      renderIn(
        locale,
        React.createElement(MobileV2CleaningScreen, {
          theme,
          locale,
          items: assertNoLatin ? arItems : enItems,
          checkedIds: ["cabin", "cargo"],
          photoCaptured: false,
          requireCameraCapture: true,
          submitting: false,
          onToggleItem: jest.fn(),
          onCapturePhoto: jest.fn(),
          onSubmit: jest.fn(),
        }),
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.takePhotoA11y }));
      });
      const deniedJoined = collectVisibleAndAccessibleText().join(" ");
      expect(deniedJoined).toContain(copy.cameraPermissionRequired);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
    },
  );
});
