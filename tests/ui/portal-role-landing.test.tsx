// #2264: a signed-in Portal role starts on the page its `ui_dashboard_config.landing` names; the dashboard stays at
// /overview and the Overview navigation item opens it for that role. The real shared view context, required-auth
// guard and root layout run; only the auth, network and UI-shell boundaries are replaced.
import { renderToStaticMarkup } from "react-dom/server.node";
import type { ReactElement } from "react";
import { redirect } from "next/navigation";
import { createUiServerClient } from "@masarx/api/server";
import { getVerifiedAccessToken } from "@masarx/auth";
import { getPublicConfig } from "@masarx/config";
import type { UiNavigation } from "@masarx/api";
import {
  pointAppHomeNavigationAt,
  resolveAppLandingHref,
} from "../../packages/ui/src/app-landing";
import { createRootLayout } from "../../apps/shared/app-layout";
import PortalHomePage from "../../apps/portal/app/page";
import PortalOverviewPage from "../../apps/portal/app/overview/page";

const mockPortal = { appBasePath: "" };
const renderedNavigation = jest.fn();

jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
  usePathname: () => "/",
}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth", () => ({ getVerifiedAccessToken: jest.fn() }));
jest.mock("@masarx/config", () => ({
  getPublicConfig: jest.fn(),
  getUiDefaults: jest.requireActual("@masarx/config").getUiDefaults,
}));
jest.mock("../../apps/shared/ui-context-cache", () => ({
  loadUiContextCached: ({ load }: { load: () => unknown }) => load(),
}));
jest.mock("../../apps/shared/ui-telemetry", () => ({
  UiTelemetryReporter: () => null,
}));
// The dashboard and sign-in gate are markers so each test reads which page rendered.
jest.mock("@masarx/ui", () => {
  const React = require("react");
  const wrap = ({ children }: { children?: import("react").ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    ...jest.requireActual("../../packages/ui/src/capabilities"),
    localizeNavigation: (navigation: unknown) => navigation,
    LoadingState: () => null,
    AppShell: wrap,
    PageContainer: wrap,
    SkipLink: () => null,
    ContextStrip: () => null,
    NavigationNext: () => null,
    AuthGate: ({
      testIdPrefix,
      children,
    }: {
      testIdPrefix: string;
      children?: import("react").ReactNode;
    }) =>
      React.createElement(
        "div",
        { "data-testid": `${testIdPrefix}-auth-required` },
        children,
      ),
    DashboardPage: ({
      testIdPrefix,
      locale,
    }: {
      testIdPrefix: string;
      locale: string;
    }) =>
      React.createElement("div", {
        "data-testid": `${testIdPrefix}-ready`,
        "data-locale": locale,
      }),
  };
});
jest.mock("@masarx/ui/client", () => {
  const React = require("react");
  const wrap = ({ children }: { children?: import("react").ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    ErrorBoundary: wrap,
    QueryProvider: wrap,
    ThemeProvider: wrap,
    ToastHost: wrap,
    ErrorReload: () => null,
    ThemeToggle: () => null,
    UiNavigationProvider: ({
      sections,
      children,
    }: {
      sections: unknown;
      children?: import("react").ReactNode;
    }) => {
      renderedNavigation(sections);
      return React.createElement(React.Fragment, null, children);
    },
  };
});
// The Portal's real view context and required-auth guard; app-context itself reads import.meta, so it is rebuilt here
// from the same shared pieces with the Portal's dashboard route.
jest.mock("../../apps/portal/app/app-context", () => {
  const { createAppViewContext, createConfigGuardedPage } =
    jest.requireActual("../../apps/shared/app-layout");
  return {
    PORTAL_DASHBOARD_PATH: "/overview",
    withPortalConfig: (render: unknown) =>
      createConfigGuardedPage({
        loadContext: () =>
          createAppViewContext({
            appKey: "portal",
            appBasePath: mockPortal.appBasePath,
            loadMessages: async () => ({}),
            dashboardPath: "/overview",
          }),
        render,
        authMode: "required",
        testIdPrefix: "portal",
      }),
  };
});

const landingConfig = {
  max_sections: 4,
  landing: {
    console: [{ user_types: ["client_admin"], path: "/operations" }],
    portal: [{ user_types: ["sender_user"], path: "/resources/shipments" }],
  },
};

const portalNavigation: UiNavigation = {
  app: "portal",
  sections: [
    {
      id: "home",
      label: "Home",
      items: [{ id: "portal-home", label: "Overview", href: "/portal" }],
    },
    {
      id: "shipments",
      label: "Shipments",
      items: [
        {
          id: "portal-shipments",
          label: "Shipments",
          href: "/portal/resources/shipments",
        },
      ],
    },
  ],
};

// Landings that would loop (sign-in sends a signed-in user home), leave the app's pages (auth flows, API routes) or
// reopen the home or dashboard; each keeps the dashboard instead.
const reservedLandings = [
  "/signin",
  "/signin/",
  "/SIGNIN",
  "/SignIn/",
  "/auth",
  "/auth/callback",
  "/auth/sign-out",
  "/Auth/Callback/",
  "/api",
  "/api/health",
  "/API/ui-event",
  "/",
  "/overview",
  "/overview/",
  "/Overview",
  "/portal",
  "/portal/signin",
  "/portal/overview/",
];

const dashboardConfig = jest.fn();
const uiContext = jest.fn();

function signIn(userType: string | null) {
  jest.mocked(getVerifiedAccessToken).mockResolvedValue({
    user: { id: "user-1" },
    accessToken: "verified-test-token",
    error: null,
  } as never);
  uiContext.mockResolvedValue({
    me: { user: { id: "user-1", user_type: userType }, capabilities: [] },
    navigation: portalNavigation,
  });
}

function signOut() {
  jest.mocked(getVerifiedAccessToken).mockResolvedValue({
    user: null,
    accessToken: null,
    error: new Error("verified_access_token_required"),
  } as never);
}

async function renderPage(page: typeof PortalHomePage) {
  return renderToStaticMarkup((await page({})) as ReactElement);
}

async function renderedOverviewHref(appKey: "portal" | "console" = "portal") {
  const Layout = createRootLayout({
    appKey,
    appBasePath: mockPortal.appBasePath,
    loadMessages: async () => ({}),
    testIdPrefix: appKey,
    authMode: "optional",
    ...(appKey === "portal" ? { dashboardPath: "/overview" } : {}),
  });
  renderToStaticMarkup(await Layout({ children: null }));
  const sections = renderedNavigation.mock.lastCall?.[0] as UiNavigation["sections"];
  return {
    overview: sections[0]?.items[0]?.href,
    shipments: sections[1]?.items[0]?.href,
  };
}

beforeEach(() => {
  mockPortal.appBasePath = "";
  jest.mocked(redirect).mockClear();
  renderedNavigation.mockClear();
  dashboardConfig.mockReset().mockResolvedValue(landingConfig);
  uiContext.mockReset();
  jest
    .mocked(createUiServerClient)
    .mockReturnValue({ context: uiContext, dashboardConfig } as never);
});

describe.each(["en", "ar"])("Portal role landing (%s)", (locale) => {
  beforeEach(() => {
    jest.mocked(getPublicConfig).mockReturnValue({
      appName: locale === "ar" ? "البوابة" : "Portal",
      locale,
      authMethods: ["password"],
    } as never);
  });

  test("a signed-in sender lands on the shipment list", async () => {
    signIn("sender_user");
    await expect(PortalHomePage({})).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith("/resources/shipments");
  });

  test("the landing keeps the app base path", async () => {
    mockPortal.appBasePath = "/portal";
    signIn("sender_user");
    await expect(PortalHomePage({})).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith("/portal/resources/shipments");
  });

  test.each<string | null>(["client_admin", "ops_admin", null])(
    "role %s without a configured landing keeps the dashboard",
    async (role) => {
      signIn(role);
      const markup = await renderPage(PortalHomePage);
      expect(markup).toContain('data-testid="portal-dashboard-ready"');
      expect(markup).toContain(`data-locale="${locale}"`);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  test("an unreadable landing configuration keeps the sender on the dashboard", async () => {
    dashboardConfig.mockRejectedValue({
      message: "canceling statement due to statement timeout",
      code: "57014",
      details: null,
      hint: null,
    });
    signIn("sender_user");
    expect(await renderPage(PortalHomePage)).toContain(
      'data-testid="portal-dashboard-ready"',
    );
    expect(redirect).not.toHaveBeenCalled();
  });

  test.each(reservedLandings)(
    "a configured landing of %j keeps the sender on the dashboard without redirecting",
    async (path) => {
      dashboardConfig.mockResolvedValue({
        landing: { portal: [{ user_types: ["sender_user"], path }] },
      });
      signIn("sender_user");
      const markup = await renderPage(PortalHomePage);
      expect(markup).toContain('data-testid="portal-dashboard-ready"');
      expect(markup).toContain(`data-locale="${locale}"`);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  test("a reserved landing under the base path keeps the dashboard too", async () => {
    mockPortal.appBasePath = "/portal";
    dashboardConfig.mockResolvedValue({
      landing: { portal: [{ user_types: ["sender_user"], path: "/signin/" }] },
    });
    signIn("sender_user");
    expect(await renderPage(PortalHomePage)).toContain(
      'data-testid="portal-dashboard-ready"',
    );
    expect(redirect).not.toHaveBeenCalled();
  });

  test("the dashboard stays one click away at /overview for a sender", async () => {
    signIn("sender_user");
    const markup = await renderPage(PortalOverviewPage);
    expect(markup).toContain('data-testid="portal-dashboard-ready"');
    expect(markup).toContain(`data-locale="${locale}"`);
    expect(redirect).not.toHaveBeenCalled();
  });

  test("an anonymous visitor keeps today's sign-in gate and nothing reads the landing", async () => {
    signOut();
    const markup = await renderPage(PortalHomePage);
    expect(markup).toContain('data-testid="portal-auth-required"');
    expect(markup).not.toContain("portal-dashboard-ready");
    expect(dashboardConfig).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  test("a sender's Overview item opens /overview, so it reaches the dashboard without bouncing", async () => {
    signIn("sender_user");
    expect(await renderedOverviewHref()).toEqual({
      overview: "/overview",
      shipments: "/portal/resources/shipments",
    });
    mockPortal.appBasePath = "/portal";
    expect((await renderedOverviewHref()).overview).toBe("/portal/overview");
  });

  test("a role that keeps the dashboard keeps the stored Overview href", async () => {
    signIn("client_admin");
    expect((await renderedOverviewHref()).overview).toBe("/portal");
  });

  test("the Console has no dashboard route, so it never reads a landing", async () => {
    signIn("client_admin");
    expect((await renderedOverviewHref("console")).overview).toBe("/portal");
    expect(dashboardConfig).not.toHaveBeenCalled();
  });
});

describe("resolveAppLandingHref", () => {
  const resolve = (
    config: unknown,
    userType: string | null,
    appKey = "portal",
  ) =>
    resolveAppLandingHref(config as never, {
      appKey,
      appBasePath: "",
      userType,
    });

  test("uses the first rule of the requested app that lists the role", () => {
    const config = {
      landing: {
        portal: [
          { user_types: ["client_admin"], path: "/tracking" },
          { user_types: [" sender_user "], path: "/resources/shipments" },
          { user_types: ["sender_user"], path: "/tracking" },
        ],
      },
    };
    expect(resolve(config, "sender_user")).toBe("/resources/shipments");
    expect(resolve(landingConfig, "client_admin")).toBeNull();
    expect(resolve(landingConfig, "client_admin", "console")).toBe(
      "/operations",
    );
  });

  test.each<[string, unknown, string | null]>([
    ["no role", landingConfig, null],
    ["no configuration", null, "sender_user"],
    ["no landing map", { max_sections: 4 }, "sender_user"],
    [
      "a non-array rule list",
      {
        landing: { portal: { user_types: ["sender_user"], path: "/tracking" } },
      },
      "sender_user",
    ],
    [
      "a non-array role list",
      {
        landing: { portal: [{ user_types: "sender_user", path: "/tracking" }] },
      },
      "sender_user",
    ],
  ])("keeps the dashboard with %s", (_label, config, userType) => {
    expect(resolve(config, userType)).toBeNull();
  });

  test.each(reservedLandings)(
    "rejects the self, sign-in, auth or API landing %j",
    (path) => {
      const config = { landing: { portal: [{ user_types: ["sender_user"], path }] } };
      for (const appBasePath of ["", "/portal"]) {
        expect(
          resolveAppLandingHref(config as never, {
            appKey: "portal",
            appBasePath,
            userType: "sender_user",
            dashboardPath: "/overview",
          }),
        ).toBeNull();
      }
    },
  );

  test.each(["/resources/shipments", "/resources/shipments/", "/tracking", "/signing", "/apis", "/overviews"])(
    "keeps the ordinary page landing %j",
    (path) => {
      expect(
        resolveAppLandingHref(
          { landing: { portal: [{ user_types: ["sender_user"], path }] } } as never,
          {
            appKey: "portal",
            appBasePath: "",
            userType: "sender_user",
            dashboardPath: "/overview",
          },
        ),
      ).toBe(path);
    },
  );

  test.each(["/a/./b", "/a/."])("rejects the dot segment path %j", (path) => {
    expect(
      resolve(
        { landing: { portal: [{ user_types: ["sender_user"], path }] } },
        "sender_user",
      ),
    ).toBeNull();
  });

  test.each([
    "//evil.example/x",
    "https://evil.example/x",
    "/a/../b",
    "/a//b",
    "/tracking?next=//evil",
    "tracking",
    "/",
    "",
  ])("rejects the unsafe or non-page path %j", (path) => {
    expect(
      resolve(
        { landing: { portal: [{ user_types: ["sender_user"], path }] } },
        "sender_user",
      ),
    ).toBeNull();
  });
});

describe("pointAppHomeNavigationAt", () => {
  const nested: UiNavigation = {
    app: "portal",
    sections: [
      {
        id: "home",
        label: "Home",
        items: [
          { id: "root", label: "Root", href: "/" },
          {
            id: "group",
            label: "Group",
            href: null,
            items: [{ id: "child", label: "Child", href: "/portal/" }],
          },
          { id: "tracking", label: "Tracking", href: "/portal/tracking" },
        ],
      },
    ],
  };

  test("re-points every item that opens the app home, including nested ones", () => {
    const items = pointAppHomeNavigationAt(nested, {
      appBasePath: "",
      dashboardPath: "/overview",
    }).sections[0]!.items;
    expect(items[0]!.href).toBe("/overview");
    expect(items[1]!.href).toBeNull();
    expect(items[1]!.items?.[0]?.href).toBe("/overview");
    expect(items[2]!.href).toBe("/portal/tracking");
  });

  test("leaves navigation unchanged for an unsafe dashboard path", () => {
    expect(
      pointAppHomeNavigationAt(nested, {
        appBasePath: "",
        dashboardPath: "//evil.example",
      }),
    ).toBe(nested);
  });
});
