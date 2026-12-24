// #2264: the Console and Portal home leads with the role's work. The command center comes first, then quick actions,
// reporting and modules; Identity overview and Context health sit in one "Account and workspace details" section that
// starts collapsed and keeps the user's choice. A role with no action it may start sees what it can view instead. No
// account id is on the page; ids are offered only through copy actions.
import type { ReactElement } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import { NavigationStateProvider } from "../../packages/ui/src/navigation-preferences";
import { resolveUiRoleLabel } from "../../packages/ui/src/role-label";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({ getVerifiedUser: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("tailwind-merge", () => ({ twMerge: (value: string) => value }), {
  virtual: true,
});

const CATALOGS = { en, ar };
const STORAGE_KEY = "test:dashboard-work-first:navigation";
const DETAILS_KEY = "dashboard.details";

// Synthetic ids; none may appear anywhere in the rendered page.
const IDS = {
  user: "3f6b2c1e-8d4a-4f7b-9c2e-5a1d7e9b0c41",
  org: "8a2d4e6f-1b3c-4d5e-9f7a-2c4e6a8b0d13",
  scope: "c7e9a1b3-5d7f-4a2c-8e4b-6d8f0a2c4e65",
  settings: "e1f3a5c7-9b2d-4e6f-8a1c-3e5a7c9e1b27",
};

type Role = {
  name: string;
  appKey: "console" | "portal";
  userType: string;
  scope: { scope_type: string; scope_label: string };
  capabilities: string[];
  settingsResolutionId: string | null;
  // The first section shows either an allowed command link for this lane or the "what you can view" line.
  expectsCommandsFor: string | null;
};

const ROLES: Role[] = [
  {
    name: "finance viewer",
    appKey: "console",
    userType: "finance_viewer",
    scope: { scope_type: "tenant", scope_label: "Tenant A" },
    capabilities: ["shipments.read", "cod_reconciliation.read"],
    settingsResolutionId: IDS.settings,
    expectsCommandsFor: null,
  },
  {
    name: "dispatcher",
    appKey: "console",
    userType: "dispatcher",
    scope: { scope_type: "tenant", scope_label: "Tenant A" },
    capabilities: ["shipments.read", "shipments.write"],
    settingsResolutionId: IDS.settings,
    expectsCommandsFor: "Shipment queue",
  },
  {
    name: "sender",
    appKey: "portal",
    userType: "sender_user",
    scope: { scope_type: "sender", scope_label: "Sender A" },
    capabilities: ["shipments.read", "shipments.create"],
    settingsResolutionId: null,
    expectsCommandsFor: "Shipment queue",
  },
];

const REPORTING = {
  enabled: true,
  resource: "shipments",
  status_filter: "status",
  statuses: [
    { key: "delivered", label_key: "delivered" },
    { key: "in_transit", label_key: "in_transit" },
    { key: "pending", label_key: "pending" },
    { key: "delivery_failed", label_key: "exceptions" },
  ],
  active_status_keys: ["in_transit"],
  delivered_status_key: "delivered",
  pending_status_key: "pending",
  exception_status_key: "delivery_failed",
  app_keys: ["console", "portal"],
};

function mockClient(role: Role) {
  const base = `/${role.appKey}`;
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: {
          id: IDS.user,
          email: "work-first@example.test",
          user_type: role.userType,
        },
        org: { id: IDS.org, name: "Example Org" },
        access_scope: { ...role.scope, scope_id: IDS.scope },
        capabilities: role.capabilities,
        settings_resolution_id: role.settingsResolutionId,
      },
      navigation: {
        sections: [
          {
            id: "work-first-finance",
            label: "Finance",
            label_ar: "المالية",
            items: [
              {
                id: "work-first-cod",
                label: "COD reconciliation",
                label_ar: "تسوية الدفع عند الاستلام",
                href: `${base}/resources/cod_reconciliation`,
              },
            ],
          },
          {
            id: "work-first-ops",
            label: "Operations",
            label_ar: "العمليات",
            items: [
              {
                id: "work-first-shipments",
                label: "Shipments",
                label_ar: "الشحنات",
                href: `${base}/resources/shipments`,
              },
            ],
          },
        ],
      },
    }),
    dashboardConfig: jest.fn().mockResolvedValue({
      max_sections: 4,
      max_items_per_section: 6,
      max_actions: 4,
      max_metrics: 6,
      shipment_reporting: REPORTING,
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
        {
          key: "shipments.create",
          label: "Create shipment",
          capability: "shipments.create",
          schema_category: "resource:shipments",
          execution: { type: "workflow_binding" },
          route_targets: {
            portal: { path: "/commands?category=resource%3Ashipments" },
          },
        },
      ],
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "shipments",
          label: "Shipment queue",
          relation: "api.shipments",
          id_column: "id",
          capability_read: "shipments.read",
          filters: [{ key: "status", column: "status", op: "eq" }],
        },
        {
          key: "cod_reconciliation",
          label: "COD reconciliation",
          relation: "api.cod_reconciliation",
          capability_read: "cod_reconciliation.read",
        },
      ],
    }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [] }),
    resourceMetrics: jest.fn(async (resource: string) => ({
      resource,
      total: 4,
      columns: {},
    })),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    listLookupValues: jest.fn().mockResolvedValue([]),
  };
}

async function renderDashboard(role: Role, locale: "en" | "ar") {
  jest
    .mocked(getVerifiedUser)
    .mockResolvedValue({ user: { id: IDS.user } } as never);
  jest.mocked(createUiServerClient).mockReturnValue(mockClient(role) as never);
  const page = await DashboardPage({
    appLabel: role.appKey === "console" ? "Console" : "Portal",
    appKey: role.appKey,
    appBasePath: `/${role.appKey}`,
    testIdPrefix: `${role.appKey}-dashboard`,
    locale,
    messages: CATALOGS[locale],
  });
  return render(
    <NavigationStateProvider
      storageKey={STORAGE_KEY}
      maxFavorites={0}
      maxRecents={5}
      defaultSidebarCollapsed={false}
      defaultCollapsedSections={[]}
      defaultLayoutMode="full"
    >
      {page as ReactElement}
    </NavigationStateProvider>,
  );
}

const detailsOf = (role: Role) =>
  screen.getByTestId(
    `${role.appKey}-dashboard-account-details-details`,
  ) as HTMLDetailsElement;

const sectionTitled = (title: string) => {
  const section = screen.getByText(title).closest("section");
  if (!section) throw new Error(`No section titled ${title}`);
  return section;
};

const follows = (earlier: Element, later: Element) =>
  Boolean(
    earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING,
  );

const writeText = jest.fn().mockResolvedValue(undefined);

beforeAll(() => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
});

describe.each(["en", "ar"] as const)(
  "dashboard home in %s (#2264)",
  (locale) => {
    const copy = CATALOGS[locale].ui.dashboard;

    it.each(ROLES)(
      "leads the $name with the role's work and keeps ids off the page",
      async (role) => {
        const { container } = await renderDashboard(role, locale);

        const heading = screen.getByRole("heading", { level: 1 });
        const commandCenter = sectionTitled(copy.commandCenter.title);
        const quickActions = sectionTitled(copy.quickActionsTitle);
        const reporting = sectionTitled(copy.reporting.title);
        const modules = sectionTitled(copy.modulesTitle);
        const details = sectionTitled(copy.details.title);
        expect(container.querySelectorAll("section")[0]).toBe(commandCenter);
        expect(follows(heading, commandCenter)).toBe(true);
        expect(follows(commandCenter, quickActions)).toBe(true);
        expect(follows(quickActions, reporting)).toBe(true);
        expect(follows(reporting, modules)).toBe(true);
        expect(follows(modules, details)).toBe(true);
        // Identity overview and Context health live only inside the details section.
        expect(
          within(details).getByText(copy.sections.overviewTitle),
        ).toBeInTheDocument();
        expect(
          within(details).getByText(copy.contextHealthTitle),
        ).toBeInTheDocument();
        expect(
          within(details).getByTestId(`${role.appKey}-dashboard-health`),
        ).toBeInTheDocument();

        expect(detailsOf(role).open).toBe(false);

        if (role.expectsCommandsFor) {
          // In Arabic the lane takes the sidebar's Arabic page name, not the English registry label (#2600).
          const laneName =
            locale === "ar" ? "الشحنات" : role.expectsCommandsFor;
          expect(
            within(commandCenter).getByRole("link", {
              name: `${copy.commandCenter.lanes.openCommands}: ${laneName}`,
            }),
          ).toHaveAttribute(
            "href",
            expect.stringContaining(`/${role.appKey}/commands?`),
          );
          expect(
            screen.queryByTestId(`${role.appKey}-dashboard-view-only`),
          ).toBeNull();
        } else {
          const viewOnly = within(commandCenter).getByTestId(
            `${role.appKey}-dashboard-view-only`,
          );
          expect(viewOnly).toHaveTextContent(copy.commandCenter.viewOnly);
          const page =
            locale === "ar" ? "تسوية الدفع عند الاستلام" : "COD reconciliation";
          expect(
            within(viewOnly).getByRole("link", {
              name: copy.commandCenter.viewOnlyOpen.replace("{page}", page),
            }),
          ).toHaveAttribute(
            "href",
            `/${role.appKey}/resources/cod_reconciliation`,
          );
        }

        // The details name the account by readable values only.
        expect(details).toHaveTextContent(
          copy.identityRole.replace(
            "{role}",
            resolveUiRoleLabel(role.userType, { locale }),
          ),
        );
        expect(details).toHaveTextContent(
          copy.scopeOrg.replace("{org}", "Example Org"),
        );
        expect(
          within(details).getByTestId(
            `${role.appKey}-dashboard-settings-resolution`,
          ),
        ).toHaveTextContent(
          role.settingsResolutionId
            ? copy.settingsWorkspace
            : copy.settingsDefault,
        );
        expect(details).not.toHaveTextContent(copy.unknown);
        for (const id of Object.values(IDS)) {
          expect(container.innerHTML).not.toContain(id);
        }
      },
    );

    it("offers the account ids through copy actions only", async () => {
      await renderDashboard(ROLES[0], locale);
      const copyField = CATALOGS[locale].ui.copyField;

      const copyUserId = screen.getByRole("button", {
        name: copyField.copyAria.replace("{label}", copy.details.userIdLabel),
      });
      await act(async () => {
        fireEvent.click(copyUserId);
      });
      expect(writeText).toHaveBeenCalledWith(IDS.user);

      for (const [label, id] of [
        [copy.details.orgIdLabel, IDS.org],
        [copy.details.scopeIdLabel, IDS.scope],
        [copy.details.settingsIdLabel, IDS.settings],
      ]) {
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", {
              name: copyField.copyAria.replace("{label}", label),
            }),
          );
        });
        expect(writeText).toHaveBeenLastCalledWith(id);
      }
    });

    it("starts the details collapsed for a user with stored preferences and keeps the user's choice", async () => {
      const role = ROLES[1];
      // A user who used the app before this section existed has preferences stored already.
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          version: 2,
          collapsedSections: ["dashboard.health"],
          recents: ["shipments"],
        }),
      );

      const first = await renderDashboard(role, locale);
      // Let the provider read the stored preferences before checking.
      await act(async () => {});
      expect(detailsOf(role).open).toBe(false);
      first.unmount();

      // A re-render from the same stored state keeps the section collapsed.
      const second = await renderDashboard(role, locale);
      await act(async () => {});
      expect(detailsOf(role).open).toBe(false);

      // Opening it is stored for this user and survives the next render.
      await act(async () => {
        const details = detailsOf(role);
        details.open = true;
        fireEvent(details, new Event("toggle"));
      });
      expect(
        JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}")
          .expandedSections,
      ).toEqual([DETAILS_KEY]);
      second.unmount();

      const third = await renderDashboard(role, locale);
      await waitFor(() => expect(detailsOf(role).open).toBe(true));

      // Closing it again is stored too.
      await act(async () => {
        const details = detailsOf(role);
        details.open = false;
        fireEvent(details, new Event("toggle"));
      });
      expect(
        JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}")
          .expandedSections,
      ).toEqual([]);
      third.unmount();

      await renderDashboard(role, locale);
      await act(async () => {});
      expect(detailsOf(role).open).toBe(false);
    });
  },
);
