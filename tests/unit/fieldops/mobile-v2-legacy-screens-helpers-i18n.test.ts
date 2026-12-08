/** @jest-environment jsdom */
// #302: Final 12 legacy FieldOps screens and runtime shell/policy/a11y helpers
// localize all user-facing strings, badges, messages, fix hints, and displayed
// numbers in en-SA, bare ar and ar-SA (Arabic-Indic digits + RTL), and ar-AE
// (Latin digits + RTL) with zero English prose leakage in Arabic and bidi
// isolation for interpolated codes, ratios, and measurements. Production
// callers pass the display locale, an unknown locale forces no direction, and
// server reason codes, capability keys and details never reach the screen.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { cleanup, render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import {
  AR_STRINGS,
  EN_STRINGS,
  getFieldOpsStrings,
  resolveDirectionForLocale,
  resolveFieldOpsTextDirection,
  resolveLocaleCode,
} from "../../../apps/fieldops/src/i18n";
import {
  resolveNumberingSystem,
  STATIC_NUMERAL_SYSTEM,
} from "../../../apps/fieldops/src/numeral-system-policy";
import * as outboxScreenHelpers from "../../../apps/fieldops/src/screens/outbox-screen-helpers";
import {
  runA11yAudit,
  type A11yElement,
  type A11yFinding,
} from "../../../apps/fieldops/src/mobile-a11y-audit";
import {
  DEFAULT_MOBILE_LOCATION_TRACKING_POLICY,
  getDefaultMobileLocationTrackingPolicy,
  normalizeMobileLocationTrackingPolicy,
} from "../../../apps/fieldops/src/mobile-location-policy";
import {
  DEFAULT_REATTEMPT_SLOTS,
  buildReattemptSuggestions,
  getDefaultReattemptSlots,
} from "../../../apps/fieldops/src/mobile-reattempt-scheduler";
import { formatMobileNavDisabledReason } from "../../../apps/fieldops/src/mobile-shell-access";
import { resolveMobileShellMountDecision } from "../../../apps/fieldops/src/mobile-shell-cutover";
import {
  DEFAULT_MOBILE_ADDRESS_POLICY,
  getDefaultMobileAddressPolicy,
  normalizeMobileAddressPolicy,
  normalizeMobileCommunicationPolicy,
} from "../../../apps/fieldops/src/mobile-shell-policy";
import {
  extractCustomerName,
  extractOperationalContacts,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import { getTokensForTheme } from "../../../apps/fieldops/src/mobile-theme";
import { ThemeProvider } from "../../../apps/fieldops/src/mobile-theme-context";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import {
  buildMobileV2DriverApplicationFollowUp,
  getDefaultMobileV2DriverSignupRoleOptions,
  parseMobileV2DriverSignupRoleOptions,
  type MobileV2DriverApplicationStatus,
} from "../../../apps/fieldops/src/mobile-v2-driver-signup";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { A11yDiagnosticsPanel } from "../../../apps/fieldops/src/screens/A11yDiagnosticsPanel";
import { LocationScreen } from "../../../apps/fieldops/src/screens/LocationScreen";
import {
  MoreDashboardScreen,
  type MoreDashboardStats,
  type MoreDashboardStrings,
} from "../../../apps/fieldops/src/screens/MoreDashboardScreen";
import {
  OutboxClearDeadButton,
  OutboxEmptyState,
} from "../../../apps/fieldops/src/screens/OutboxScreen";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);
jest.mock("expo-location", () => ({
  getBackgroundPermissionsAsync: jest.fn(async () => ({ status: "denied", canAskAgain: true })),
  requestBackgroundPermissionsAsync: jest.fn(async () => ({ status: "granted", canAskAgain: true })),
}));

const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

const shellThemeValue = {
  tokens: getTokensForTheme("light", "web"),
  appliedTheme: "light" as const,
  mode: "light" as const,
  setMode: () => undefined,
};

function renderIn(locale: string, child: React.ReactElement) {
  return render(
    React.createElement(
      ThemeProvider,
      { value: shellThemeValue },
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

function collectVisibleAndAccessibleText(root: Element = document.body): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(root.querySelectorAll("[aria-label], [placeholder]"))) {
    const label = el.getAttribute("aria-label");
    if (label) values.push(label);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) values.push(placeholder);
  }
  return values;
}

function placeholdersOf(template: string): string[] {
  return Array.from(template.matchAll(/\{(\w+)\}/g), (match) => match[1]!).sort();
}

const PURE_PLACEHOLDER_TEMPLATES = new Set([
  "a11yDiagnostics.findingItem",
  "moreDashboard.codWithCurrency",
]);

const FIELDOPS_ROOT = resolve(__dirname, "../../../apps/fieldops");

function readFieldOpsSource(relativePath: string): string {
  return readFileSync(resolve(FIELDOPS_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
}

/** The argument text of every `callee(...)` call in `source`, matched by parenthesis depth. */
function callArgumentLists(source: string, callee: string): string[] {
  const lists: string[] = [];
  for (const match of source.matchAll(new RegExp(`\\b${callee}\\(`, "g"))) {
    // Skip the declaration itself; only calls count.
    if (/function\s+$/.test(source.slice(Math.max(0, (match.index ?? 0) - 20), match.index ?? 0))) continue;
    const start = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let index = start;
    while (index < source.length && depth > 0) {
      if (source[index] === "(") depth += 1;
      else if (source[index] === ")") depth -= 1;
      index += 1;
    }
    lists.push(source.slice(start, index - 1));
  }
  return lists;
}

/** Every leaf string of a catalog, keyed by dotted path. */
function flattenCatalog(value: unknown, prefix = ""): Array<[string, string]> {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    flattenCatalog(child, prefix ? `${prefix}.${key}` : key),
  );
}

const ARABIC_INDIC_DIGIT = /[٠-٩]/;

function makeA11yElement(overrides: Partial<A11yElement> = {}): A11yElement {
  return {
    tag: "Pressable",
    role: "button",
    accessibilityLabel: null,
    accessibilityRole: "button",
    accessibilityState: null,
    text: "",
    testID: "mobile-action",
    widthPx: 30,
    heightPx: 30,
    fontSize: 14,
    fgColor: "#bbbbbb",
    bgColor: "#ffffff",
    ...overrides,
  };
}

function makeApplicationStatus(
  overrides: Partial<MobileV2DriverApplicationStatus> = {},
): MobileV2DriverApplicationStatus {
  return {
    status: "pending",
    applicationState: "pending_review",
    participantTypeKey: "driver",
    reviewDecision: "",
    reviewedAt: "",
    inviteEmailSentAt: "",
    inviteRedirectTo: "",
    reviewReason: "",
    requestedDocuments: [],
    profileHandoff: {
      ready: false,
      organizationId: "",
      userId: "",
      participantProfileId: "",
      driverProfileId: "",
      fleetDriverStatus: "",
      fleetHandoffReady: false,
      fleetDocumentCount: 0,
      fleetComplianceEventCount: 0,
      inviteRedirectTo: "",
      inviteEmailSentAt: "",
    },
    ...overrides,
  };
}

describe("FieldOps final 12 legacy screens & helpers i18n (#302)", () => {
  const globalEnv = globalThis as { __DEV__?: boolean };
  let hadDev = false;
  let originalDev: boolean | undefined;

  beforeAll(() => {
    hadDev = Object.prototype.hasOwnProperty.call(globalEnv, "__DEV__");
    originalDev = globalEnv.__DEV__;
    globalEnv.__DEV__ = false;
  });

  afterAll(() => {
    if (hadDev) {
      globalEnv.__DEV__ = originalDev;
    } else {
      delete globalEnv.__DEV__;
    }
  });

  afterEach(() => {
    cleanup();
  });

  describe("EN/AR catalog parity & natural Arabic", () => {
    const sections = [
      "location",
      "navAccess",
      "a11yAudit",
      "a11yDiagnostics",
      "moreDashboard",
      "driverSignupDefaults",
      "shellCutover",
      "reattemptSlots",
      "shellSurface",
    ] as const;

    test.each(sections)("section %s has 1:1 EN/AR keys, placeholders, and zero Latin leakage in AR", (section) => {
      const enSection = EN_STRINGS[section] as Record<string, string>;
      const arSection = AR_STRINGS[section] as Record<string, string>;
      expect(Object.keys(arSection).sort()).toEqual(Object.keys(enSection).sort());

      for (const [key, enVal] of Object.entries(enSection)) {
        const arVal = arSection[key]!;
        expect(arVal.trim().length).toBeGreaterThan(0);
        expect(placeholdersOf(arVal)).toEqual(placeholdersOf(enVal));

        const arWithoutPlaceholders = arVal.replace(/\{\w+\}/g, "");
        expect(arWithoutPlaceholders).not.toMatch(/[A-Za-z]{2,}/);
        if (!PURE_PLACEHOLDER_TEMPLATES.has(`${section}.${key}`)) {
          expect(arWithoutPlaceholders).toMatch(/\p{Script=Arabic}/u);
          expect(arVal).not.toBe(enVal);
        }
      }
    });

    test("reuses existing catalog entries instead of duplicating them", () => {
      // Removed duplicates: trips.distanceKm / etaMinutes / etaDuration,
      // pickupsScreen.pickedRatio, detail.address and shell.unavailable own these values.
      for (const catalog of [EN_STRINGS, AR_STRINGS]) {
        expect(catalog).not.toHaveProperty("shellPolicy");
        for (const key of ["stopsRatio", "distanceKm", "durationMinutes", "durationHoursMinutes"]) {
          expect(catalog.moreDashboard).not.toHaveProperty(key);
        }
        for (const key of [
          "unavailableTitle",
          "unavailableBadge",
          "noAccessTitle",
          "noAccessBadge",
          "noAccessMessage",
          "unavailableForAccount",
        ]) {
          expect(catalog.navAccess).not.toHaveProperty(key);
        }
      }

      // No key this change adds repeats a value held elsewhere in the catalog.
      // Plural forms of one count share a family. A template with words is
      // compared with placeholder names ignored. A pure
      // format join such as "{amount} {currency}" or "{index}. {title}" carries its
      // meaning in the placeholder names, so it is compared with them.
      const hasWords = (text: string) => /\p{L}/u.test(text.replace(/\{\w+\}/g, ""));
      const normalize = (text: string) =>
        (hasWords(text) ? text.replace(/\{\w+\}/g, "{}") : text).trim().toLowerCase();
      const addedPrefixes = sections.filter((section) => section !== "location").map((section) => `${section}.`);
      const addedLocationKeys = new Set([
        "location.heartbeatLiveA11y",
        "location.heartbeatIdleA11y",
        "location.heartbeatLive",
        "location.heartbeatIdle",
        "location.requiredAccuracy",
        "location.captureLocation",
        "location.backgroundNotificationTitle",
        "location.backgroundNotificationBody",
      ]);
      const isAdded = (path: string) =>
        addedLocationKeys.has(path) || addedPrefixes.some((prefix) => path.startsWith(prefix));
      const pluralFamily = (path: string) => path.replace(/(Zero|One|Two|Few|Many|Other)$/, "");
      for (const catalog of [EN_STRINGS, AR_STRINGS]) {
        const leaves = flattenCatalog(catalog);
        for (const [path, value] of leaves) {
          if (!isAdded(path)) continue;
          const duplicates = leaves
            .filter(([other, otherValue]) => other !== path && normalize(otherValue) === normalize(value))
            .map(([other]) => other)
            .filter((other) => pluralFamily(other) !== pluralFamily(path))
            .filter((other) => !(catalog === AR_STRINGS && path === "shellSurface.customerFallback" && other === "accessScope.client"));
          expect({ path, duplicates }).toEqual({ path, duplicates: [] });
        }
      }
    });
  });

  describe("production callers pass the display locale", () => {
    const callerFiles = [
      "App.tsx",
      "src/mobile-v2-preview-screen.tsx",
      "src/mobile-background-location-lifecycle.ts",
      "src/mobile-v2-driver-signup-flow.tsx",
      "src/screens/MoreDashboardScreen.tsx",
    ];
    const sources = callerFiles.map((file) => [file, readFieldOpsSource(file)] as const);
    // The last argument of each call is the display locale threaded from App.tsx's
    // selectedLocaleMode or the Mobile V2 theme locale.
    const LOCALE_LAST_ARGUMENT = /,\s*(selectedLocaleMode|locale|displayLocale)\s*,?\s*$/;

    test.each([
      ["formatMobileNavDisabledReason", 2],
      ["normalizeMobileCommunicationPolicy", 2],
      ["normalizeMobileAddressPolicy", 1],
      ["normalizeMobileLocationTrackingPolicy", 1],
      ["normalizeLocationTrackingPolicyRow", 1],
      ["extractOperationalContacts", 1],
      ["extractCustomerName", 1],
      ["buildMobileV2DriverApplicationFollowUp", 1],
      ["runA11yAudit", 1],
      ["parseMobileV2DriverSignupRoleOptions", 0],
      ["resolveMobileShellMountDecision", 0],
      ["getDefaultMobileAddressPolicy", 0],
      ["getDefaultMobileLocationTrackingPolicy", 0],
      ["getDefaultReattemptSlots", 0],
      ["getDefaultMobileV2DriverSignupRoleOptions", 0],
    ] as const)("every production call of %s passes the locale (expected calls: %d)", (helper, expectedCalls) => {
      const calls = sources.flatMap(([file, source]) =>
        callArgumentLists(source, helper).map((args) => ({ file, args: args.trim() })),
      );
      expect(calls).toHaveLength(expectedCalls);
      for (const call of calls) {
        expect({ ...call, passesLocale: LOCALE_LAST_ARGUMENT.test(call.args) }).toEqual({
          ...call,
          passesLocale: true,
        });
      }
    });

    test("both background location tracking callers pass the display locale", () => {
      const calls = sources.flatMap(([file, source]) =>
        callArgumentLists(source, "useMobileBackgroundLocationTracking").map((args) => ({ file, args })),
      );
      expect(calls.map((call) => call.file).sort()).toEqual(["App.tsx", "src/mobile-v2-preview-screen.tsx"]);
      for (const call of calls) {
        expect({ file: call.file, passesLocale: /\blocale\b/.test(call.args) }).toEqual({
          file: call.file,
          passesLocale: true,
        });
      }
    });

    test.each([
      ["App.tsx", "OutboxClearDeadButton", 1],
      ["App.tsx", "OutboxEmptyState", 1],
      ["App.tsx", "LocationCaptureControls", 1],
      ["App.tsx", "OutboxScreen", 1],
      ["App.tsx", "LocationScreen", 1],
      ["App.tsx", "RouteSurfaceDetailExtensions", 1],
      ["src/screens/MoreDashboardScreen.tsx", "A11yDiagnosticsPanel", 1],
    ] as const)("%s renders every <%s> with a locale prop", (file, component, expectedElements) => {
      const source = readFieldOpsSource(file);
      const elements = Array.from(source.matchAll(new RegExp(`<${component}\\b[\\s\\S]*?/>`, "g")), (m) => m[0]);
      expect(elements).toHaveLength(expectedElements);
      for (const element of elements) expect(element).toMatch(/\blocale=\{/);
    });

    test("LocationScreen takes the locale explicitly instead of guessing it from the catalog object", () => {
      const source = readFieldOpsSource("src/screens/LocationScreen.tsx");
      expect(source).not.toContain("AR_STRINGS");
      expect(source).not.toMatch(/strings\s*===/);
      expect(source).toMatch(/\n\s*locale: string;/);
    });
  });

  describe("text direction for an unknown locale", () => {
    test("resolveFieldOpsTextDirection sets no direction without a locale and follows a known one", () => {
      expect(resolveFieldOpsTextDirection(undefined)).toEqual({ direction: {}, aligned: {} });
      expect(resolveFieldOpsTextDirection(null)).toEqual({ direction: {}, aligned: {} });
      expect(resolveFieldOpsTextDirection(" ")).toEqual({ direction: {}, aligned: {} });
      for (const locale of ["ar", "ar-SA", "ar-AE"]) {
        expect(resolveFieldOpsTextDirection(locale)).toEqual({
          direction: { writingDirection: "rtl" },
          aligned: { writingDirection: "rtl", textAlign: "right" },
        });
      }
      expect(resolveFieldOpsTextDirection("en-SA")).toEqual({
        direction: { writingDirection: "ltr" },
        aligned: { writingDirection: "ltr", textAlign: "left" },
      });
    });

    test.each([
      "src/screens/OutboxScreen.tsx",
      "src/screens/A11yDiagnosticsPanel.tsx",
      "src/screens/MoreDashboardScreen.tsx",
      "src/screens/LocationScreen.tsx",
    ])("%s never defaults its direction to LTR when the locale is unknown", (file) => {
      const source = readFieldOpsSource(file);
      expect(source).toContain("resolveFieldOpsTextDirection(");
      expect(source).not.toMatch(/locale\s*\?\?\s*"en"/);
      expect(source).not.toMatch(/resolveDirectionForLocale\(/);
      expect(source).not.toContain("{ writingDirection }");
    });
  });

  describe("Outbox empty state has one source", () => {
    test("the empty-state copy comes from the catalog in every language", () => {
      expect(outboxScreenHelpers).not.toHaveProperty("OUTBOX_EMPTY_STATE_TITLE");
      expect(outboxScreenHelpers).not.toHaveProperty("OUTBOX_EMPTY_STATE_DESCRIPTION");
      expect(typeof outboxScreenHelpers.hasDeadEntries).toBe("function");
      const source = readFieldOpsSource("src/screens/OutboxScreen.tsx");
      expect(source).not.toContain("OUTBOX_EMPTY_STATE_");
      expect(source).toContain("title={copy.emptyTitle}");
      expect(source).toContain("description={copy.emptyDescription}");
      expect(source).not.toMatch(/resolvedLocale === "ar"/);
    });
  });

  describe("mobile-shell-access.ts", () => {
    test("preserves EN defaults and localizes ar-SA / ar-AE / bare ar", () => {
      expect(formatMobileNavDisabledReason(null)).toEqual({
        title: "Unavailable",
        message: "This module is unavailable.",
        badge: "Unavailable",
      });
      expect(formatMobileNavDisabledReason(null, "en-SA")).toEqual({
        title: "Unavailable",
        message: "This module is unavailable.",
        badge: "Unavailable",
      });
      expect(formatMobileNavDisabledReason(null, "ar-SA")).toEqual({
        title: "غير متاح",
        message: "هذه الوحدة غير متاحة.",
        badge: "غير متاح",
      });
      expect(formatMobileNavDisabledReason("missing_capability:tasks.complete", "ar-AE")).toEqual({
        title: "لا توجد صلاحية",
        message: "لا يشمل دورك هذه الوحدة. اطلب صلاحية الوصول من المشغّل أو المشرف.",
        badge: "لا توجد صلاحية",
      });
      expect(
        formatMobileNavDisabledReason(
          { kind: "missing_capability", required_capability: "tasks.read" },
          "en-SA",
        ),
      ).toEqual({
        title: "No access",
        message: "Your role does not include this module. Ask your operator or supervisor for access.",
        badge: "No access",
      });
      expect(
        formatMobileNavDisabledReason(
          { kind: "missing_capability", required_capability: "tasks.read" },
          "ar-SA",
        ),
      ).toEqual({
        title: "لا توجد صلاحية",
        message: "لا يشمل دورك هذه الوحدة. اطلب صلاحية الوصول من المشغّل أو المشرف.",
        badge: "لا توجد صلاحية",
      });
      expect(
        formatMobileNavDisabledReason({ detail: "maintenance" }, "ar-AE"),
      ).toEqual({
        title: "غير متاح",
        message: "هذه الوحدة غير متاحة.",
        badge: "غير متاح",
      });
      expect(formatMobileNavDisabledReason({ reason: "unknown" }, "ar-SA")).toEqual({
        title: "غير متاح",
        message: "هذه الوحدة غير متاحة.",
        badge: "غير متاح",
      });
      expect(formatMobileNavDisabledReason("missing_capability", "ar")).toEqual({
        title: "لا توجد صلاحية",
        message: "لا يشمل دورك هذه الوحدة. اطلب صلاحية الوصول من المشغّل أو المشرف.",
        badge: "لا توجد صلاحية",
      });
      // Titles and badges reuse the shell's single "Unavailable" entry.
      for (const locale of ["en-SA", "ar"]) {
        const unavailable = getFieldOpsStrings(resolveLocaleCode(locale)).shell.unavailable;
        expect(formatMobileNavDisabledReason("maintenance", locale)).toMatchObject({
          title: unavailable,
          badge: unavailable,
        });
      }
    });

    // access_eval_capability_v1 (supabase/migrations/202601022113_access_control_policy_core.sql)
    // returns exactly these five denial reasons for a nav item. Each is an access
    // matter with its own next step, in every locale and in every payload form.
    const DENIAL_COPY = {
      missing_capability: {
        en: "Your role does not include this module. Ask your operator or supervisor for access.",
        ar: "لا يشمل دورك هذه الوحدة. اطلب صلاحية الوصول من المشغّل أو المشرف.",
      },
      no_capabilities: {
        en: "Your role has no permissions set up yet. Ask your operator or supervisor to set up your access.",
        ar: "لم تُحدَّد صلاحيات لدورك بعد. اطلب من المشغّل أو المشرف إعداد صلاحياتك.",
      },
      no_roles: {
        en: "Your account has no role yet. Ask your operator or supervisor to assign you one.",
        ar: "لم يُسنَد دور إلى حسابك بعد. اطلب من المشغّل أو المشرف إسناد دور لك.",
      },
      explicit_deny: {
        en: "Your organization's access rules block this module for your account. Ask your operator or supervisor if you need it.",
        ar: "تحظر قواعد الوصول في مؤسستك هذه الوحدة على حسابك. تواصل مع المشغّل أو المشرف إذا كنت تحتاج إليها.",
      },
      no_policy: {
        en: "Access to this module is not set up for your organization yet. Ask your operator or supervisor to set it up.",
        ar: "لم يُعَدّ الوصول إلى هذه الوحدة لمؤسستك بعد. اطلب من المشغّل أو المشرف إعداده.",
      },
    } as const;
    const DENIAL_LOCALES = ["en-SA", "ar", "ar-SA", "ar-AE"] as const;
    const DENIAL_FORMS: ReadonlyArray<readonly [string, (code: string) => unknown]> = [
      ["string", (code) => code],
      ["{ kind }", (code) => ({ kind: code })],
      ["{ code }", (code) => ({ code })],
      ["{ reason }", (code) => ({ reason: code })],
    ];
    const denialCases = (Object.keys(DENIAL_COPY) as Array<keyof typeof DENIAL_COPY>).flatMap((code) =>
      DENIAL_LOCALES.flatMap((locale) =>
        DENIAL_FORMS.map(([form, build]) => ({ code, locale, form, build })),
      ),
    );

    test.each(denialCases)(
      "denial reason $code in $form form shows its own access message in $locale",
      ({ code, locale, build }) => {
        const arabic = resolveLocaleCode(locale) === "ar";
        expect(formatMobileNavDisabledReason(build(code), locale)).toEqual({
          title: arabic ? "لا توجد صلاحية" : "No access",
          message: DENIAL_COPY[code][arabic ? "ar" : "en"],
          badge: arabic ? "لا توجد صلاحية" : "No access",
        });
      },
    );

    test.each(DENIAL_LOCALES)("the five denial reasons show five different messages in %s", (locale) => {
      const messages = Object.keys(DENIAL_COPY).map((code) => formatMobileNavDisabledReason(code, locale).message);
      expect(new Set(messages).size).toBe(5);
    });

    test.each(DENIAL_LOCALES)("an unknown reason shows the same generic copy in every form in %s", (locale) => {
      const arabic = resolveLocaleCode(locale) === "ar";
      const generic = {
        title: arabic ? "غير متاح" : "Unavailable",
        message: arabic ? "هذه الوحدة غير متاحة." : "This module is unavailable.",
        badge: arabic ? "غير متاح" : "Unavailable",
      };
      for (const [, build] of DENIAL_FORMS) {
        expect(formatMobileNavDisabledReason(build("unknown_code"), locale)).toEqual(generic);
      }
      expect(formatMobileNavDisabledReason({ detail: "Feature disabled by policy" }, locale)).toEqual(generic);
      expect(formatMobileNavDisabledReason({}, locale)).toEqual(generic);
    });

    test.each(["en-SA", "ar", "ar-SA", "ar-AE"])(
      "never shows server reason codes, capability keys or details in %s",
      (locale) => {
        const rawValues = [
          "maintenance",
          "explicit_deny",
          "no_roles",
          "no_policy",
          "no_capabilities",
          "missing_capability",
          "tasks.read",
          "tasks.complete",
          "finance.read",
          "Feature disabled by policy",
          "rpc_timeout",
        ];
        const reasons: unknown[] = [
          "maintenance",
          "explicit_deny",
          "no_roles",
          "no_policy",
          "no_capabilities",
          "missing_capability:tasks.complete",
          { kind: "missing_capability", required_capability: "tasks.read" },
          { capability_key: "finance.read" },
          { capability: "tasks.complete" },
          { code: "blocked", detail: "Feature disabled by policy" },
          { message: "maintenance" },
          { error: "rpc_timeout" },
          { reason: "explicit_deny" },
        ];
        for (const reason of reasons) {
          const copy = formatMobileNavDisabledReason(reason, locale);
          const shown = [copy.title, copy.message, copy.badge].join(" | ");
          for (const raw of rawValues) expect(shown).not.toContain(raw);
          if (resolveLocaleCode(locale) === "ar") {
            expect(shown).toMatch(/\p{Script=Arabic}/u);
            expect(shown).not.toMatch(/[A-Za-z]/);
          }
        }
      },
    );
  });

  describe("mobile-a11y-audit.ts", () => {
    test("formats all five audit rules in en-SA, ar-SA (Arabic-Indic), and ar-AE (Latin)", () => {
      const elements: A11yElement[] = [
        makeA11yElement(),
        makeA11yElement({
          accessibilityLabel: "إرسال",
          text: "إرسال",
          accessibilityState: { disabled: true },
          widthPx: 48,
          heightPx: 48,
          fgColor: "#111111",
          bgColor: "#ffffff",
          testID: "mobile-submit",
        }),
      ];

      const enFindings = runA11yAudit({ dom: { elements } }, "en-SA");
      const arSaFindings = runA11yAudit({ dom: { elements } }, "ar-SA");
      const arAeFindings = runA11yAudit({ dom: { elements } }, "ar-AE");
      const arFindings = runA11yAudit({ dom: { elements } }, "ar");

      const byId = (list: A11yFinding[], id: string) => list.find((item) => item.id === id)!;

      expect(byId(enFindings, "mobile-a11y.touch-target-too-small").message).toBe(
        "Interactive element is 30x30px; minimum is 44x44.",
      );
      expect(byId(arSaFindings, "mobile-a11y.touch-target-too-small").message).toBe(
        "أبعاد العنصر التفاعلي هي \u2068٣٠\u2069×\u2068٣٠\u2069 بكسل؛ والحد الأدنى المطلوب هو \u2068٤٤\u2069×\u2068٤٤\u2069 بكسل.",
      );
      expect(byId(arAeFindings, "mobile-a11y.touch-target-too-small").message).toBe(
        "أبعاد العنصر التفاعلي هي \u206830\u2069×\u206830\u2069 بكسل؛ والحد الأدنى المطلوب هو \u206844\u2069×\u206844\u2069 بكسل.",
      );
      // Bare `ar` follows the FieldOps numeral policy: Arabic-Indic digits.
      expect(resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, "ar")).toBe("arab");
      expect(byId(arFindings, "mobile-a11y.touch-target-too-small").message).toBe(
        "أبعاد العنصر التفاعلي هي \u2068٣٠\u2069×\u2068٣٠\u2069 بكسل؛ والحد الأدنى المطلوب هو \u2068٤٤\u2069×\u2068٤٤\u2069 بكسل.",
      );
      expect(byId(arFindings, "mobile-a11y.contrast-below-aa").message).toBe(
        "نسبة التباين \u2068١٫٩٢:١\u2069 أقل من الحد الأدنى المطلوب لمستوى التباين القياسي (\u2068٤٫٥:١\u2069).",
      );

      expect(byId(enFindings, "mobile-a11y.contrast-below-aa").message).toBe(
        "Contrast ratio 1.92:1 is below AA (4.5:1).",
      );
      expect(byId(arSaFindings, "mobile-a11y.contrast-below-aa").message).toBe(
        "نسبة التباين \u2068١٫٩٢:١\u2069 أقل من الحد الأدنى المطلوب لمستوى التباين القياسي (\u2068٤٫٥:١\u2069).",
      );
      expect(byId(arAeFindings, "mobile-a11y.contrast-below-aa").message).toBe(
        "نسبة التباين \u20681.92:1\u2069 أقل من الحد الأدنى المطلوب لمستوى التباين القياسي (\u20684.5:1\u2069).",
      );

      for (const finding of [...arSaFindings, ...arAeFindings, ...arFindings]) {
        expect(finding.message).toMatch(/\p{Script=Arabic}/u);
        expect(finding.message).not.toMatch(/[A-Za-z]{2,}/);
        expect(finding.fix_hint).toMatch(/\p{Script=Arabic}/u);
        expect(finding.fix_hint).not.toMatch(/[A-Za-z]{2,}/);
      }

      // Recognizes Arabic disabled qualifier as a valid visual cue.
      const arabicDisabledButton = makeA11yElement({
        accessibilityLabel: "إرسال (معطّل)",
        text: "إرسال",
        accessibilityState: { disabled: true },
        widthPx: 48,
        heightPx: 48,
        fgColor: "#111111",
        bgColor: "#ffffff",
      });
      expect(
        runA11yAudit({ dom: { elements: [arabicDisabledButton] } }, "ar-SA").find(
          (item) => item.id === "mobile-a11y.disabled-missing-cue",
        ),
      ).toBeUndefined();
    });
  });

  describe("mobile-v2-driver-signup.ts", () => {
    test("localizes default signup role options and follow-up titles in en-SA, ar-SA, ar-AE", () => {
      expect(getDefaultMobileV2DriverSignupRoleOptions("en-SA")[0]).toEqual({
        id: "last_mile_driver",
        icon: "truck",
        label: "Last-mile driver",
        sub: "Route delivery, POD, COD",
      });
      expect(parseMobileV2DriverSignupRoleOptions("", "ar-SA")[0]).toEqual({
        id: "last_mile_driver",
        icon: "truck",
        label: "سائق التوصيل للميل الأخير",
        sub: "توصيل المسارات، إثبات التسليم، الدفع عند الاستلام",
      });
      expect(parseMobileV2DriverSignupRoleOptions("invalid", "ar-AE")[0]).toEqual({
        id: "last_mile_driver",
        icon: "truck",
        label: "سائق التوصيل للميل الأخير",
        sub: "توصيل المسارات، إثبات التسليم، الدفع عند الاستلام",
      });

      const rejected = makeApplicationStatus({ status: "rejected", reviewReason: "expired_id" });
      const docs = makeApplicationStatus({
        applicationState: "additional_documents_requested",
        requestedDocuments: ["driver_license"],
      });
      const note = makeApplicationStatus({ reviewReason: "check_photo" });

      expect(buildMobileV2DriverApplicationFollowUp(rejected, "en-SA")?.title).toBe("Application rejected");
      expect(buildMobileV2DriverApplicationFollowUp(rejected, "ar-SA")?.title).toBe("تم رفض الطلب");
      expect(buildMobileV2DriverApplicationFollowUp(docs, "ar-AE")?.title).toBe("مستندات مطلوبة");
      expect(buildMobileV2DriverApplicationFollowUp(note, "ar-SA")?.title).toBe("ملاحظة المراجع");
    });
  });

  describe("mobile-shell-cutover.ts", () => {
    test("localizes active and blocked cutover decisions in en-SA, ar-SA, ar-AE", () => {
      expect(resolveMobileShellMountDecision({ v2_enabled: true, scope_type: "tenant" }, "en-SA")).toEqual({
        kind: "v2",
        badge: "V2 active",
        title: "Mobile V2 active",
        message: "The Mobile V2 runtime is enabled for this session.",
        scopeSummary: "tenant",
      });
      expect(resolveMobileShellMountDecision({ v2_enabled: true, scope_type: "tenant" }, "ar-SA")).toEqual({
        kind: "v2",
        badge: "النسخة المحدّثة نشطة",
        title: "النسخة المحدّثة من التطبيق نشطة",
        message: "بيئة تشغيل النسخة المحدّثة مفعّلة لهذه الجلسة.",
        scopeSummary: "tenant",
      });
      // The blocked message reuses the runtime blocker's entry instead of a copy.
      expect(resolveMobileShellMountDecision(null, "ar-AE")).toEqual({
        kind: "blocked",
        badge: "النسخة المحدّثة مطلوبة",
        title: "يلزم تفعيل النسخة المحدّثة",
        message: AR_STRINGS.runtimeBlocker.mobileV2UnavailableMessage,
        scopeSummary: "unresolved",
      });
      expect(resolveMobileShellMountDecision(null, "en-SA")).toEqual({
        kind: "blocked",
        badge: "V2 required",
        title: "Mobile V2 required",
        message:
          "Mobile V2 could not be confirmed for this account. Check the device connection or ask an operator to enable this tenant, then retry.",
        scopeSummary: "unresolved",
      });
      expect(EN_STRINGS.shellCutover).not.toHaveProperty("blockedMessage");
      expect(AR_STRINGS.shellCutover).not.toHaveProperty("blockedMessage");
    });
  });

  describe("mobile-shell-policy.ts", () => {
    test("preserves EN defaults and localizes default address label & localized policy maps", () => {
      expect(DEFAULT_MOBILE_ADDRESS_POLICY.fields[0]?.label).toBe("Address");
      expect(getDefaultMobileAddressPolicy("en-SA").fields[0]?.label).toBe("Address");
      expect(normalizeMobileAddressPolicy({}, "ar-SA").fields[0]?.label).toBe("العنوان");
      expect(normalizeMobileAddressPolicy({}, "ar-AE").fields[0]?.label).toBe("العنوان");
      expect(normalizeMobileAddressPolicy({}, "ar").fields[0]?.label).toBe(AR_STRINGS.detail.address);
      expect(getDefaultMobileAddressPolicy("en-SA").fields[0]?.label).toBe(EN_STRINGS.detail.address);

      const localizedAddress = normalizeMobileAddressPolicy(
        { fields: [{ key: "district", label: { en: "District", ar: "الحي" }, required: true }] },
        "ar-SA",
      );
      expect(localizedAddress.fields[0]?.label).toBe("الحي");

      const localizedComm = normalizeMobileCommunicationPolicy(
        {
          templates: [
            {
              id: "arrived",
              label: { en: "Arrived", ar: "وصلت إلى الموقع" },
              message: { en: "I am outside.", ar: "أنا عند الموقع." },
            },
          ],
        },
        "ar-AE",
      );
      expect(localizedComm.templates[0]).toEqual({
        id: "arrived",
        label: "وصلت إلى الموقع",
        message: "أنا عند الموقع.",
      });
    });
  });

  describe("mobile-reattempt-scheduler.ts", () => {
    test("preserves DEFAULT_REATTEMPT_SLOTS in EN and localizes default suggestions in ar-SA / ar-AE", () => {
      const now = Date.parse("2026-04-21T08:00:00.000Z");
      expect(DEFAULT_REATTEMPT_SLOTS.map((s) => s.label)).toEqual(["In 1 hour", "Tomorrow morning"]);
      expect(getDefaultReattemptSlots("ar-SA").map((s) => s.label)).toEqual([
        "خلال ساعة واحدة",
        "صباح الغد",
      ]);

      const enSlots = buildReattemptSuggestions({
        reasonKey: "customer_unavailable",
        policy: null,
        previousAttemptCount: 0,
        now,
        locale: "en-SA",
      });
      const arSaSlots = buildReattemptSuggestions({
        reasonKey: "customer_unavailable",
        policy: null,
        previousAttemptCount: 0,
        now,
        locale: "ar-SA",
      });
      const arAeSlots = buildReattemptSuggestions({
        reasonKey: "customer_unavailable",
        policy: null,
        previousAttemptCount: 0,
        now,
        locale: "ar-AE",
      });

      expect(enSlots.map((s) => s.label)).toEqual(["In 1 hour", "Tomorrow morning"]);
      expect(arSaSlots.map((s) => s.label)).toEqual(["خلال ساعة واحدة", "صباح الغد"]);
      expect(arAeSlots.map((s) => s.label)).toEqual(["خلال ساعة واحدة", "صباح الغد"]);
    });
  });

  describe("mobile-shell-surface-helpers.ts", () => {
    test("localizes fallback customer label in extractCustomerName and extractOperationalContacts", () => {
      expect(extractCustomerName({})).toBe("Customer");
      expect(extractCustomerName({}, "en-SA")).toBe("Customer");
      expect(extractCustomerName({}, "ar-SA")).toBe("العميل");
      expect(extractCustomerName({}, "ar-AE")).toBe("العميل");
      expect(extractCustomerName({}, "ar")).toBe("العميل");

      const phoneOnly = { phone_number: "+966500000001" };
      expect(extractOperationalContacts(phoneOnly, null, "en-SA").customer?.label).toBe("Customer");
      expect(extractOperationalContacts(phoneOnly, null, "ar-SA").customer?.label).toBe("العميل");
      expect(extractOperationalContacts(phoneOnly, null, "ar-AE").customer?.label).toBe("العميل");
    });
  });

  describe("mobile-location-policy.ts", () => {
    test("preserves EN defaults and localizes default background notification title and body", () => {
      expect(DEFAULT_MOBILE_LOCATION_TRACKING_POLICY.backgroundNotificationTitle).toBe(
        "Fieldops location tracking",
      );
      expect(DEFAULT_MOBILE_LOCATION_TRACKING_POLICY.backgroundNotificationBody).toBe(
        "Fieldops captures location updates for operational tasks.",
      );

      const arSa = normalizeMobileLocationTrackingPolicy({}, "ar-SA");
      const arAe = getDefaultMobileLocationTrackingPolicy("ar-AE");
      expect(arSa.backgroundNotificationTitle).toBe("تتبّع الموقع في تطبيق العمليات الميدانية");
      expect(arSa.backgroundNotificationBody).toBe("يلتقط التطبيق تحديثات الموقع لتنفيذ المهام التشغيلية.");
      expect(arAe.backgroundNotificationTitle).toBe("تتبّع الموقع في تطبيق العمليات الميدانية");
      expect(arAe.backgroundNotificationBody).toBe("يلتقط التطبيق تحديثات الموقع لتنفيذ المهام التشغيلية.");
      expect(normalizeMobileLocationTrackingPolicy({}, "ar").backgroundNotificationTitle).toBe(
        "تتبّع الموقع في تطبيق العمليات الميدانية",
      );
    });
  });

  describe("A11yDiagnosticsPanel.tsx", () => {
    const sampleFindings: A11yFinding[] = [
      { id: "1", severity: "critical", criterion: "4.1.2", message: "ملاحظة حرجة", target: null, fix_hint: "" },
      { id: "2", severity: "major", criterion: "2.5.5", message: "ملاحظة رئيسية ١", target: null, fix_hint: "" },
      { id: "3", severity: "major", criterion: "1.4.3", message: "ملاحظة رئيسية ٢", target: null, fix_hint: "" },
      { id: "4", severity: "minor", criterion: "4.1.2", message: "ملاحظة طفيفة", target: null, fix_hint: "" },
    ];

    test.each([
      {
        locale: "en-SA",
        title: "A11y diagnostics",
        count: "4 findings",
        critical: "1",
        major: "2",
        minor: "1",
        criticalLabel: "Critical",
        majorLabel: "Major",
        minorLabel: "Minor",
        refresh: "Refresh audit",
        refreshA11y: "Refresh accessibility audit",
        panelA11y: "Accessibility diagnostics panel",
        firstItemPrefix: "1. ",
      },
      {
        locale: "ar-SA",
        title: "تشخيص إمكانية الوصول",
        count: "\u2068٤\u2069 ملاحظات",
        critical: "١",
        major: "٢",
        minor: "١",
        criticalLabel: "حرج",
        majorLabel: "رئيسي",
        minorLabel: "طفيف",
        refresh: "تحديث الفحص",
        refreshA11y: "تحديث فحص إمكانية الوصول",
        panelA11y: "لوحة تشخيص إمكانية الوصول",
        firstItemPrefix: "\u2068١\u2069. ",
      },
      {
        locale: "ar-AE",
        title: "تشخيص إمكانية الوصول",
        count: "\u20684\u2069 ملاحظات",
        critical: "1",
        major: "2",
        minor: "1",
        criticalLabel: "حرج",
        majorLabel: "رئيسي",
        minorLabel: "طفيف",
        refresh: "تحديث الفحص",
        refreshA11y: "تحديث فحص إمكانية الوصول",
        panelA11y: "لوحة تشخيص إمكانية الوصول",
        firstItemPrefix: "\u20681\u2069. ",
      },
      {
        locale: "ar",
        title: "تشخيص إمكانية الوصول",
        count: "\u2068٤\u2069 ملاحظات",
        critical: "١",
        major: "٢",
        minor: "١",
        criticalLabel: "حرج",
        majorLabel: "رئيسي",
        minorLabel: "طفيف",
        refresh: "تحديث الفحص",
        refreshA11y: "تحديث فحص إمكانية الوصول",
        panelA11y: "لوحة تشخيص إمكانية الوصول",
        firstItemPrefix: "\u2068١\u2069. ",
      },
    ])("renders findings and severity counters in $locale", (tc) => {
      const view = renderIn(
        tc.locale,
        React.createElement(A11yDiagnosticsPanel, {
          findings: sampleFindings,
          onRefresh: () => undefined,
          locale: tc.locale,
        }),
      );

      expect(view.getByTestId("a11y-diagnostics-panel").getAttribute("aria-label")).toBe(tc.panelA11y);
      expect(view.getByText(tc.title)).toBeTruthy();
      expect(view.getByTestId("a11y-diagnostics-finding-count").textContent).toBe(tc.count);
      expect(view.getByTestId("a11y-diagnostics-severity-critical").textContent).toBe(
        `${tc.critical}${tc.criticalLabel}`,
      );
      expect(view.getByTestId("a11y-diagnostics-severity-major").textContent).toBe(
        `${tc.major}${tc.majorLabel}`,
      );
      expect(view.getByTestId("a11y-diagnostics-severity-minor").textContent).toBe(
        `${tc.minor}${tc.minorLabel}`,
      );
      expect(view.getByTestId("a11y-diagnostics-finding-0").textContent?.startsWith(tc.firstItemPrefix)).toBe(
        true,
      );
      expect(view.getByTestId("a11y-diagnostics-refresh").getAttribute("aria-label")).toBe(tc.refreshA11y);
      expect(view.getByText(tc.refresh)).toBeTruthy();

      if (resolveLocaleCode(tc.locale) === "ar") {
        const latin = collectVisibleAndAccessibleText(view.container).filter((text) =>
          /[A-Za-z]{2,}/.test(text),
        );
        expect(latin).toEqual([]);
      }
    });

    test("renders clean empty state in en-SA and ar-SA", () => {
      const enView = renderIn(
        "en-SA",
        React.createElement(A11yDiagnosticsPanel, { findings: [], onRefresh: () => undefined, locale: "en-SA" }),
      );
      expect(enView.getByTestId("a11y-diagnostics-empty").textContent).toBe("No findings — audit clean.");
      expect(enView.getByTestId("a11y-diagnostics-finding-count").textContent).toBe("0 findings");
      cleanup();

      const arView = renderIn(
        "ar-SA",
        React.createElement(A11yDiagnosticsPanel, { findings: [], onRefresh: () => undefined, locale: "ar-SA" }),
      );
      expect(arView.getByTestId("a11y-diagnostics-empty").textContent).toBe("لا توجد ملاحظات — الفحص سليم.");
      expect(arView.getByTestId("a11y-diagnostics-finding-count").textContent).toBe("\u2068٠\u2069 ملاحظات");
    });
  });

  describe("LocationScreen.tsx", () => {
    test.each([
      {
        locale: "en-SA",
        idle: "Idle",
        idleA11y: "No recent location capture",
        required: "Required: 75m",
        allowBg: "Allow background location",
        capture: "Capture location",
        working: "Working...",
      },
      {
        locale: "ar-SA",
        idle: "خامل",
        idleA11y: "لم يُلتقط الموقع مؤخرًا",
        required: "الدقة المطلوبة: \u2068٧٥\u2069 م",
        allowBg: "السماح بالوصول إلى الموقع في الخلفية",
        capture: "التقاط الموقع",
        working: "جارٍ التنفيذ...",
      },
      {
        locale: "ar-AE",
        idle: "خامل",
        idleA11y: "لم يُلتقط الموقع مؤخرًا",
        required: "الدقة المطلوبة: \u206875\u2069 م",
        allowBg: "السماح بالوصول إلى الموقع في الخلفية",
        capture: "التقاط الموقع",
        working: "جارٍ التنفيذ...",
      },
      {
        locale: "ar",
        idle: "خامل",
        idleA11y: "لم يُلتقط الموقع مؤخرًا",
        required: "الدقة المطلوبة: \u2068٧٥\u2069 م",
        allowBg: "السماح بالوصول إلى الموقع في الخلفية",
        capture: "التقاط الموقع",
        working: "جارٍ التنفيذ...",
      },
    ])("renders heartbeat, accuracy threshold, and capture CTAs in $locale", (tc) => {
      const strings = getFieldOpsStrings(resolveLocaleCode(tc.locale));
      const baseProps = {
        strings,
        locale: tc.locale,
        locationPolicy: { maxAccuracyM: 200 },
        geofenceAccuracyThresholdM: 75,
        backgroundPolicyEnabled: true,
        backgroundGranted: false,
        openSystemSettingsSafe: async () => true,
        onUpgrade: async () => null,
        onCapture: async () => 15,
        captureButton: { accessibilityRole: "button" as const },
      };

      const idleView = renderIn(
        tc.locale,
        React.createElement(LocationScreen, { ...baseProps, capturing: false }),
      );
      expect(idleView.getByTestId("mobile-location-heartbeat").getAttribute("aria-label")).toBe(tc.idleA11y);
      expect(idleView.getByText(tc.idle)).toBeTruthy();
      expect(idleView.getByText(tc.required)).toBeTruthy();
      expect(idleView.getByText(tc.allowBg)).toBeTruthy();
      expect(idleView.getByText(tc.capture)).toBeTruthy();
      if (resolveLocaleCode(tc.locale) === "ar") {
        const latin = collectVisibleAndAccessibleText(idleView.container).filter((text) =>
          /[A-Za-z]{2,}/.test(text),
        );
        expect(latin).toEqual([]);
      }
      cleanup();

      const busyView = renderIn(
        tc.locale,
        React.createElement(LocationScreen, { ...baseProps, capturing: true }),
      );
      expect(busyView.getByText(tc.working)).toBeTruthy();
    });
  });

  describe("MoreDashboardScreen.tsx", () => {
    const sampleStats: MoreDashboardStats = {
      stopsCompletedToday: 8,
      stopsTotalToday: 12,
      codCollectedToday: 125.5,
      currency: "SAR",
      distanceKmToday: 14.2,
      activeShiftMinutes: 135,
      outboxPending: 3,
      lastSyncedAt: "10:15",
    };

    const enDashboardStrings: MoreDashboardStrings = {
      title: "More",
      subtitle: "Shift overview",
      stats_title: "Today",
      stat_stops_today: "Stops",
      stat_cod_today: "COD",
      stat_distance_today: "Distance",
      stat_shift_duration: "Shift",
      stat_outbox_pending: "Outbox",
      stat_last_sync: "Last sync",
      section_preferences: "Preferences",
      section_help: "Help",
      shift_controls: "Shift controls",
      account: "Account",
      sign_out: "Sign out",
      help_center: "Help center",
      report_issue: "Report issue",
      app_version: (v: string) => `v${v}`,
    };

    const arDashboardStrings: MoreDashboardStrings = {
      title: "المزيد",
      subtitle: "ملخص الوردية",
      stats_title: "اليوم",
      stat_stops_today: "المحطات",
      stat_cod_today: "الدفع عند الاستلام",
      stat_distance_today: "المسافة",
      stat_shift_duration: "مدة الوردية",
      stat_outbox_pending: "صندوق الصادر",
      stat_last_sync: "آخر مزامنة",
      section_preferences: "التفضيلات",
      section_help: "المساعدة",
      shift_controls: "التحكم في الوردية",
      account: "الحساب",
      sign_out: "تسجيل الخروج",
      help_center: "مركز المساعدة",
      report_issue: "الإبلاغ عن مشكلة",
      app_version: (v: string) => `الإصدار ${v}`,
    };

    test.each([
      {
        locale: "en-SA",
        strings: enDashboardStrings,
        stops: "8/12",
        cod: "125.50 SAR",
        distance: "14.2 km",
        shift: "2h 15m",
        outbox: "3",
        startShift: "Start shift",
        endShift: "End shift",
      },
      {
        locale: "ar-SA",
        strings: arDashboardStrings,
        stops: "\u2068٨\u2069/\u2068١٢\u2069",
        cod: "\u2068١٢٥٫٥٠\u2069 \u2068SAR\u2069",
        distance: "\u2068١٤٫٢\u2069 كم",
        shift: "\u2068٢\u2069 س \u2068١٥\u2069 د",
        outbox: "٣",
        startShift: "بدء الوردية",
        endShift: "إنهاء الوردية",
      },
      {
        locale: "ar-AE",
        strings: arDashboardStrings,
        stops: "\u20688\u2069/\u206812\u2069",
        cod: "\u2068125.50\u2069 \u2068SAR\u2069",
        distance: "\u206814.2\u2069 كم",
        shift: "\u20682\u2069 س \u206815\u2069 د",
        outbox: "3",
        startShift: "بدء الوردية",
        endShift: "إنهاء الوردية",
      },
      {
        locale: "ar",
        strings: arDashboardStrings,
        stops: "\u2068٨\u2069/\u2068١٢\u2069",
        cod: "\u2068١٢٥٫٥٠\u2069 \u2068SAR\u2069",
        distance: "\u2068١٤٫٢\u2069 كم",
        shift: "\u2068٢\u2069 س \u2068١٥\u2069 د",
        outbox: "٣",
        startShift: "بدء الوردية",
        endShift: "إنهاء الوردية",
      },
    ])("renders localized shift controls and formatted metrics in $locale", (tc) => {
      const baseProps = {
        stats: sampleStats,
        userEmail: "driver@example.invalid",
        roleLabel: resolveLocaleCode(tc.locale) === "ar" ? "سائق" : "Driver",
        tenantLabel: null,
        appVersion: "2.0.0",
        onStartShift: () => undefined,
        onEndShift: () => undefined,
        onSignOut: () => undefined,
        onOpenSettings: () => undefined,
        onOpenHelp: () => undefined,
        onReportIssue: () => undefined,
        strings: tc.strings,
      };

      const startView = renderIn(
        tc.locale,
        React.createElement(MoreDashboardScreen, { ...baseProps, shiftActive: false }),
      );
      expect(startView.getByTestId("more-dashboard-stat-stops").textContent).toContain(tc.stops);
      expect(startView.getByTestId("more-dashboard-stat-cod").textContent).toContain(tc.cod);
      expect(startView.getByTestId("more-dashboard-stat-distance").textContent).toContain(tc.distance);
      expect(startView.getByTestId("more-dashboard-stat-shift").textContent).toContain(tc.shift);
      expect(startView.getByTestId("more-dashboard-outbox").textContent).toContain(tc.outbox);
      expect(startView.getByTestId("more-dashboard-action-shift").textContent).toContain(tc.startShift);
      if (resolveLocaleCode(tc.locale) === "ar" && tc.locale !== "ar-AE") {
        expect(startView.getByTestId("more-dashboard-stat-stops").textContent).toMatch(ARABIC_INDIC_DIGIT);
        expect(startView.getByTestId("more-dashboard-stat-stops").textContent).not.toMatch(/[0-9]/);
      }
      cleanup();

      const endView = renderIn(
        tc.locale,
        React.createElement(MoreDashboardScreen, { ...baseProps, shiftActive: true }),
      );
      expect(endView.getByTestId("more-dashboard-action-shift").textContent).toContain(tc.endShift);
    });
  });

  describe("OutboxScreen.tsx", () => {
    test.each([
      {
        locale: "en-SA",
        emptyTitle: "All caught up",
        emptyDesc: "Actions you take offline appear here until synced.",
        clearDead: "Clear dead",
      },
      {
        locale: "ar-SA",
        emptyTitle: "لا توجد إجراءات معلّقة",
        emptyDesc: "تظهر هنا الإجراءات التي تنفذها دون اتصال حتى تتم مزامنتها.",
        clearDead: "مسح الإدخالات غير القابلة لإعادة المحاولة",
      },
      {
        locale: "ar-AE",
        emptyTitle: "لا توجد إجراءات معلّقة",
        emptyDesc: "تظهر هنا الإجراءات التي تنفذها دون اتصال حتى تتم مزامنتها.",
        clearDead: "مسح الإدخالات غير القابلة لإعادة المحاولة",
      },
      {
        locale: "ar",
        emptyTitle: "لا توجد إجراءات معلّقة",
        emptyDesc: "تظهر هنا الإجراءات التي تنفذها دون اتصال حتى تتم مزامنتها.",
        clearDead: "مسح الإدخالات غير القابلة لإعادة المحاولة",
      },
    ])("renders localized OutboxEmptyState and OutboxClearDeadButton in $locale", (tc) => {
      const emptyView = renderIn(tc.locale, React.createElement(OutboxEmptyState, {}));
      expect(emptyView.getByTestId("mobile-outbox-empty-state-title").textContent).toBe(tc.emptyTitle);
      expect(emptyView.getByTestId("mobile-outbox-empty-state-description").textContent).toBe(tc.emptyDesc);
      cleanup();

      const deadView = renderIn(
        tc.locale,
        React.createElement(OutboxClearDeadButton, {
          entries: [{ status: "dead" }],
          onPress: () => undefined,
          accessibility: { accessibilityRole: "button" },
          style: {},
          textStyle: {},
        }),
      );
      expect(deadView.getByText(tc.clearDead)).toBeTruthy();
      if (resolveLocaleCode(tc.locale) === "ar") {
        const latin = collectVisibleAndAccessibleText(deadView.container).filter((text) =>
          /[A-Za-z]{2,}/.test(text),
        );
        expect(latin).toEqual([]);
      }
      cleanup();

      const hiddenView = renderIn(
        tc.locale,
        React.createElement(OutboxClearDeadButton, {
          entries: [{ status: "queued" }],
          onPress: () => undefined,
          accessibility: { accessibilityRole: "button" },
          style: {},
          textStyle: {},
        }),
      );
      expect(hiddenView.queryByText(tc.clearDead)).toBeNull();
    });

    test("an explicit locale prop wins over the theme and picks the catalog copy", () => {
      const view = renderIn(
        "en-SA",
        React.createElement(
          React.Fragment,
          null,
          React.createElement(OutboxEmptyState, { locale: "ar" }),
          React.createElement(OutboxClearDeadButton, {
            entries: [{ status: "dead" }],
            onPress: () => undefined,
            locale: "ar",
            accessibility: { accessibilityRole: "button" },
            style: {},
            textStyle: {},
          }),
        ),
      );
      expect(view.getByTestId("mobile-outbox-empty-state-title").textContent).toBe(AR_STRINGS.outbox.emptyTitle);
      expect(view.getByText(AR_STRINGS.outbox.clearDead)).toBeTruthy();
    });
  });
});
