import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import enMessages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({
  getVerifiedUser: jest.fn(),
}));

jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock(
  "tailwind-merge",
  () => ({
    twMerge: (value: string) => value,
  }),
  { virtual: true },
);

const mockedGetVerifiedUser = getVerifiedUser as jest.Mock;
const mockedCreateUiServerClient = createUiServerClient as jest.Mock;

// The #723 words (#2318), and the Arabic catalog's former translations of "registry readback",
// "UI rows", "command registry" and "read registry".
const INTERNAL_WORDS = /\b(?:backends?|RPCs?|APIs?|RLS|readbacks?|registry|registries|UI rows?)\b/i;
const INTERNAL_PHRASES_AR = /قراءة السجل|صفوف الواجهة|سجل الأوامر|سجل القراءة|سجل الواجهة/;

const CATALOGS = { en: enMessages, ar: arMessages } as const;

function createUiClientMock(overrides: Record<string, unknown> = {}) {
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: { id: "user-1", email: "finance@example.invalid", user_type: "tenant_operator" },
        org: { id: "org-1", name: "Synthetic Freight Org" },
        access_scope: { scope_type: "tenant", scope_id: "tenant-1", scope_label: "Tenant A" },
        capabilities: ["shipments.read", "shipments.write"],
        settings_resolution_id: "settings-resolution-1",
      },
      navigation: {
        sections: [
          {
            id: "ops",
            label: "Operations",
            items: [{ id: "shipments", label: "Shipments", href: "/console/resources/shipments" }],
          },
        ],
      },
    }),
    dashboardConfig: jest.fn().mockResolvedValue({
      max_sections: 4,
      max_items_per_section: 6,
      max_actions: 4,
      max_metrics: 6,
    }),
    commandRegistry: jest.fn().mockResolvedValue({
      commands: [
        {
          key: "shipments.resort",
          label: "Resort shipment",
          description: "Re-run shipment sorting",
          capability: "shipments.write",
          schema_category: "resource:shipments",
          execution: { type: "workflow_binding" },
          route_targets: { console: { path: "/commands?category=resource%3Ashipments" } },
        },
      ],
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [{ key: "shipments", label: "Shipment queue", capability_read: "shipments.read" }],
    }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [{ resource: "shipments", total: 12 }] }),
    listResource: jest.fn().mockResolvedValue({ resource: "shipments", items: [], limit: 1, offset: 0, total: 0 }),
    ...overrides,
  };
}

async function renderDashboard(locale: "en" | "ar", uiClient: ReturnType<typeof createUiClientMock>) {
  mockedGetVerifiedUser.mockResolvedValue({ user: { id: "user-1", email: "finance@example.invalid" } });
  mockedCreateUiServerClient.mockReturnValue(uiClient);
  const result = await DashboardPage({
    appLabel: "Console",
    appKey: "console",
    appBasePath: "/console",
    testIdPrefix: "console-dashboard",
    locale,
    messages: CATALOGS[locale],
  });
  return render(result as ReactElement);
}

function expectNoInternalWords(text: string | null) {
  expect(text ?? "").not.toMatch(INTERNAL_WORDS);
  expect(text ?? "").not.toMatch(INTERNAL_PHRASES_AR);
}

describe("dashboard command center uses plain operator language (#2318)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it.each(["en", "ar"] as const)("hides the data status when everything loaded in %s", async (locale) => {
    const copy = CATALOGS[locale].ui.dashboard.commandCenter;
    const { container } = await renderDashboard(locale, createUiClientMock());

    expect(screen.getByTestId("console-dashboard-command-center")).toBeInTheDocument();
    expect(screen.getByText(copy.description)).toBeInTheDocument();
    expect(screen.queryByTestId("console-dashboard-command-center-status")).not.toBeInTheDocument();
    expect(screen.queryByText(copy.summary.registryReadback)).not.toBeInTheDocument();
    expectNoInternalWords(container.textContent);
  });

  it.each(["en", "ar"] as const)("shows the data status when something did not load in %s", async (locale) => {
    const copy = CATALOGS[locale].ui.dashboard;
    // postgrest-js rejects with a plain { message, code, details, hint } object, not an Error.
    const { container } = await renderDashboard(
      locale,
      createUiClientMock({
        commandRegistry: jest.fn().mockRejectedValue({
          message: "canceling statement due to statement timeout",
          code: "57014",
          details: null,
          hint: null,
        }),
      }),
    );

    const status = screen.getByTestId("console-dashboard-command-center-status");
    expect(status).toHaveTextContent(copy.commandCenter.summary.registryReadback);
    expect(status).toHaveTextContent(copy.commandCenter.summary.registryReadbackReview);
    expect(screen.getByTestId("console-dashboard-command-center-degraded")).toHaveTextContent(
      `${copy.commandCenter.degraded.commands} ${copy.errors.loadCommands}`,
    );
    expectNoInternalWords(container.textContent);
  });
});
