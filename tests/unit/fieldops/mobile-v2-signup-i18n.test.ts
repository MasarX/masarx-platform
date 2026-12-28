/** @jest-environment jsdom */
// #302: FieldOps V2 Signup screen and Driver Signup flow localize all visible
// labels, placeholders, step copy, confirmation states, and accessible names
// in EN, ar-SA (Arabic-Indic digits + RTL), and ar-AE (Latin digits + RTL)
// with zero English prose leakage in Arabic and bidi isolation for phone
// numbers, emails, OTPs, and request/profile identifiers.
import * as React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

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
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  readMobileV2DriverApplicationStatus,
  submitMobileV2DriverSignup,
  type MobileV2DriverApplicationStatus,
  type MobileV2DriverSignupResult,
} from "../../../apps/fieldops/src/mobile-v2-driver-signup";
import { MobileV2DriverSignupFlow } from "../../../apps/fieldops/src/mobile-v2-driver-signup-flow";
import {
  MobileV2SignupScreen,
  type MobileV2SignupRoleOption,
} from "../../../apps/fieldops/src/mobile-v2-signup-screen";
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
jest.mock("../../../apps/fieldops/src/mobile-v2-driver-signup", () => {
  const actual = jest.requireActual("../../../apps/fieldops/src/mobile-v2-driver-signup");
  return {
    ...actual,
    submitMobileV2DriverSignup: jest.fn(),
    readMobileV2DriverApplicationStatus: jest.fn(),
  };
});

const mockSubmitSignup = submitMobileV2DriverSignup as jest.MockedFunction<
  typeof submitMobileV2DriverSignup
>;
const mockReadStatus = readMobileV2DriverApplicationStatus as jest.MockedFunction<
  typeof readMobileV2DriverApplicationStatus
>;

const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

const EN_ROLES: ReadonlyArray<MobileV2SignupRoleOption> = [
  { id: "driver", icon: "truck", label: "Driver", sub: "Route delivery, POD, COD" },
];
const AR_ROLES: ReadonlyArray<MobileV2SignupRoleOption> = [
  { id: "driver", icon: "truck", label: "سائق", sub: "توصيل المسارات وإثبات التسليم" },
];

const ALLOWED_LATIN_PATTERNS = new Set([
  EN_STRINGS.auth.signupEmailPlaceholder,
  AR_STRINGS.signupScreen.employeeIdPlaceholder,
]);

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

function untranslatedLatin(allowedExtra: ReadonlyArray<string> = []): string[] {
  const allowed = new Set([...ALLOWED_LATIN_PATTERNS, ...allowedExtra]);
  return collectVisibleAndAccessibleText().filter(
    (value) => !allowed.has(value) && /[A-Za-z]{2,}/.test(value),
  );
}

function buildStatus(
  overrides: Partial<MobileV2DriverApplicationStatus> = {},
): MobileV2DriverApplicationStatus {
  return {
    status: "approved",
    applicationState: "approved",
    participantTypeKey: "freelancer_driver",
    reviewDecision: "approved",
    reviewedAt: "2026-12-07T08:00:00.000Z",
    inviteEmailSentAt: "2026-12-07T08:01:00.000Z",
    inviteRedirectTo: "https://example.invalid/auth/callback",
    reviewReason: "",
    requestedDocuments: [],
    profileHandoff: {
      ready: true,
      organizationId: "org-1",
      userId: "user-1",
      participantProfileId: "PRF-1042",
      driverProfileId: "drv-1",
      fleetDriverStatus: "active",
      fleetHandoffReady: true,
      fleetDocumentCount: 1,
      fleetComplianceEventCount: 1,
      inviteRedirectTo: "https://example.invalid/auth/callback",
      inviteEmailSentAt: "2026-12-07T08:01:00.000Z",
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("FieldOps i18n catalog parity for Signup screen and Driver Signup flow (#302)", () => {
  test.each(["signupScreen", "driverSignupFlow"] as const)(
    "EN and AR catalogs define identical keys and placeholders for %s",
    (section) => {
      const en = EN_STRINGS[section] as Readonly<Record<string, string>>;
      const ar = AR_STRINGS[section] as Readonly<Record<string, string>>;
      expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
      for (const [key, value] of Object.entries(ar)) {
        const enValue = en[key] ?? "";
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toMatch(/\?{2,}/);
        const enPlaceholders = [...enValue.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        const arPlaceholders = [...value.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort();
        expect(arPlaceholders).toEqual(enPlaceholders);
        if (key === "employeeIdPlaceholder") {
          expect(value).toContain("أو");
          expect(value).not.toMatch(/\bor\b/i);
        } else {
          expect(value.replace(/\{[A-Za-z0-9_]+\}/g, "")).not.toMatch(/[A-Za-z]{2,}/);
        }
      }
    },
  );
});

describe("MobileV2SignupScreen localization (#302)", () => {
  const baseHandlers = {
    onPhoneChange: jest.fn(),
    onOtpChange: jest.fn(),
    onNameChange: jest.fn(),
    onEmailChange: jest.fn(),
    onOrganizationNameChange: jest.fn(),
    onEmployeeIdChange: jest.fn(),
    onToggleRole: jest.fn(),
    onBack: jest.fn(),
    onSubmit: jest.fn(),
    onResend: jest.fn(),
  };

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false],
    ["ar-SA", AR_STRINGS, "rtl", true],
    ["ar-AE", AR_STRINGS, "rtl", true],
  ] as const)(
    "renders localized phone step with theme-context locale fallback and LTR phone input in %s",
    (locale, strings, dir, assertNoLatin) => {
      const copy = strings.signupScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2SignupScreen, {
          theme,
          step: "phone",
          phone: "",
          otp: "",
          name: "",
          employeeId: "",
          selectedRoleIds: [],
          roleOptions: assertNoLatin ? AR_ROLES : EN_ROLES,
          ...baseHandlers,
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.phoneLabel);
      expect(joined).toContain(copy.phonePlaceholder);
      expect(joined).toContain(copy.phoneWhyTitle);
      expect(joined).toContain(copy.phoneWhyBody);
      expect(joined).toContain(copy.continueCta);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const phoneInput = screen.getByRole("textbox", { name: copy.phoneLabel });
      expect(phoneInput).toBeTruthy();

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false, false, "6"],
    ["ar-SA", AR_STRINGS, "rtl", true, false, "٦"],
    ["ar-AE", AR_STRINGS, "rtl", true, true, "6"],
  ] as const)(
    "renders localized OTP step with locale digits, FxLtrText phone isolation, and resend copy in %s",
    (locale, strings, dir, assertNoLatin, assertLatinDigits, expectedDigits) => {
      const copy = strings.signupScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2SignupScreen, {
          theme,
          locale,
          step: "otp",
          phone: "+1 202 555 0123",
          otp: "",
          name: "",
          employeeId: "",
          selectedRoleIds: [],
          roleOptions: assertNoLatin ? AR_ROLES : EN_ROLES,
          autoFillHint: assertNoLatin ? "لم يصلك الرمز؟" : "Didn't get it?",
          ...baseHandlers,
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(
        formatFieldOpsTemplate(
          copy.otpSentPrefix,
          { digits: formatMobileV2Number(6, locale) },
          locale,
        ),
      );
      expect(joined).toContain(expectedDigits);
      expect(joined).toContain(strings.login.otpLabel);
      expect(joined).toContain(strings.login.resendCode);
      expect(joined).toContain(copy.continueCta);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const phoneNode = screen.getByText("+1 202 555 0123");
      expect(phoneNode.getAttribute("dir")).toBe("ltr");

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
    ["en-SA", EN_STRINGS, "ltr", false],
    ["ar-SA", AR_STRINGS, "rtl", true],
    ["ar-AE", AR_STRINGS, "rtl", true],
  ] as const)(
    "renders localized profile step labels, placeholders, role accessibility names, and CTA in %s",
    (locale, strings, dir, assertNoLatin) => {
      const copy = strings.signupScreen;
      const view = renderIn(
        locale,
        React.createElement(MobileV2SignupScreen, {
          theme,
          locale,
          step: "profile",
          phone: "+1 202 555 0123",
          otp: "123456",
          name: "",
          email: "",
          organizationName: "",
          employeeId: "",
          selectedRoleIds: ["driver"],
          roleOptions: assertNoLatin ? AR_ROLES : EN_ROLES,
          ...baseHandlers,
        }),
      );

      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.fullNameLabel);
      expect(joined).toContain(copy.fullNamePlaceholder);
      expect(joined).toContain(copy.fullNameA11y);
      expect(joined).toContain(strings.auth.signupEmailLabel);
      expect(joined).toContain(strings.auth.signupEmailPlaceholder);
      expect(joined).toContain(copy.organizationLabel);
      expect(joined).toContain(copy.organizationPlaceholder);
      expect(joined).toContain(copy.organizationA11y);
      expect(joined).toContain(copy.employeeIdLabel);
      expect(joined).toContain(copy.employeeIdPlaceholder);
      expect(joined).toContain(copy.employeeIdA11y);
      expect(joined).toContain(copy.rolesHeading);
      expect(joined).toContain(copy.rolesHint);
      expect(joined).toContain(copy.profileSubmitCta);
      expect(joined).toContain(copy.profileSubmitA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      const roleLabel = assertNoLatin ? AR_ROLES[0]!.label : EN_ROLES[0]!.label;
      const expectedRoleA11y = formatFieldOpsTemplate(
        copy.roleOptionA11y,
        { label: roleLabel },
        locale,
      );
      expect(screen.getByRole("checkbox", { name: expectedRoleA11y })).toBeTruthy();

      if (assertNoLatin) {
        expect(untranslatedLatin()).toEqual([]);
      } else {
        expect(joined).not.toMatch(/[\u2068\u2069]/);
      }
    },
  );
});

describe("MobileV2DriverSignupFlow localization (#302)", () => {
  async function completeSignupFlow(locale: string, isArabic: boolean) {
    const strings = isArabic ? AR_STRINGS : EN_STRINGS;
    const signupCopy = strings.signupScreen;
    const flowCopy = strings.driverSignupFlow;

    const view = renderIn(
      locale,
      React.createElement(MobileV2DriverSignupFlow, {
        theme,
        signupEndpoint: "http://127.0.0.1:57429/functions/v1/driver-signup-intake",
        statusEndpoint: "http://127.0.0.1:57429/functions/v1/driver-application-status",
        anonKey: "anon-key",
        origin: "http://127.0.0.1:3333",
        roleOptions: isArabic ? AR_ROLES : EN_ROLES,
        onBack: jest.fn(),
      }),
    );

    expect(screen.getByRole("button", { name: flowCopy.backToSignIn })).toBeTruthy();

    // No organization yet, so no country code is assumed.
    expect((screen.getByLabelText(signupCopy.phoneLabel) as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText(signupCopy.phoneLabel), {
      target: { value: "+12025550123" },
    });
    fireEvent.click(screen.getByRole("button", { name: signupCopy.continueCta }));

    expect(screen.getByRole("button", { name: flowCopy.backToMobileNumberA11y })).toBeTruthy();
    expect(collectVisibleAndAccessibleText().join(" ")).toContain(strings.shell.back);

    fireEvent.change(screen.getByLabelText(signupCopy.fullNameA11y), {
      target: { value: isArabic ? "سائق تجريبي" : "Driver Applicant" },
    });
    fireEvent.change(screen.getByLabelText(strings.auth.signupEmailLabel), {
      target: { value: "account@example.com" },
    });
    fireEvent.change(screen.getByLabelText(signupCopy.organizationA11y), {
      target: { value: isArabic ? "شبكة سائقي الرياض" : "Riyadh Driver Network" },
    });
    fireEvent.change(screen.getByLabelText(signupCopy.employeeIdA11y), {
      target: { value: "DRV-1042" },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: flowCopy.submitApplicationA11y }));
    });

    return view;
  }

  test.each([
    ["en-SA", EN_STRINGS, "ltr", false],
    ["ar-SA", AR_STRINGS, "rtl", true],
    ["ar-AE", AR_STRINGS, "rtl", true],
  ] as const)(
    "renders localized approved confirmation and LTR-isolated request/profile IDs in %s",
    async (locale, strings, dir, assertNoLatin) => {
      const signupResult: MobileV2DriverSignupResult = {
        id: "REQ-8821",
        status: "approved",
        deduped: false,
        dedupeReason: "",
        applicationStatusToken: "tok-1",
      };
      mockSubmitSignup.mockResolvedValueOnce(signupResult);
      mockReadStatus.mockResolvedValueOnce(buildStatus());

      const view = await completeSignupFlow(locale, assertNoLatin);
      const copy = strings.driverSignupFlow;
      const joined = collectVisibleAndAccessibleText().join(" ");

      expect(joined).toContain(copy.backToSignIn);
      expect(joined).toContain(copy.applicationSentTitle);
      expect(joined).toContain(copy.newApplicationCreated);
      expect(joined).toContain(copy.requestLabel);
      expect(joined).toContain(copy.applicationStatusLabel);
      expect(joined).toContain(copy.statusApproved);
      expect(joined).toContain(strings.driverApplicationStatus.approvedReady);
      expect(joined).toContain(copy.profileHandoffLabel);
      expect(joined).toContain(copy.profileHandoffReady);
      expect(joined).toContain(copy.checkStatus);
      expect(joined).toContain(copy.checkStatusA11y);
      expect(view.container.querySelector("[lang]")?.getAttribute("dir")).toBe(dir);

      expect(screen.getByText("REQ-8821").getAttribute("dir")).toBe("ltr");
      expect(screen.getByText("PRF-1042").getAttribute("dir")).toBe("ltr");

      if (assertNoLatin) {
        expect(untranslatedLatin(["REQ-8821", "PRF-1042"])).toEqual([]);
      }
    },
  );

  test.each([
    ["en-SA", EN_STRINGS, false],
    ["ar-SA", AR_STRINGS, true],
  ] as const)("confirms an application without a status token in %s", async (locale, strings, assertNoLatin) => {
    mockSubmitSignup.mockResolvedValueOnce({
      id: "REQ-7001", status: "pending", deduped: false, dedupeReason: "", applicationStatusToken: "",
    });
    mockReadStatus.mockClear();

    await completeSignupFlow(locale, assertNoLatin);
    const copy = strings.driverSignupFlow;
    expect(collectVisibleAndAccessibleText().join(" ")).toContain(copy.applicationReceived);
    expect(screen.queryByRole("button", { name: copy.checkStatusA11y })).toBeNull();
    expect(mockReadStatus).not.toHaveBeenCalled();
  });

  test.each([
    ["en-SA", EN_STRINGS, false],
    ["ar-SA", AR_STRINGS, true],
    ["ar-AE", AR_STRINGS, true],
  ] as const)(
    "renders localized deduped follow-up for additional documents and rejected status in %s",
    async (locale, strings, assertNoLatin) => {
      const copy = strings.driverSignupFlow;
      mockSubmitSignup.mockResolvedValueOnce({
        id: "REQ-9910",
        status: "pending",
        deduped: true,
        dedupeReason: "email",
        applicationStatusToken: "tok-docs",
      });
      mockReadStatus.mockResolvedValueOnce(
        buildStatus({
          status: "pending",
          applicationState: "additional_documents_requested",
          reviewDecision: "",
          reviewReason: assertNoLatin ? "انتهت صلاحية الرخصة" : "License expired",
          requestedDocuments: assertNoLatin
            ? ["رخصة القيادة", "الاستمارة"]
            : ["Driving licence", "Vehicle registration"],
          profileHandoff: { ...buildStatus().profileHandoff, ready: false, participantProfileId: "" },
        }),
      );

      await completeSignupFlow(locale, assertNoLatin);
      const docsJoined = collectVisibleAndAccessibleText().join(" ");
      expect(docsJoined).toContain(copy.existingApplicationMatched);
      expect(docsJoined).toContain(copy.statusPending);
      expect(docsJoined).toContain(copy.applicationFollowUpLabel);
      expect(docsJoined).toContain(copy.followUpDocumentsRequested);
      if (assertNoLatin) {
        expect(untranslatedLatin(["REQ-9910"])).toEqual([]);
      }

      mockReadStatus.mockResolvedValueOnce(
        buildStatus({
          status: "rejected",
          applicationState: "rejected",
          reviewDecision: "rejected",
          reviewReason: assertNoLatin ? "هوية مكررة" : "Duplicate identity",
          requestedDocuments: [],
          profileHandoff: { ...buildStatus().profileHandoff, ready: false, participantProfileId: "" },
        }),
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.checkStatusA11y }));
      });

      const rejectedJoined = collectVisibleAndAccessibleText().join(" ");
      expect(rejectedJoined).toContain(copy.statusRejected);
      expect(rejectedJoined).toContain(copy.followUpRejected);
      expect(rejectedJoined).toContain(strings.driverApplicationStatus.rejected);
      if (assertNoLatin) {
        expect(untranslatedLatin(["REQ-9910"])).toEqual([]);
      }

      mockReadStatus.mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { code: "rate_limited", status: 429 }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.checkStatusA11y }));
      });
      expect(collectVisibleAndAccessibleText().join(" ")).toContain(copy.statusRateLimited);
    },
  );

  test.each([
    ["en-SA", EN_STRINGS, false],
    ["ar-SA", AR_STRINGS, true],
  ] as const)(
    "keeps the applicant status token and shows wait guidance when initial status read after signup returns 429 in %s",
    async (locale, strings, assertNoLatin) => {
      const copy = strings.driverSignupFlow;
      mockSubmitSignup.mockResolvedValueOnce({
        id: "REQ-4290",
        status: "pending",
        deduped: false,
        dedupeReason: "",
        applicationStatusToken: "tok-keep-429",
      });
      mockReadStatus.mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { code: "rate_limited", status: 429 }));

      await completeSignupFlow(locale, assertNoLatin);
      const joined = collectVisibleAndAccessibleText().join(" ");
      expect(joined).toContain(copy.applicationSentTitle);
      expect(joined).toContain(copy.statusRateLimited);
      expect(screen.getByRole("button", { name: copy.checkStatusA11y })).toBeTruthy();

      mockReadStatus.mockResolvedValueOnce(buildStatus({ status: "pending", applicationState: "pending_review" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.checkStatusA11y }));
      });
      expect(mockReadStatus).toHaveBeenLastCalledWith(expect.objectContaining({ token: "tok-keep-429" }));
    },
  );

  test("disables Check status while the initial post-signup status read is still in flight", async () => {
    const copy = EN_STRINGS.driverSignupFlow;
    mockSubmitSignup.mockResolvedValueOnce({
      id: "REQ-INFLIGHT",
      status: "pending",
      deduped: false,
      dedupeReason: "",
      applicationStatusToken: "tok-inflight",
    });

    let resolveInitialRead: ((value: ReturnType<typeof buildStatus>) => void) | null = null;
    mockReadStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialRead = resolve;
        }),
    );

    await completeSignupFlow("en-SA", false);
    const checkBtn = screen.getByRole("button", { name: copy.checkStatusA11y }) as HTMLButtonElement;
    expect(checkBtn.disabled).toBe(true);
    fireEvent.click(checkBtn);
    expect(mockReadStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveInitialRead?.(buildStatus({ status: "pending", applicationState: "pending_review" }));
    });
    expect((screen.getByRole("button", { name: copy.checkStatusA11y }) as HTMLButtonElement).disabled).toBe(false);
  });
});
