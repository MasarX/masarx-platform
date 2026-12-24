/** @jest-environment jsdom */
// #302: FieldOps V2 Profile screen localizes all visible labels, section
// headings, document status/expiry chips, today stats, currency labels, and
// accessible names in EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin
// digits + RTL) with zero English leakage in Arabic and bidi isolation for
// mixed-direction values.
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MOBILE_V2_PREVIEW_PROFILE } from "../../../apps/fieldops/src/fixtures/mobile-v2-profile-fixtures";
import {
  MobileV2ProfileScreen,
  type MobileV2ProfileAppStatus,
  type MobileV2ProfileDocument,
  type MobileV2ProfileIdentity,
  type MobileV2ProfileRole,
  type MobileV2ProfileStats,
} from "../../../apps/fieldops/src/mobile-v2-profile-screen";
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
const FIXED_NOW = Date.parse("2026-06-01T12:00:00Z");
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
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) {
    const label = el.getAttribute("aria-label");
    if (label) values.push(label);
  }
  return values;
}

function untranslatedLatin(): string[] {
  return collectVisibleAndAccessibleText().filter((value) => /[A-Za-z]{2,}/.test(value));
}

function flattenStrings(record: Readonly<Record<string, unknown>>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[path] = value;
    } else if (value !== null && typeof value === "object") {
      Object.assign(out, flattenStrings(value as Readonly<Record<string, unknown>>, path));
    }
  }
  return out;
}

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps i18n catalog parity for MobileV2ProfileScreen (#302)", () => {
  test("EN and AR catalogs define identical profileScreen keys and placeholders with pure Arabic copy", () => {
    const enFlat = flattenStrings(EN_STRINGS.profileScreen);
    const arFlat = flattenStrings(AR_STRINGS.profileScreen);
    expect(Object.keys(arFlat).sort()).toEqual(Object.keys(enFlat).sort());
    for (const [key, arValue] of Object.entries(arFlat)) {
      const enValue = enFlat[key] ?? "";
      expect(arValue.trim().length).toBeGreaterThan(0);
      const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
      const arPlaceholders = [...arValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
      expect(arPlaceholders).toEqual(enPlaceholders);
      expect(arValue.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
    }
    expect(AR_STRINGS.more.signOut.trim().length).toBeGreaterThan(0);
    expect(AR_STRINGS.more.signOut).not.toMatch(/[A-Za-z]{2,}/);
  });
});

describe("MobileV2ProfileScreen localization (#302)", () => {
  const stats: MobileV2ProfileStats = {
    deliveredToday: 14,
    failedToday: 2,
    codToday: 1250,
    onTimeRate: 96,
    rating: 4.8,
    streakDays: 12,
  };

  const enIdentity: MobileV2ProfileIdentity = MOBILE_V2_PREVIEW_PROFILE.identity;

  const arIdentity: MobileV2ProfileIdentity = {
    employeeId: "١١",
    name: "أحمد العتيبي",
    username: "أحمد",
    phone: "٥٠٠١",
    email: "بريد",
    address: "حي العليا، الرياض",
    dob: "١٩٩٠",
    vehicle: "أ ب ١٢",
    emergencyContactName: "سارة القحطاني",
    emergencyContactPhone: "٥٠٠٢",
    emergencyContactRelation: "قريب",
    bankIban: "١٢٣٤",
    bankName: "البنك المحلي",
  };

  const enDocuments: ReadonlyArray<MobileV2ProfileDocument> = [
    {
      id: "doc-expired",
      icon: "id",
      label: "National ID",
      sub: "Front and back",
      status: "rejected",
      expiryIso: "2026-05-27T12:00:00Z",
    },
    {
      id: "doc-soon",
      icon: "doc",
      label: "Driving licence",
      sub: "Class C",
      status: "approved",
      expiryIso: "2026-06-13T12:00:00Z",
    },
    {
      id: "doc-months",
      icon: "truck",
      label: "Vehicle registration",
      sub: "Istimara",
      status: "uploaded",
      expiryIso: "2026-07-31T12:00:00Z",
    },
    {
      id: "doc-none",
      icon: "camera",
      label: "Vehicle photos",
      sub: "4 angles",
      status: "pending",
      expiryIso: null,
    },
  ];

  const arDocuments: ReadonlyArray<MobileV2ProfileDocument> = [
    {
      id: "doc-expired",
      icon: "id",
      label: "الهوية الوطنية",
      sub: "الأمام والخلف",
      status: "rejected",
      expiryIso: "2026-05-27T12:00:00Z",
    },
    {
      id: "doc-soon",
      icon: "doc",
      label: "رخصة القيادة",
      sub: "الفئة ج",
      status: "approved",
      expiryIso: "2026-06-13T12:00:00Z",
    },
    {
      id: "doc-months",
      icon: "truck",
      label: "استمارة المركبة",
      sub: "موثّقة",
      status: "uploaded",
      expiryIso: "2026-07-31T12:00:00Z",
    },
    {
      id: "doc-none",
      icon: "camera",
      label: "صور المركبة",
      sub: "٤ زوايا",
      status: "pending",
      expiryIso: null,
    },
  ];

  const enAppStatus: MobileV2ProfileAppStatus = {
    languageLabel: "English",
    languageSub: "Left-to-right",
    securityLabel: "PIN and biometric",
    securitySub: "Last sign-in 09:32",
    notificationLabel: "6/8 channels on",
    appearanceLabel: "Field hi-vis",
    permissionsLabel: "4/5 granted",
  };

  const arAppStatus: MobileV2ProfileAppStatus = {
    languageLabel: "العربية",
    languageSub: "من اليمين إلى اليسار",
    securityLabel: "رمز سري وبصمة",
    securitySub: "آخر دخول ٠٩:٣٢",
    notificationLabel: "٦/٨ قنوات مفعّلة",
    appearanceLabel: "عالي الوضوح",
    permissionsLabel: "٤/٥ ممنوحة",
  };

  test.each([
    [
      "en-SA",
      EN_STRINGS,
      "ltr",
      "→",
      false,
      {
        delivered: "14",
        failed: "2",
        cod: "1,250",
        onTime: "96%",
        rating: "4.8★",
        streak: "12d streak",
        inDays: "Expires in 12d",
        inMonths: "Expires in 2mo",
        codLabel: "COD د.إ",
      },
    ],
    [
      "ar-SA",
      AR_STRINGS,
      "rtl",
      "←",
      true,
      {
        delivered: "١٤",
        failed: "٢",
        cod: "١٬٢٥٠",
        onTime: "٩٦%",
        rating: "٤٫٨★",
        streak: "سلسلة \u2068١٢\u2069 يومًا",
        inDays: "تنتهي خلال \u2068١٢\u2069 يومًا",
        inMonths: "تنتهي خلال شهرين",
        codLabel: "التحصيل \u2068د.إ\u2069",
      },
    ],
    [
      "ar-AE",
      AR_STRINGS,
      "rtl",
      "←",
      true,
      {
        delivered: "14",
        failed: "2",
        cod: "1,250",
        onTime: "96%",
        rating: "4.8★",
        streak: "سلسلة \u206812\u2069 يومًا",
        inDays: "تنتهي خلال \u206812\u2069 يومًا",
        inMonths: "تنتهي خلال شهرين",
        codLabel: "التحصيل \u2068د.إ\u2069",
      },
    ],
  ] as const)(
    "renders localized profile copy, document statuses, expiry chips, digits, and direction in %s",
    (locale, strings, dir, arrow, assertNoLatin, expected) => {
      const copy = strings.profileScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2ProfileScreen, {
          theme,
          locale,
          role: "driver",
          identity: assertNoLatin ? arIdentity : enIdentity,
          stats,
          documents: assertNoLatin ? arDocuments : enDocuments,
          appStatus: assertNoLatin ? arAppStatus : enAppStatus,
          accountId: assertNoLatin ? "٢٠٤١" : "AC-2041",
          appVersion: assertNoLatin ? "٣٫٤٫١" : "v3.4.1",
          currency: "AED",
          kycVerified: true,
          onOpenAvatar: jest.fn(),
          onOpenQr: jest.fn(),
          onOpenHelp: jest.fn(),
          onOpenAbout: jest.fn(),
          onOpenEmergency: jest.fn(),
          onOpenBank: jest.fn(),
          onOpenLanguage: jest.fn(),
          onOpenSecurity: jest.fn(),
          onOpenNotifications: jest.fn(),
          onOpenAppearance: jest.fn(),
          onOpenPermissions: jest.fn(),
          onEditProfile: jest.fn(),
          onReuploadDocs: jest.fn(),
          onOpenShift: jest.fn(),
          onSignOut: jest.fn(),
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.changePhotoA11y);
      expect(joined).toContain(copy.kycVerified);
      expect(joined).toContain(expected.rating);
      expect(joined).toContain(expected.streak);
      expect(joined).toContain(copy.editProfile);
      expect(joined).toContain(copy.editProfileA11y);
      expect(joined).toContain(copy.myId);
      expect(joined).toContain(copy.showMyQrA11y);
      expect(joined).toContain(copy.todayHeading);
      expect(joined).toContain(copy.openShift);
      expect(joined).toContain(copy.openShiftA11y);
      expect(joined).toContain(expected.delivered);
      expect(joined).toContain(expected.failed);
      expect(joined).toContain(expected.cod);
      expect(joined).toContain(expected.onTime);
      expect(joined).toContain(copy.statDelivered);
      expect(joined).toContain(copy.statFailed);
      expect(joined).toContain(expected.codLabel);
      expect(joined).toContain(copy.statOnTime);
      expect(joined).toContain(copy.personalDetailsHeading);
      expect(joined).toContain(`${copy.editAction} ${arrow}`);
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.sectionActionA11y,
          { action: copy.editAction, section: copy.personalDetailsHeading },
          locale,
        ),
      );
      expect(joined).toContain(copy.mobileLabel);
      expect(joined).toContain(copy.editMobileA11y);
      expect(joined).toContain(copy.emailLabel);
      expect(joined).toContain(copy.editEmailA11y);
      expect(joined).toContain(copy.addressLabel);
      expect(joined).toContain(copy.editAddressA11y);
      expect(joined).toContain(copy.dobLabel);
      expect(joined).toContain(copy.editDobA11y);
      expect(joined).toContain(copy.emergencyContactLabel);
      expect(joined).toContain(copy.editEmergencyContactA11y);
      expect(joined).toContain(copy.bankPayoutsLabel);
      expect(joined).toContain(copy.editBankPayoutsA11y);
      expect(joined).toContain(copy.identityDocsHeading);
      expect(joined).toContain(`${copy.reuploadAllAction} ${arrow}`);
      expect(joined).toContain(copy.docStatus.approved);
      expect(joined).toContain(copy.docStatus.uploaded);
      expect(joined).toContain(copy.docStatus.rejected);
      expect(joined).toContain(copy.docStatus.pending);
      expect(joined).toContain(copy.expiryExpired);
      expect(joined).toContain(expected.inDays);
      expect(joined).toContain(expected.inMonths);
      expect(joined).toContain(copy.vehicleHeading);
      expect(joined).toContain(copy.plateLabel);
      expect(joined).toContain(copy.updateVehicleA11y);
      expect(joined).toContain(copy.accountAppHeading);
      expect(joined).toContain(copy.languageLabel);
      expect(joined).toContain(copy.changeLanguageA11y);
      expect(joined).toContain(copy.securityLabel);
      expect(joined).toContain(copy.openSecurityA11y);
      expect(joined).toContain(copy.notificationsLabel);
      expect(joined).toContain(copy.changeNotificationsA11y);
      expect(joined).toContain(copy.appearanceLabel);
      expect(joined).toContain(copy.changeAppearanceA11y);
      expect(joined).toContain(copy.permissionsLabel);
      expect(joined).toContain(copy.reviewPermissionsA11y);
      expect(joined).toContain(copy.openHelpA11y);
      expect(joined).toContain(copy.helpSupportTitle);
      expect(joined).toContain(copy.helpSupportSub);
      expect(joined).toContain(copy.aboutA11y);
      expect(joined).toContain(copy.aboutTitle);
      expect(joined).toContain(strings.more.signOut);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
        expect(joined).toContain("\u2068");
        expect(joined).toContain("\u2069");
      } else {
        expect(joined).not.toContain("\u2068");
        expect(joined).not.toContain("\u2069");
        expect(joined).not.toMatch(/[٠-٩]/);
      }
    },
  );

  test.each([
    ["driver", true],
    ["rider", true],
    ["loader", false],
    ["supervisor", false],
  ] as ReadonlyArray<readonly [MobileV2ProfileRole, boolean]>)(
    "shows localized vehicle section for %s role: %s",
    (role, expectsVehicle) => {
      renderIn(
        "ar-SA",
        React.createElement(MobileV2ProfileScreen, {
          theme,
          role,
          identity: arIdentity,
          stats,
          documents: arDocuments,
          appStatus: arAppStatus,
          accountId: "٢٠٤١",
          appVersion: "٣٫٤٫١",
          currency: "AED",
          onOpenVehicle: jest.fn(),
        }),
      );
      const textNodes = collectVisibleAndAccessibleText();
      const joined = textNodes.join(" ");
      const vehiclePlate = arIdentity.vehicle ?? "";
      expect(vehiclePlate.length).toBeGreaterThan(0);
      if (expectsVehicle) {
        expect(textNodes).toContain(AR_STRINGS.profileScreen.vehicleHeading);
        expect(textNodes).toContain(AR_STRINGS.profileScreen.plateLabel);
        expect(textNodes).toContain(`${AR_STRINGS.profileScreen.updateVehicleA11y}: ${vehiclePlate}`);
        expect(textNodes).toContain(vehiclePlate);
      } else {
        expect(textNodes).not.toContain(AR_STRINGS.profileScreen.vehicleHeading);
        expect(textNodes).not.toContain(AR_STRINGS.profileScreen.plateLabel);
        expect(textNodes).not.toContain(AR_STRINGS.profileScreen.updateVehicleA11y);
        expect(joined).not.toContain(AR_STRINGS.profileScreen.plateLabel);
        expect(joined).not.toContain(AR_STRINGS.profileScreen.updateVehicleA11y);
        expect(joined).not.toContain(vehiclePlate);
      }
      expect(untranslatedLatin()).toEqual([]);
    },
  );

  test("falls back to MobileV2ThemeProvider locale and resolves SAR currency symbol when locale prop is omitted", () => {
    renderIn(
      "ar-SA",
      React.createElement(MobileV2ProfileScreen, {
        theme,
        role: "driver",
        identity: arIdentity,
        stats,
        documents: arDocuments,
        appStatus: arAppStatus,
        accountId: "AC-2041",
        appVersion: "v3.4.1",
        currency: "SAR",
        kycVerified: true,
        onOpenAbout: jest.fn(),
      }),
    );
    const joined = collectVisibleAndAccessibleText().join(" ");
    expect(joined).toContain("التحصيل \u2068SAR\u2069");
    expect(joined).toContain("\u2068v3.4.1\u2069 · الحساب \u2068AC-2041\u2069");
    expect(joined).toContain(AR_STRINGS.profileScreen.kycVerified);
  });
});
