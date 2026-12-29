import fs from "node:fs";
// #439: signed-out Console and Portal sign-in surfaces use plain English and Arabic copy
// without diagnostic prefixes or internal "Workflow-first" jargon.
import { screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import * as consoleArRaw from "../../apps/console/messages/ar.json";
import * as consoleEnRaw from "../../apps/console/messages/en.json";
import * as portalArRaw from "../../apps/portal/messages/ar.json";
import * as portalEnRaw from "../../apps/portal/messages/en.json";
import { AuthGate } from "../../packages/ui/src/auth-gate";
import { renderWithIntl } from "./test-utils";

jest.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
}));

jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({
    auth: {
      signInWithPassword: jest.fn(),
      signInWithOtp: jest.fn(),
    },
  }),
}));

type Messages = Record<string, unknown>;
const unwrap = (raw: unknown) =>
  unwrapMessagesImport(raw as Messages | { default: Messages }) as Messages;

const sharedMessages = {
  en: unwrap(enRaw),
  ar: unwrap(arRaw),
};

const consoleMessages = {
  en: unwrap(consoleEnRaw) as { app: { subtitle: string } },
  ar: unwrap(consoleArRaw) as { app: { subtitle: string } },
};

const portalMessages = {
  en: unwrap(portalEnRaw) as {
    app: { subtitle: string };
    help: { intro: string; contact: string };
  },
  ar: unwrap(portalArRaw) as {
    app: { subtitle: string };
    help: { intro: string; contact: string };
  },
};

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;

afterEach(() => {
  if (previousLocale === undefined) {
    delete process.env.NEXT_PUBLIC_LOCALE;
  } else {
    process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  }
});

describe.each([
  {
    locale: "en" as const,
    heading: (appLabel: string) => `${appLabel} sign-in`,
    description: "Sign in with your email to access your account.",
    accessHelp: "Sign in to continue or request access from your organization admin.",
    networkHint:
      "Recommended action: Confirm the Supabase URL/anon key are set for this workspace and the project is reachable.",
  },
  {
    locale: "ar" as const,
    heading: (appLabel: string) => `تسجيل الدخول إلى ${appLabel}`,
    description: "سجّل الدخول ببريدك الإلكتروني للوصول إلى حسابك.",
    accessHelp: "سجّل الدخول للمتابعة أو اطلب الوصول من مسؤول مؤسستك.",
    networkHint:
      "الإجراء الموصى به: تأكد من ضبط عنوان URL ومفتاح anon الخاصين بـ Supabase لمساحة العمل هذه، ومن إمكانية الوصول إلى المشروع.",
  },
])("signed-out sign-in copy ($locale)", ({ locale, heading, description, accessHelp, networkHint }) => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
  });

  test.each([
    { appLabel: "Portal", testIdPrefix: "portal", forceAuth: false, contextError: new Error("ui_me_v1 requires authenticated user") },
    { appLabel: "Console", testIdPrefix: "console", forceAuth: true, contextError: null },
  ])("$appLabel renders plain sign-in copy without Diagnosis, Recommended action, or Workflow-first", ({
    appLabel,
    testIdPrefix,
    forceAuth,
    contextError,
  }) => {
    renderWithIntl(
      <AuthGate
        appLabel={appLabel}
        testIdPrefix={testIdPrefix}
        forceAuth={forceAuth}
        contextError={contextError}
      >
        <div>Protected content</div>
      </AuthGate>,
      { locale, messages: sharedMessages[locale] }
    );

    const gate = screen.getByTestId(`${testIdPrefix}-auth-required`);
    expect(gate).toBeInTheDocument();
    expect(screen.getByTestId(`${testIdPrefix}-auth-required-sign-in`)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: heading(appLabel) })).toBeInTheDocument();
    expect(screen.getByText(description)).toBeInTheDocument();
    expect(screen.getByText(accessHelp)).toBeInTheDocument();
    expect(screen.queryByText("Protected content")).toBeNull();

    const text = gate.textContent ?? "";
    expect(text).not.toMatch(/Diagnosis:|Recommended action:|التشخيص:|الإجراء الموصى به:/i);
    expect(text).not.toMatch(/workflow-first|workflow context|قائم على سير العمل/i);
  });

  test("context-unavailable error branch still shows diagnostic hint without leaking technical details", () => {
    renderWithIntl(
      <AuthGate
        appLabel="Console"
        testIdPrefix="console"
        contextError={new Error("fetch failed; token=synthetic-short")}
      >
        <div>Protected content</div>
      </AuthGate>,
      { locale, messages: sharedMessages[locale] }
    );

    expect(screen.getByTestId("console-context-unavailable")).toBeInTheDocument();
    expect(screen.getByText(networkHint)).toBeInTheDocument();
    expect(screen.queryByText(/synthetic-short/)).toBeNull();
    expect(screen.queryByText("Protected content")).toBeNull();
  });
});

describe("Console and Portal app subtitles and Portal help copy (#439)", () => {
  test("removes Workflow-first jargon and translates Console and Portal strings in Arabic", () => {
    const enSharedUi = sharedMessages.en.ui as {
      auth: { signIn: { description: string } };
      dashboard: { subtitle: string };
    };
    const arSharedUi = sharedMessages.ar.ui as {
      auth: { signIn: { description: string } };
      dashboard: { subtitle: string };
    };

    const pairs: Array<[string, string]> = [
      [consoleMessages.en.app.subtitle, consoleMessages.ar.app.subtitle],
      [portalMessages.en.app.subtitle, portalMessages.ar.app.subtitle],
      [portalMessages.en.help.intro, portalMessages.ar.help.intro],
      [portalMessages.en.help.contact, portalMessages.ar.help.contact],
      [enSharedUi.auth.signIn.description, arSharedUi.auth.signIn.description],
      [enSharedUi.dashboard.subtitle, arSharedUi.dashboard.subtitle],
    ];

    for (const [english, arabic] of pairs) {
      expect(english).not.toMatch(/workflow-first/i);
      expect(arabic).not.toMatch(/workflow-first|قائم على سير العمل/i);
      expect(arabic).toMatch(ARABIC_SCRIPT);
      expect(arabic).not.toBe(english);
      expect(arabic).not.toMatch(/\p{Bidi_Control}/u);
    }
  });
});

test("sign-in failures use an alert and the signin path returns home", () => {
  const source = fs.readFileSync("packages/ui/src/auth-sign-in.tsx", "utf8");
  expect(source).toContain('role={status === "error" ? "alert" : "status"}');
  expect(source).toContain('pathname === "/signin" ? "/" : pathname');
});
