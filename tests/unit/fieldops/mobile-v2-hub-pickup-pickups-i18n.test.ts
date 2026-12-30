/** @jest-environment jsdom */
// #302: FieldOps V2 Hub Pickup Desk and Pickups list screens localize all
// visible labels, placeholders, counts/plurals, currency amounts, and
// accessible names in EN (en-SA), ar-SA (Arabic-Indic digits + RTL), and
// ar-AE (Latin digits + RTL) with zero English leakage in Arabic and bidi
// isolation / LTR pinning for codes, phone numbers, fractions, time windows,
// and currency amounts.
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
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
  MobileV2HubPickupScreen,
  type MobileV2HubPickupQueueItem,
} from "../../../apps/fieldops/src/mobile-v2-hub-pickup-screen";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  formatMobileV2PickupWindow,
  MobileV2PickupsScreen,
  type MobileV2Pickup,
} from "../../../apps/fieldops/src/mobile-v2-pickups-screen";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { pickupAccessibleNamePattern } from "../../fieldops-e2e/helpers/pickup-accessible-name";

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

describe("FieldOps i18n catalog parity for Hub Pickup and Pickups screens (#302)", () => {
  test.each(["hubPickupScreen", "pickupsScreen"] as const)(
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

describe("MobileV2HubPickupScreen localization (#302)", () => {
  const arQueue: ReadonlyArray<MobileV2HubPickupQueueItem> = [
    {
      id: "1041",
      customer: "فيصل الجهني",
      phone: "+966 50 ••• ••18",
      parcels: 2,
      codSar: 1250,
      hasReleasePermission: true,
      canRelease: true,
      heldDays: 3,
      priority: "high",
    },
    {
      id: "1042",
      customer: "أحمد ياسين",
      phone: "+966 55 ••• ••07",
      parcels: 1,
      codSar: 0,
      heldDays: 1,
      priority: "normal",
    },
  ];
  const enQueue: ReadonlyArray<MobileV2HubPickupQueueItem> = [
    {
      id: "1041",
      customer: "Faisal Aljohani",
      phone: "+966 50 ••• ••18",
      parcels: 2,
      codSar: 1250,
      hasReleasePermission: true,
      canRelease: true,
      heldDays: 3,
      priority: "high",
    },
    {
      id: "1042",
      customer: "Ahmed Yassin",
      phone: "+966 55 ••• ••07",
      parcels: 1,
      codSar: 0,
      heldDays: 1,
      priority: "normal",
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS.hubPickupScreen, "ltr", false, false, "Held 3 days", "2 parcels", "1,250"],
    ["ar-SA", AR_STRINGS.hubPickupScreen, "rtl", true, false, "محفوظ \u2068٣\u2069 أيام", "طردان", "١٬٢٥٠"],
    ["ar-AE", AR_STRINGS.hubPickupScreen, "rtl", true, true, "محفوظ \u20683\u2069 أيام", "طردان", "1,250"],
  ] as const)(
    "renders populated hub pickup desk with localized copy, digits, currency, and direction in %s",
    (
      locale,
      copy,
      dir,
      assertNoLatin,
      assertLatinDigits,
      expectedHeldChip,
      expectedParcelsText,
      expectedCodDigits,
    ) => {
      const view = renderIn(
        locale,
        React.createElement(MobileV2HubPickupScreen, {
          theme,
          locale,
          queue: assertNoLatin ? arQueue : enQueue,
          activeId: "1041",
          otp: "",
          currency: "AED",
          onSelect: jest.fn(),
          onOtpChange: jest.fn(),
          onRelease: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      const codFormatted = formatMobileV2CurrencyCompact(1250, "AED", { locale });
      expect(joined).toContain(expectedHeldChip);
      expect(joined).toContain(expectedParcelsText);
      expect(collectVisibleAndAccessibleText()).toContain(expectedParcelsText);
      expect(joined).toContain(copy.parcelsLabel);
      expect(joined).toContain(copy.codLabel);
      expect(joined).toContain(expectedCodDigits);
      expect(joined).toContain(copy.verifyRecipientHeading);
      expect(joined).toContain(copy.otpPlaceholder);
      expect(joined).toContain(copy.otpInputA11y);
      expect(joined).toContain(copy.collectHint);
      expect(joined).toContain(copy.releaseHint);
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.collectCodButton, { amount: codFormatted }, locale),
      );
      expect(joined).toContain(
        formatFieldOpsTemplate(copy.releaseParcelsButton, { parcels: expectedParcelsText }, locale),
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
    ["en-SA", EN_STRINGS.hubPickupScreen, false],
    ["ar-SA", AR_STRINGS.hubPickupScreen, true],
    ["ar-AE", AR_STRINGS.hubPickupScreen, true],
  ] as const)("renders localized empty queue state in %s", (locale, copy, assertNoLatin) => {
    renderIn(
      locale,
      React.createElement(MobileV2HubPickupScreen, {
        theme,
        locale,
        queue: [],
        activeId: null,
        otp: "",
        currency: "AED",
        onSelect: jest.fn(),
        onOtpChange: jest.fn(),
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

  test("formats CLDR plurals for parcels and held days across counts in ar-SA and en-SA", () => {
    const cases: ReadonlyArray<readonly [number, number, string, string]> = [
      [1, 1, "طرد واحد", "محفوظ يومًا واحدًا"],
      [2, 2, "طردان", "محفوظ يومين"],
      [5, 5, "\u2068٥\u2069 طرود", "محفوظ \u2068٥\u2069 أيام"],
      [11, 11, "\u2068١١\u2069 طردًا", "محفوظ \u2068١١\u2069 يومًا"],
    ];

    for (const [parcels, heldDays, expectedParcelsAr, expectedHeldAr] of cases) {
      renderIn(
        "ar-SA",
        React.createElement(MobileV2HubPickupScreen, {
          theme,
          locale: "ar-SA",
          queue: [
            {
              id: "2001",
              customer: "عميل تجريبي",
              phone: "+966 50 ••• ••99",
              parcels,
              codSar: 0,
              hasReleasePermission: true,
              canRelease: true,
              heldDays,
              priority: "normal",
            },
          ],
          activeId: "2001",
          otp: "",
          currency: "AED",
          onSelect: jest.fn(),
          onOtpChange: jest.fn(),
        }),
      );
      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(expectedParcelsAr);
      expect(joined).toContain(expectedHeldAr);
      expect(untranslatedLatin()).toEqual([]);
      cleanup();
    }

    // Inherit display locale from MobileV2ThemeProvider when locale prop is omitted.
    renderIn(
      "ar-SA",
      React.createElement(MobileV2HubPickupScreen, {
        theme,
        queue: [],
        activeId: null,
        otp: "",
        onSelect: jest.fn(),
        onOtpChange: jest.fn(),
      }),
    );
    expect(document.body.textContent ?? "").toContain(AR_STRINGS.hubPickupScreen.emptyTitle);
    expect(untranslatedLatin()).toEqual([]);
  });

  test("isolates SAR amounts and pins the phone number LTR in Arabic", () => {
    const arView = renderIn(
      "ar-SA",
      React.createElement(MobileV2HubPickupScreen, {
        theme,
        locale: "ar-SA",
        queue: [
          {
            id: "HUB-CUST-1041",
            customer: "فيصل الجهني",
            phone: "+966 50 ••• ••18",
            parcels: 2,
            codSar: 320,
            hasReleasePermission: true,
            canRelease: true,
            heldDays: 3,
            priority: "high",
          },
        ],
        activeId: "HUB-CUST-1041",
        otp: "",
        currency: "SAR",
        onSelect: jest.fn(),
        onOtpChange: jest.fn(),
      }),
    );

    const arText = document.body.textContent ?? "";
    expect(arText).toContain(
      isolateFieldOpsValue(formatMobileV2CurrencyCompact(320, "SAR", { locale: "ar-SA" }), "ar-SA"),
    );

    const ltrTexts = Array.from(arView.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).map(
      (el) => el.textContent ?? "",
    );
    expect(ltrTexts).toContain("+966 50 ••• ••18");
    expect(ltrTexts).toContain(formatMobileV2CurrencyCompact(320, "SAR", { locale: "ar-SA" }));

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2HubPickupScreen, {
        theme,
        locale: "en-SA",
        queue: [
          {
            id: "HUB-CUST-1041",
            customer: "Faisal Aljohani",
            phone: "+966 50 ••• ••18",
            parcels: 2,
            codSar: 320,
            hasReleasePermission: true,
            canRelease: true,
            heldDays: 3,
            priority: "high",
          },
        ],
        activeId: "HUB-CUST-1041",
        otp: "",
        currency: "SAR",
        onSelect: jest.fn(),
        onOtpChange: jest.fn(),
      }),
    );

    const enText = document.body.textContent ?? "";
    expect(enText).toContain("+966 50 ••• ••18");
    expect(enText).not.toContain("HUB-CUST-1041");
    expect(enText).toContain("Collect 320 SAR");
    expect(enText).toContain("Release 2 parcels");
    expect(enText).not.toMatch(/[\u2068\u2069]/);
  });
});

describe("MobileV2PickupsScreen localization (#302)", () => {
  const arPickups: ReadonlyArray<MobileV2Pickup> = [
    {
      id: "7741",
      wb: "7741",
      merchant: "متجر ليلى",
      address: "طريق الملك فهد · 102",
      area: "العليا",
      window: "10:00–12:00",
      instructions: "الاستقبال · اسأل عن هالة",
      expectedQty: 8,
      picked: 3,
      status: "pending",
      priority: "high",
      sealRequired: true,
    },
    {
      id: "7742",
      wb: "7742",
      merchant: "قهوة نجد",
      address: "حي الورود · ساحة 2",
      area: "الورود",
      window: "12:00–14:00",
      expectedQty: 6,
      picked: 6,
      status: "completed",
      priority: "normal",
      sealRequired: false,
    },
    {
      id: "7743",
      wb: "7743",
      merchant: "تجارة فيصل",
      address: "الصناعية 3 · بوابة 9",
      area: "الصناعية",
      window: "14:00–16:00",
      expectedQty: 4,
      picked: 0,
      status: "failed",
      priority: "high",
      sealRequired: false,
    },
  ];
  const enPickups: ReadonlyArray<MobileV2Pickup> = [
    {
      id: "7741",
      wb: "7741",
      merchant: "Layla Boutique",
      address: "King Fahd Rd · 102",
      area: "Olaya",
      window: "10:00–12:00",
      instructions: "Reception · ask for Hala",
      expectedQty: 8,
      picked: 3,
      status: "pending",
      priority: "high",
      sealRequired: true,
    },
    {
      id: "7742",
      wb: "7742",
      merchant: "Najd Coffee Co.",
      address: "Al Wurud · Plaza 2",
      area: "Wurud",
      window: "12:00–14:00",
      expectedQty: 6,
      picked: 6,
      status: "completed",
      priority: "normal",
      sealRequired: false,
    },
    {
      id: "7743",
      wb: "7743",
      merchant: "Faisal Trading",
      address: "Industrial 3 · Bay 9",
      area: "Industrial",
      window: "14:00–16:00",
      expectedQty: 4,
      picked: 0,
      status: "failed",
      priority: "high",
      sealRequired: false,
    },
  ];

  test.each([
    ["en-SA", EN_STRINGS.pickupsScreen, "ltr", false, false, "3/8"],
    ["ar-SA", AR_STRINGS.pickupsScreen, "rtl", true, false, "٣/٨"],
    ["ar-AE", AR_STRINGS.pickupsScreen, "rtl", true, true, "3/8"],
  ] as const)(
    "renders pending and done tabs with localized labels, filter counts, and direction in %s",
    (locale, copy, dir, assertNoLatin, assertLatinDigits, expectedRatio) => {
      const pendingView = renderIn(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups: assertNoLatin ? arPickups : enPickups,
          query: "",
          onQueryChange: jest.fn(),
          tab: "pending",
          onTabChange: jest.fn(),
          onScanPress: jest.fn(),
          onOpenPickup: jest.fn(),
          onOpenMap: jest.fn(),
        }),
      );

      const pendingJoined = collectVisibleAndAccessibleText().join(" ");
      expect(pendingJoined).toContain(copy.searchPlaceholder);
      expect(pendingJoined).toContain(copy.searchA11y);
      expect(pendingJoined).toContain(copy.scanWaybillA11y);
      expect(pendingJoined).toContain(copy.scanButton);
      expect(pendingJoined).toContain(
        formatFieldOpsTemplate(copy.tabPending, { count: formatMobileV2Number(1, locale) }, locale),
      );
      expect(pendingJoined).toContain(
        formatFieldOpsTemplate(copy.tabDone, { count: formatMobileV2Number(2, locale) }, locale),
      );
      expect(pendingJoined).toContain(
        formatFieldOpsTemplate(copy.tabPriority, { count: formatMobileV2Number(2, locale) }, locale),
      );
      expect(pendingJoined).toContain(copy.mapView);
      expect(pendingJoined).toContain(copy.mapViewA11y);
      expect(pendingJoined).toContain(copy.priorityBadge);
      expect(pendingJoined).toContain(copy.sealBadge);
      expect(pendingJoined).toContain(expectedRatio);
      expect(pendingView.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const ltrTexts = Array.from(
        pendingView.container.querySelectorAll<HTMLElement>('[dir="ltr"]'),
      ).map((el) => el.textContent ?? "");
      expect(ltrTexts).toContain(expectedRatio);
      expect(pendingJoined).toContain(formatMobileV2PickupWindow("10:00–12:00", locale));

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(pendingJoined).not.toMatch(/[\u2068\u2069]/);
      }
      if (assertLatinDigits) {
        expect(pendingJoined).not.toMatch(/[٠-٩]/);
      }

      cleanup();

      const doneView = renderIn(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups: assertNoLatin ? arPickups : enPickups,
          query: "",
          onQueryChange: jest.fn(),
          tab: "done",
          onTabChange: jest.fn(),
          onOpenPickup: jest.fn(),
        }),
      );

      const doneJoined = collectVisibleAndAccessibleText().join(" ");
      const doneTab = Array.from(
        doneView.container.querySelectorAll<HTMLElement>('[role="button"][aria-label]'),
      ).find((element) => element.getAttribute("aria-label")?.includes(copy.tabDoneA11y));
      expect(doneTab).toBeDefined();
      expect(doneTab?.getAttribute("aria-label")).toContain(
        formatFieldOpsTemplate(copy.tabDone, { count: formatMobileV2Number(2, locale) }, locale),
      );
      expect(doneTab?.getAttribute("aria-label")).toContain(copy.tabDoneA11y);
      expect(doneJoined).toContain(copy.statusPickedUp);
      expect(doneJoined).toContain(copy.statusFailed);
      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS.pickupsScreen, false],
    ["ar-SA", AR_STRINGS.pickupsScreen, true],
    ["ar-AE", AR_STRINGS.pickupsScreen, true],
  ] as const)(
    "renders localized empty states for pending, done, and priority tabs in %s",
    (locale, copy, assertNoLatin) => {
      const completedOnly: ReadonlyArray<MobileV2Pickup> = [
        {
          id: "8001",
          wb: "8001",
          merchant: assertNoLatin ? "تاجر تجريبي" : "Demo Merchant",
          address: assertNoLatin ? "عنوان تجريبي" : "Demo Address",
          area: assertNoLatin ? "الرياض" : "Riyadh",
          window: "09:00–10:00",
          expectedQty: 5,
          picked: 5,
          status: "completed",
          priority: "normal",
          sealRequired: false,
        },
      ];

      renderIn(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups: completedOnly,
          query: "",
          onQueryChange: jest.fn(),
          tab: "pending",
          onTabChange: jest.fn(),
          onOpenPickup: jest.fn(),
        }),
      );
      const pendingEmpty = collectVisibleAndAccessibleText().join(" ");
      expect(pendingEmpty).toContain(copy.emptyPendingTitle);
      if (locale === "en-SA") {
        expect(pendingEmpty).toContain("1 pickup, 5 parcels collected");
      } else if (locale === "ar-SA") {
        expect(pendingEmpty).toContain("١");
        expect(pendingEmpty).toContain("٥");
      }
      if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);
      cleanup();

      renderIn(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups: [],
          query: "",
          onQueryChange: jest.fn(),
          tab: "done",
          onTabChange: jest.fn(),
          onOpenPickup: jest.fn(),
        }),
      );
      const doneEmpty = collectVisibleAndAccessibleText().join(" ");
      expect(doneEmpty).toContain(copy.emptyDoneTitle);
      expect(doneEmpty).toContain(copy.emptyOtherBody);
      if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);
      cleanup();

      renderIn(
        locale,
        React.createElement(MobileV2PickupsScreen, {
          theme,
          locale,
          pickups: completedOnly,
          query: "",
          onQueryChange: jest.fn(),
          tab: "priority",
          onTabChange: jest.fn(),
          onOpenPickup: jest.fn(),
        }),
      );
      const priorityEmpty = collectVisibleAndAccessibleText().join(" ");
      expect(priorityEmpty).toContain(copy.emptyPriorityTitle);
      expect(priorityEmpty).toContain(copy.emptyOtherBody);
      if (assertNoLatin) expect(untranslatedLatin()).toEqual([]);
    },
  );

  test("isolates Latin pickup IDs in Arabic accessible names and pins codes LTR", () => {
    const arView = renderIn(
      "ar-SA",
      React.createElement(MobileV2PickupsScreen, {
        theme,
        locale: "ar-SA",
        pickups: [
          {
            id: "PCK-7741",
            wb: "WB-RYD-7741",
            merchant: "متجر ليلى",
            address: "طريق الملك فهد",
            area: "العليا",
            window: "10:00–12:00",
            expectedQty: 8,
            picked: 3,
            status: "pending",
            priority: "high",
            sealRequired: true,
          },
        ],
        query: "",
        onQueryChange: jest.fn(),
        tab: "pending",
        onTabChange: jest.fn(),
        onOpenPickup: jest.fn(),
      }),
    );

    const arJoined = collectVisibleAndAccessibleText().join(" ");
    expect(arJoined).toContain("\u2068PCK-7741\u2069");
    expect(Array.from(arView.container.querySelectorAll<HTMLElement>('[role="button"][aria-label]')).map(
      (el) => el.getAttribute("aria-label"),
    )).toContain("فتح الاستلام \u2068PCK-7741\u2069 \u2068متجر ليلى\u2069");
    const ltrTexts = Array.from(arView.container.querySelectorAll<HTMLElement>('[dir="ltr"]')).map(
      (el) => el.textContent ?? "",
    );
    expect(ltrTexts).toContain("PCK-7741");
    expect(ltrTexts).toContain("٣/٨");

    cleanup();

    renderIn(
      "en-SA",
      React.createElement(MobileV2PickupsScreen, {
        theme,
        locale: "en-SA",
        pickups: [
          {
            id: "PCK-7741",
            wb: "WB-RYD-7741",
            merchant: "Layla Boutique",
            address: "King Fahd Rd",
            area: "Olaya",
            window: "10:00–12:00",
            expectedQty: 8,
            picked: 3,
            status: "pending",
            priority: "high",
            sealRequired: true,
          },
        ],
        query: "",
        onQueryChange: jest.fn(),
        tab: "pending",
        onTabChange: jest.fn(),
        onOpenPickup: jest.fn(),
      }),
    );

    const enJoined = collectVisibleAndAccessibleText().join(" ");
    expect(enJoined).toContain("Open pickup PCK-7741 Layla Boutique");
    expect(Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"][aria-label]')).map(
      (el) => el.getAttribute("aria-label"),
    )).toContain("Open pickup PCK-7741 Layla Boutique");
    expect(enJoined).toContain("3/8");
    expect(enJoined).not.toMatch(/[\u2068\u2069]/);
  });

  test.each([
    ["en-SA", EN_STRINGS, "1234", "Demo Merchant", "Open pickup 1234 Demo Merchant"],
    ["ar-SA", AR_STRINGS, "١٢٣٤", "متجر تجريبي", "فتح الاستلام \u2068١٢٣٤\u2069 \u2068متجر تجريبي\u2069"],
  ] as const)("keeps the pickup selector aligned with the rendered %s accessible name", (locale, strings, displayRef, merchant, expected) => {
    const rendered = formatFieldOpsTemplate(
      strings.pickupsScreen.openPickupA11y,
      { id: displayRef, merchant },
      locale,
    );

    expect(rendered).toBe(expected);
    expect(pickupAccessibleNamePattern(strings, displayRef).test(rendered)).toBe(true);
  });
});
