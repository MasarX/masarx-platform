import type { ReactElement } from "react";
import { render, screen, within } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import enMessages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";

// #2600: the shared Console and Portal dashboard underlines its inline work-view link, never shows raw
// capability keys, and in Arabic names the app and its work lanes in Arabic.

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

const CATALOGS = { en: enMessages, ar: arMessages } as const;
type Locale = keyof typeof CATALOGS;
type AppKey = "console" | "portal";

// The configured app names are English, as on DEV, whatever the page language.
const APP_LABELS: Record<AppKey, string> = {
  console: "Console",
  portal: "Portal",
};

const LANES = [
  { key: "shipments", label: "Shipments", capability: "shipments.read" },
  { key: "settlements", label: "Settlements", capability: "settlements.read" },
];
const WRITE_CAPABILITY = "shipments.write";
const RAW_CAPABILITY_KEYS = [
  ...LANES.map((lane) => lane.capability),
  WRITE_CAPABILITY,
];

function createUiClientMock(
  appKey: AppKey,
  options: { canWrite: boolean },
) {
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: {
          id: "user-1",
          email: "operator@example.invalid",
          user_type: "tenant_operator",
        },
        org: { id: "org-1", name: "Synthetic Freight Org" },
        access_scope: {
          scope_type: "tenant",
          scope_id: "tenant-1",
          scope_label: "Tenant A",
        },
        capabilities: [
          ...LANES.map((lane) => lane.capability),
          ...(options.canWrite ? [WRITE_CAPABILITY] : []),
        ],
        settings_resolution_id: null,
      },
      navigation: {
        sections: [
          {
            id: "ops",
            label: "Operations",
            items: LANES.map((lane) => ({
              id: `${appKey}-${lane.key}`,
              label: lane.label,
              href: `/${appKey}/resources/${lane.key}`,
            })),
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
          capability: WRITE_CAPABILITY,
          schema_category: "resource:shipments",
          execution: { type: "workflow_binding" },
          route_targets: {
            [appKey]: { path: "/commands?category=resource%3Ashipments" },
          },
        },
      ],
    }),
    // The registry labels are English only, as the nightly run saw them.
    readRegistry: jest.fn().mockResolvedValue({
      resources: LANES.map((lane) => ({
        key: lane.key,
        label: lane.label,
        relation: `api.${lane.key}`,
        capability_read: lane.capability,
      })),
    }),
    dashboardMetrics: jest.fn(async (resources: string[]) => ({
      metrics: resources.map((resource) => ({
        resource,
        total: resource === "shipments" ? 12 : resource === "settlements" ? 4 : null,
      })),
    })),
    listResource: jest.fn().mockResolvedValue({
      items: [],
      limit: 1,
      offset: 0,
      total: 0,
    }),
    listLookupValues: jest.fn().mockResolvedValue([]),
  };
}

async function renderDashboard(
  appKey: AppKey,
  locale: Locale,
  options: { canWrite: boolean },
) {
  mockedGetVerifiedUser.mockResolvedValue({
    user: { id: "user-1", email: "operator@example.invalid" },
  });
  mockedCreateUiServerClient.mockReturnValue(createUiClientMock(appKey, options));
  const result = await DashboardPage({
    appLabel: APP_LABELS[appKey],
    appKey,
    appBasePath: `/${appKey}`,
    testIdPrefix: `${appKey}-dashboard`,
    locale,
    messages: CATALOGS[locale],
  });
  return render(result as ReactElement);
}

const EXPECTED_HEADINGS: Record<Locale, Record<AppKey, string>> = {
  en: { console: "Console overview", portal: "Portal overview" },
  ar: {
    console: "نظرة عامة على لوحة التحكم",
    portal: "نظرة عامة على البوابة",
  },
};
const EXPECTED_SHIPMENTS_LABEL: Record<Locale, string> = {
  en: "Shipments",
  ar: "الشحنات",
};
const EXPECTED_SETTLEMENTS_LABEL: Record<Locale, string> = {
  en: "Settlements",
  ar: "التسويات",
};

const DOTTED_COMMANDS = [
  {
    key: "route_runs.assign",
    label: "Assign run",
    ar: "إسناد التشغيل",
    en: "Assign run",
  },
  {
    key: "route_runs.confirm_departure",
    label: "Confirm departure",
    ar: "تأكيد المغادرة",
    en: "Confirm departure",
  },
  {
    key: "warehouse_transfers.dispatch",
    label: "Dispatch transfer",
    ar: "ترحيل التحويل",
    en: "Dispatch transfer",
  },
  {
    key: "shipments.edit",
    label: "Edit shipment",
    ar: "تعديل الشحنة",
    en: "Edit shipment",
  },
  {
    key: "workflow.bindings",
    label: "Bindings & triggers",
    ar: "الارتباطات والمشغلات",
    en: "Bindings & triggers",
  },
  {
    key: "route_plans.solve_sequence",
    label: "Optimize sequence",
    ar: "تحسين تسلسل المسار",
    en: "Optimize sequence",
  },
  {
    key: "route_plans.publish",
    label: "Publish execution pack",
    ar: "نشر حزمة التنفيذ",
    en: "Publish execution pack",
  },
  {
    key: "route_stops.reassign",
    label: "Reassign stops",
    ar: "إعادة إسناد المحطات",
    en: "Reassign stops",
  },
  {
    key: "route_plans.rebalance",
    label: "Rebalance route plan",
    ar: "إعادة موازنة خطة المسار",
    en: "Rebalance route plan",
  },
] as const;

describe.each([
  ["console", "en"],
  ["console", "ar"],
  ["portal", "en"],
  ["portal", "ar"],
] as const)("%s dashboard in %s (#2600)", (appKey, locale) => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it("localizes dotted command keys without next-intl INVALID_KEY errors", async () => {
    mockedGetVerifiedUser.mockResolvedValue({
      user: { id: "user-1", email: "operator@example.invalid" },
    });
    const uiClient = createUiClientMock(appKey, { canWrite: true });
    uiClient.dashboardConfig.mockResolvedValue({
      max_sections: 4,
      max_items_per_section: 6,
      max_actions: 10,
      max_metrics: 6,
    });
    uiClient.commandRegistry.mockResolvedValue({
      commands: DOTTED_COMMANDS.map((command) => ({
        key: command.key,
        label: command.label,
        capability: WRITE_CAPABILITY,
        schema_category: "resource:shipments",
        execution: { type: "workflow_binding" },
        route_targets: {
          [appKey]: { path: `/commands?action=${encodeURIComponent(command.key)}` },
        },
      })),
    });
    mockedCreateUiServerClient.mockReturnValue(uiClient);

    const result = await DashboardPage({
      appLabel: APP_LABELS[appKey],
      appKey,
      appBasePath: `/${appKey}`,
      testIdPrefix: `${appKey}-dashboard`,
      locale,
      messages: CATALOGS[locale],
    });
    const { container } = render(result as ReactElement);
    const text = container.textContent ?? "";

    for (const command of DOTTED_COMMANDS) {
      expect(text).toContain(locale === "ar" ? command.ar : command.en);
      expect(text).not.toContain(command.key);
    }
  });

  it("underlines the inline work-view link, not only on hover", async () => {
    // Read-only role: the command center says what it can view and links to the first page.
    await renderDashboard(appKey, locale, { canWrite: false });

    const line = screen.getByTestId(`${appKey}-dashboard-view-only`);
    const link = within(line).getByRole("link");
    expect(link).toHaveAttribute("href", `/${appKey}/resources/shipments`);
    expect(link).toHaveTextContent(EXPECTED_SHIPMENTS_LABEL[locale]);
    expect(link.classList.contains("underline")).toBe(true);
  });

  it("shows no raw capability key on lane or action cards", async () => {
    const { container } = await renderDashboard(appKey, locale, {
      canWrite: true,
    });

    const text = container.textContent ?? "";
    for (const key of RAW_CAPABILITY_KEYS) {
      expect(text).not.toContain(key);
    }
    expect(text).not.toMatch(/Read capability|Capability:|صلاحية القراءة:|الصلاحية:/);
    // The lanes still render, named for people.
    expect(
      screen.getAllByRole("link", {
        name: new RegExp(EXPECTED_SHIPMENTS_LABEL[locale]),
      }).length,
    ).toBeGreaterThan(0);
  });

  it("names the app and its work lanes in the page language", async () => {
    const { container } = await renderDashboard(appKey, locale, {
      canWrite: true,
    });

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      new RegExp(`^${EXPECTED_HEADINGS[locale][appKey]}$`),
    );
    const tiles = within(
      screen.getByTestId(`${appKey}-dashboard-command-center`),
    ).getAllByTestId(`${appKey}-dashboard-work-count`);
    expect(tiles.map((tile) => tile.getAttribute("href"))).toEqual([
      `/${appKey}/resources/shipments`,
      `/${appKey}/resources/settlements`,
    ]);
    expect(tiles[0]).toHaveTextContent(EXPECTED_SHIPMENTS_LABEL[locale]);
    expect(tiles[1]).toHaveTextContent(EXPECTED_SETTLEMENTS_LABEL[locale]);
    const commandCenter = screen.getByTestId(`${appKey}-dashboard-command-center`)
      .parentElement as HTMLElement;
    expect(commandCenter).toHaveTextContent(EXPECTED_SHIPMENTS_LABEL[locale]);

    if (locale === "ar") {
      expect(screen.getByRole("heading", { level: 1 }).textContent).not.toMatch(
        /Console|Portal/,
      );
      expect(commandCenter.textContent ?? "").not.toMatch(/Shipments|Settlements/);
      expect(container.textContent ?? "").not.toMatch(/\bShipments\b|\bSettlements\b/);
    }
  });
});
