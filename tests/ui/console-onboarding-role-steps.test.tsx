import type { ReactElement } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import { OnboardingBanner } from "../../apps/console/app/_components/onboarding-banner";
import { CONSOLE_ONBOARDING_STEPS } from "../../apps/console/app/_components/onboarding-steps";
import enUiMessages from "../../packages/config/messages/en.json";
import arUiMessages from "../../packages/config/messages/ar.json";
import enConsoleMessages from "../../apps/console/messages/en.json";
import arConsoleMessages from "../../apps/console/messages/ar.json";

// #2259: the Console Getting started checklist offers only the steps the signed-in role can act on,
// judged from the ui_me capabilities, read registry and command registry the command center uses.

const mockPush = jest.fn();

jest.mock("@masarx/auth", () => ({ getVerifiedUser: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useParams: () => ({}),
}));
jest.mock("tailwind-merge", () => ({ twMerge: (value: string) => value }), { virtual: true });

const mockedGetVerifiedUser = getVerifiedUser as jest.Mock;
const mockedCreateUiServerClient = createUiServerClient as jest.Mock;

const locales = {
  en: {
    ui: enUiMessages,
    app: enConsoleMessages,
    checklistTitle: "Getting started",
    settings: "Review your organization settings",
    shipment: "Create your first shipment",
    webhooks: "Set up webhook integrations",
  },
  ar: {
    ui: arUiMessages,
    app: arConsoleMessages,
    checklistTitle: "البدء",
    settings: "مراجعة إعدادات المؤسسة",
    shipment: "إنشاء أول شحنة",
    webhooks: "إعداد تكاملات Webhook",
  },
} as const;

function uiClientFor(capabilities: string[]) {
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: { id: "user-1", email: "synthetic.user@example.test", user_type: "tenant_user" },
        org: { id: "org-1", name: "Synthetic Org" },
        access_scope: { scope_type: "tenant", scope_id: "org-1" },
        capabilities,
      },
      navigation: { sections: [] },
    }),
    dashboardConfig: jest.fn().mockResolvedValue({}),
    commandRegistry: jest.fn().mockResolvedValue({
      commands: [
        { key: "settings_change_request", label: "Request settings change", capability: "settings.request" },
      ],
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        { key: "shipments", relation: "api.shipments", capability_read: "shipments.read", capability_write: "shipments.write" },
        { key: "webhook_sources", relation: "public.webhook_sources", capability_read: "webhooks.read", capability_write: "webhooks.write" },
        { key: "settings_category_registry", relation: "public.settings_category_registry", capability_read: "settings.read" },
        { key: "settings_resolution_log", relation: "public.settings_resolution_log", capability_read: "settings.read" },
      ],
    }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [] }),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    resourceMetrics: jest.fn((resource: string) =>
      Promise.resolve({ total: resource === "settings_resolution_log" ? 2 : 0 }),
    ),
  };
}

async function renderDashboard(locale: keyof typeof locales, capabilities: string[]) {
  const copy = locales[locale];
  const ui = uiClientFor(capabilities);
  mockedGetVerifiedUser.mockResolvedValue({ user: { id: "user-1" } });
  mockedCreateUiServerClient.mockReturnValue(ui);
  const page = await DashboardPage({
    appLabel: "Console",
    appKey: "console",
    appBasePath: "/console",
    testIdPrefix: "console-dashboard",
    locale,
    messages: copy.ui,
    onboarding: {
      steps: CONSOLE_ONBOARDING_STEPS,
      render: (steps) => <OnboardingBanner appBasePath="/console" steps={steps} />,
    },
  });
  render(
    <NextIntlClientProvider locale={locale} messages={{ ...copy.ui, ...copy.app }}>
      {page as ReactElement}
    </NextIntlClientProvider>,
  );
  return { ui, copy };
}

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe("Console Getting started checklist by role (#2259)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    try {
      localStorage.clear();
    } catch {
      // jsdom storage is optional here
    }
  });

  it.each(["en", "ar"] as const)(
    "shows a finance viewer no checklist and no step it cannot do in %s",
    async (locale) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
      const { ui, copy } = await renderDashboard(locale, ["shipments.read", "cod_reconciliation.read"]);

      expect(screen.getByTestId("console-dashboard-ready")).toBeInTheDocument();
      expect(screen.queryByText(copy.checklistTitle)).not.toBeInTheDocument();
      expect(screen.queryByText(copy.shipment)).not.toBeInTheDocument();
      expect(screen.queryByText(copy.webhooks)).not.toBeInTheDocument();
      expect(screen.queryByText(copy.settings)).not.toBeInTheDocument();
      expect(ui.resourceMetrics).not.toHaveBeenCalled();
    },
  );

  it.each(["en", "ar"] as const)(
    "offers an operator only the steps its capabilities allow, with settings done from data, in %s",
    async (locale) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
      const { ui, copy } = await renderDashboard(locale, [
        "shipments.read",
        "shipments.write",
        "settings.read",
        "settings.request",
      ]);

      expect(screen.getByText(copy.checklistTitle)).toBeInTheDocument();
      expect(screen.queryByText(copy.webhooks)).not.toBeInTheDocument();
      const settingsStep = screen.getByText(copy.settings).closest("button");
      const shipmentStep = screen.getByText(copy.shipment).closest("button");
      expect(settingsStep).toBeDisabled();
      expect(shipmentStep).toBeEnabled();

      expect(ui.resourceMetrics).toHaveBeenCalledWith(
        "settings_resolution_log",
        { winning_scope_type: "tenant" },
        null,
      );
      expect(ui.resourceMetrics).toHaveBeenCalledWith("shipments", {}, null);
      expect(ui.resourceMetrics).not.toHaveBeenCalledWith("webhook_sources", expect.anything(), null);

      fireEvent.click(within(shipmentStep as HTMLElement).getByText(copy.shipment));
      expect(mockPush).toHaveBeenCalledWith("/console/resources/shipments/new");
    },
  );
});
