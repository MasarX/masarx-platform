jest.mock("next-intl", () => ({
  NextIntlClientProvider: ({ children }: { children: unknown }) => children,
  useTranslations: (namespace?: string) => (key: string) =>
    namespace ? `${namespace}.${key}` : key,
  // The page's server-side copy renders from the real EN and AR catalogs.
  createTranslator: jest.requireActual("next-intl").createTranslator,
}));

import type { ReactElement } from "react";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { renderWithIntl } from "./test-utils";
import { RouteOperationsWorkspacePage } from "../../packages/ui/src/route-operations-workspace-page";
import { NavigationStateProvider } from "../../packages/ui/src/navigation-preferences";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import enMessages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({
  getVerifiedUser: jest.fn(),
}));

jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

const mockedGetVerifiedUser = getVerifiedUser as jest.Mock;
const mockedCreateUiServerClient = createUiServerClient as jest.Mock;

const CATALOGS = { en: enMessages, ar: arMessages } as const;
type Locale = keyof typeof CATALOGS;
const STORAGE_KEY = "test:route-operations-needs-action:navigation";
const SETUP_KEY = "operations-routes.setup";

// Route lists in navigation order: a plan list (no action signal), a list of routes to assign and a late list.
const LANES = [
  { key: "route_plans", label: "Route plans", total: 9 },
  { key: "route_assignments", label: "Route assignments", total: 4 },
  { key: "late_routes", label: "Late routes", total: 2 },
];

function createUiClientMock() {
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: {
          id: "user-1",
          email: "dispatcher@example.invalid",
          user_type: "dispatcher",
        },
        org: { id: "org-1", name: "Synthetic Freight Org" },
        access_scope: {
          scope_type: "tenant",
          scope_id: "tenant-1",
          scope_label: null,
        },
      },
      navigation: {
        app: "console",
        sections: [
          {
            id: "operations",
            label: "Operations",
            items: LANES.map((lane) => ({
              id: lane.key,
              label: lane.label,
              href: `/console/resources/${lane.key}`,
              resource: lane.key,
            })),
          },
        ],
      },
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: LANES.map((lane) => ({
        key: lane.key,
        label: lane.label,
        capability_read: `${lane.key}.read`,
      })),
    }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    // ui_dashboard_metrics_v1 returns { metrics: [{ resource, total }] } in request order.
    dashboardMetrics: jest.fn(async (resources: string[]) => ({
      metrics: resources.map((resource) => ({
        resource,
        total: LANES.find((lane) => lane.key === resource)?.total ?? null,
      })),
    })),
    listResource: jest
      .fn()
      .mockResolvedValue({ items: [], limit: 1, offset: 0, total: 0 }),
  };
}

async function renderWorkspace(
  locale: Locale,
  options: {
    namespace?: "routeOperations" | "exceptionInbox";
    selector?: "all" | "exceptions";
  } = {},
) {
  mockedGetVerifiedUser.mockResolvedValue({
    user: { id: "user-1", email: "dispatcher@example.invalid" },
    error: null,
  });
  mockedCreateUiServerClient.mockReturnValue(createUiClientMock());
  process.env.NEXT_PUBLIC_LOCALE = locale;
  const namespace = options.namespace ?? "routeOperations";
  const node = await RouteOperationsWorkspacePage({
    appBasePath: "/console",
    appKey: "console",
    testIdPrefix: "console-route-operations",
    i18nNamespace: `ui.${namespace}`,
    resourceSelector: options.selector ?? "all",
  });
  return renderWithIntl(
    <NavigationStateProvider
      storageKey={STORAGE_KEY}
      maxFavorites={0}
      maxRecents={5}
      defaultSidebarCollapsed={false}
      defaultCollapsedSections={[]}
      defaultLayoutMode="full"
    >
      {node as ReactElement}
    </NavigationStateProvider>,
    { locale },
  );
}

const setupDetails = () =>
  screen.getByTestId(
    "console-route-operations-setup-details",
  ) as HTMLDetailsElement;
const follows = (earlier: Element, later: Element) =>
  Boolean(
    earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING,
  );

describe.each(["en", "ar"] as const)(
  "route operations workspace leads with routes needing action in %s (#2322)",
  (locale) => {
    const copy = CATALOGS[locale].ui.routeOperations;

    beforeEach(() => {
      jest.resetAllMocks();
      window.localStorage.clear();
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_LOCALE;
    });

    it("lists late and exception routes first, then routes to assign, each opening its list", async () => {
      await renderWorkspace(locale);

      const needsAction = screen.getByTestId(
        "console-route-operations-needs-action-details",
      );
      expect(needsAction).toHaveTextContent(copy.needsAction.title);
      const links = within(needsAction).getAllByRole("link");
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        expect.stringContaining("/operations/routes/late_routes"),
        expect.stringContaining("/operations/routes/route_assignments"),
      ]);
      expect(links[0]).toHaveTextContent("Late routes");
      expect(links[0]).toHaveTextContent(copy.needsAction.reasons.risk);
      expect(links[1]).toHaveTextContent("Route assignments");
      expect(links[1]).toHaveTextContent(copy.needsAction.reasons.assignment);
      // The page heading comes first, then the routes needing action, then the collapsed setup section.
      expect(
        follows(screen.getByRole("heading", { level: 1 }), needsAction),
      ).toBe(true);
      expect(follows(needsAction, setupDetails())).toBe(true);
      // The page is ready even while the setup tiles are collapsed.
      expect(
        screen.getByTestId("console-route-operations-ready"),
      ).toContainElement(needsAction);
    });

    it("folds the lane setup tiles into a collapsed Workspace setup section", async () => {
      const { container } = await renderWorkspace(locale);
      await act(async () => {});

      const setup = setupDetails();
      expect(setup.open).toBe(false);
      expect(setup).toHaveTextContent(copy.summary.title);
      expect(
        within(setup).getByText(copy.summary.timelineLanes),
      ).toBeInTheDocument();
      expect(
        within(setup).getByText(copy.summary.capacityLanes),
      ).toBeInTheDocument();
      expect(container.textContent ?? "").not.toMatch(/\bunknown\b/i);
    });

    it("remembers that the viewer opened Workspace setup", async () => {
      const first = await renderWorkspace(locale);
      await act(async () => {});
      expect(setupDetails().open).toBe(false);

      await act(async () => {
        const details = setupDetails();
        details.open = true;
        fireEvent(details, new Event("toggle"));
      });
      expect(
        JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}")
          .expandedSections,
      ).toEqual([SETUP_KEY]);
      first.unmount();

      const second = await renderWorkspace(locale);
      await waitFor(() => expect(setupDetails().open).toBe(true));

      await act(async () => {
        const details = setupDetails();
        details.open = false;
        fireEvent(details, new Event("toggle"));
      });
      expect(
        JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}")
          .expandedSections,
      ).toEqual([]);
      second.unmount();

      await renderWorkspace(locale);
      await act(async () => {});
      expect(setupDetails().open).toBe(false);
    });

    it("keeps the exception inbox's triage first and its setup tiles collapsed", async () => {
      await renderWorkspace(locale, {
        namespace: "exceptionInbox",
        selector: "exceptions",
      });
      await act(async () => {});

      expect(
        screen.queryByTestId("console-route-operations-needs-action-details"),
      ).not.toBeInTheDocument();
      expect(setupDetails().open).toBe(false);
      expect(setupDetails()).toHaveTextContent(
        CATALOGS[locale].ui.exceptionInbox.summary.title,
      );
    });
  },
);
