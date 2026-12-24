import type { ReactElement } from "react";
import { render, screen, within } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import { createUiTranslator } from "../../packages/ui/src/i18n";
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

const CATALOGS = { en: enMessages, ar: arMessages } as const;
type Locale = keyof typeof CATALOGS;

// postgrest-js rejects with a plain { message, code, details, hint } object, not an Error.
const TIMEOUT = {
  message: "canceling statement due to statement timeout",
  code: "57014",
  details: null,
  hint: null,
};

type Lane = { key: string; label: string; capability: string };
const SHIPMENTS: Lane = {
  key: "shipments",
  label: "Shipment queue",
  capability: "shipments.read",
};
const REVIEWS: Lane = {
  key: "manual_review_tasks",
  label: "Manual review queue",
  capability: "manual_review_tasks.read",
};
const COD: Lane = {
  key: "cod_reconciliation",
  label: "COD reconciliation",
  capability: "cod_reconciliation.read",
};

function createUiClientMock(
  lanes: Lane[],
  options: {
    capabilities?: string[];
    totals?: Record<string, number>;
    overrides?: Record<string, unknown>;
  } = {},
) {
  const totals = options.totals ?? {};
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: {
          id: "user-1",
          email: "dispatcher@example.invalid",
          user_type: "tenant_operator",
        },
        org: { id: "org-1", name: "Synthetic Freight Org" },
        access_scope: {
          scope_type: "tenant",
          scope_id: "tenant-1",
          scope_label: "Tenant A",
        },
        capabilities: options.capabilities ?? [
          ...lanes.map((lane) => lane.capability),
          "shipments.write",
        ],
        settings_resolution_id: null,
      },
      navigation: {
        sections: [
          {
            id: "ops",
            label: "Operations",
            items: lanes.map((lane) => ({
              id: lane.key,
              label: lane.label,
              href: `/console/resources/${lane.key}`,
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
          capability: "shipments.write",
          schema_category: "resource:shipments",
          execution: { type: "workflow_binding" },
          route_targets: {
            console: { path: "/commands?category=resource%3Ashipments" },
          },
        },
      ],
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: lanes.map((lane) => ({
        key: lane.key,
        label: lane.label,
        relation: `api.${lane.key}`,
        capability_read: lane.capability,
        filters:
          lane.key === REVIEWS.key
            ? [{ key: "assigned_to", column: "assigned_to", op: "eq" }]
            : [],
      })),
    }),
    // ui_dashboard_metrics_v1 returns { metrics: [{ resource, total }] } in request order.
    dashboardMetrics: jest.fn(async (resources: string[]) => ({
      metrics: resources.map((resource) => ({
        resource,
        total: totals[resource] ?? null,
      })),
    })),
    listResource: jest.fn(
      async (resource: string, filters: Record<string, unknown>) =>
        resource === REVIEWS.key && filters.assigned_to === "user-1"
          ? { resource, items: [], limit: 1, offset: 0, total: 1 }
          : Promise.reject(TIMEOUT),
    ),
    listLookupValues: jest.fn().mockResolvedValue([]),
    ...options.overrides,
  };
}

async function renderDashboard(
  locale: Locale,
  uiClient: ReturnType<typeof createUiClientMock>,
) {
  mockedGetVerifiedUser.mockResolvedValue({
    user: { id: "user-1", email: "dispatcher@example.invalid" },
  });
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

const translator = (locale: Locale) =>
  createUiTranslator("ui.dashboard", { locale, messages: CATALOGS[locale] });
const formatCount = (locale: Locale, count: number) =>
  new Intl.NumberFormat(locale).format(count);
const commandCenter = () =>
  screen.getByTestId("console-dashboard-command-center");

describe.each(["en", "ar"] as const)(
  "dashboard home work counts in %s (#2322)",
  (locale) => {
    const copy = CATALOGS[locale].ui.dashboard.commandCenter;
    const t = translator(locale);

    beforeEach(() => {
      jest.resetAllMocks();
    });

    it("shows the dispatcher's work counts, each opening its list", async () => {
      const { container } = await renderDashboard(
        locale,
        createUiClientMock([SHIPMENTS, REVIEWS], {
          totals: { shipments: 12, manual_review_tasks: 3 },
        }),
      );

      const tiles = within(commandCenter()).getAllByTestId(
        "console-dashboard-work-count",
      );
      expect(tiles.map((tile) => tile.getAttribute("href"))).toEqual([
        "/console/resources/shipments",
        "/console/resources/manual_review_tasks",
      ]);
      expect(tiles[0]).toHaveTextContent(SHIPMENTS.label);
      expect(tiles[0]).toHaveTextContent(formatCount(locale, 12));
      expect(tiles[1]).toHaveTextContent(REVIEWS.label);
      expect(tiles[1]).toHaveTextContent(formatCount(locale, 3));
      // The assigned-to-you count rides on its list's tile.
      expect(tiles[1]).toHaveTextContent(
        t("commandCenter.myDay.assigned", {
          count: formatCount(locale, 1),
        }),
      );
      // Only the work tiles fill the summary row: no configuration or data-status tile when all loaded.
      expect(commandCenter().children).toHaveLength(2);
      expect(
        screen.queryByTestId("console-dashboard-command-center-status"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("console-dashboard-view-only"),
      ).not.toBeInTheDocument();
      expect(container.textContent ?? "").not.toMatch(/\bunknown\b/i);
    });

    it("shows at most four work counts", async () => {
      const lanes = ["a", "b", "c", "d", "e"].map((suffix) => ({
        key: `lane_${suffix}`,
        label: `Lane ${suffix.toUpperCase()}`,
        capability: `lane_${suffix}.read`,
      }));
      await renderDashboard(
        locale,
        createUiClientMock(lanes, {
          totals: Object.fromEntries(
            lanes.map((lane, index) => [lane.key, index]),
          ),
        }),
      );

      const tiles = within(commandCenter()).getAllByTestId(
        "console-dashboard-work-count",
      );
      expect(tiles.map((tile) => tile.getAttribute("href"))).toEqual(
        lanes.slice(0, 4).map((lane) => `/console/resources/${lane.key}`),
      );
    });

    it("shows the finance viewer's counts and the line saying what the role can view", async () => {
      await renderDashboard(
        locale,
        createUiClientMock([COD], {
          capabilities: [COD.capability],
          totals: { cod_reconciliation: 5 },
        }),
      );

      const [tile] = within(commandCenter()).getAllByTestId(
        "console-dashboard-work-count",
      );
      expect(tile).toHaveAttribute(
        "href",
        "/console/resources/cod_reconciliation",
      );
      expect(tile).toHaveTextContent(formatCount(locale, 5));
      expect(
        screen.getByTestId("console-dashboard-view-only"),
      ).toHaveTextContent(copy.viewOnly);
    });

    it("shows the single view line when no count can be read", async () => {
      await renderDashboard(
        locale,
        createUiClientMock([SHIPMENTS], {
          overrides: { dashboardMetrics: jest.fn().mockRejectedValue(TIMEOUT) },
        }),
      );

      expect(
        within(commandCenter()).queryAllByTestId(
          "console-dashboard-work-count",
        ),
      ).toHaveLength(0);
      const line = screen.getByTestId("console-dashboard-view-only");
      expect(line).toHaveTextContent(copy.noWorkCounts);
      expect(within(line).getByRole("link")).toHaveAttribute(
        "href",
        "/console/resources/shipments",
      );
    });

    it("says page setup needs an administrator, without retry advice, when lane counts are missing", async () => {
      await renderDashboard(
        locale,
        createUiClientMock([SHIPMENTS], { totals: {} }),
      );

      const status = screen.getByTestId(
        "console-dashboard-command-center-status",
      );
      expect(status).toHaveTextContent(
        t("commandCenter.summary.setupIssues", { count: 1 }),
      );
      expect(status).not.toHaveTextContent(
        t("commandCenter.summary.registryReadbackIssues", { count: 1 }),
      );
    });

    it("keeps the retry advice for data that did not load", async () => {
      await renderDashboard(
        locale,
        createUiClientMock([SHIPMENTS], {
          totals: { shipments: 12 },
          overrides: { commandRegistry: jest.fn().mockRejectedValue(TIMEOUT) },
        }),
      );

      const status = screen.getByTestId(
        "console-dashboard-command-center-status",
      );
      expect(status).toHaveTextContent(
        t("commandCenter.summary.registryReadbackIssues", { count: 1 }),
      );
      expect(status).not.toHaveTextContent(
        t("commandCenter.summary.setupIssues", { count: 1 }),
      );
    });
  },
);
