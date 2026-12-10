import { renderToStaticMarkup } from "react-dom/server.node";
import type { ReactElement } from "react";
import { redirect } from "next/navigation";
import { createUiServerClient } from "@masarx/api/server";
import { resolveAppLandingHref } from "../../packages/ui/src/app-landing";
import PortalHomePage from "../../apps/portal/app/page";
import PortalOverviewPage from "../../apps/portal/app/overview/page";

const mockPortalContext: { current: Record<string, unknown> } = { current: {} };

jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("NEXT_REDIRECT");
  }),
}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth", () => ({ getVerifiedAccessToken: jest.fn() }));
jest.mock("@masarx/config", () => ({
  getPublicConfig: jest.fn(),
  getUiDefaults: jest.requireActual("@masarx/config").getUiDefaults,
}));
jest.mock("@masarx/ui/client", () => ({}));
jest.mock("../../apps/shared/ui-context-cache", () => ({
  loadUiContextCached: jest.fn(),
}));
jest.mock("../../apps/shared/ui-telemetry", () => ({
  UiTelemetryReporter: () => null,
}));
// The real landing resolver; the dashboard and sign-in gate are markers so each test reads which page rendered.
jest.mock("@masarx/ui", () => {
  const React = require("react");
  return {
    resolveAppLandingHref: jest.requireActual(
      "../../packages/ui/src/app-landing",
    ).resolveAppLandingHref,
    LoadingState: () => null,
    AuthGate: ({ testIdPrefix }: { testIdPrefix: string }) =>
      React.createElement("div", {
        "data-testid": `${testIdPrefix}-auth-required`,
      }),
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
// The real required-auth guard with the Portal's defaults; only the loaded context is supplied by the test.
jest.mock("../../apps/portal/app/app-context", () => {
  const { createConfigGuardedPage } = jest.requireActual(
    "../../apps/shared/app-layout",
  );
  return {
    withPortalConfig: (
      render: unknown,
      options?: { authMode?: string; testIdPrefix?: string },
    ) =>
      createConfigGuardedPage({
        loadContext: async () => mockPortalContext.current,
        render,
        authMode: options?.authMode ?? "required",
        testIdPrefix: options?.testIdPrefix ?? "portal",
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

const dashboardConfig = jest.fn();

function signedIn(locale: string, userType: string | null, appBasePath = "") {
  return {
    appKey: "portal",
    appBasePath,
    appName: locale === "ar" ? "البوابة" : "Portal",
    config: { appName: "Portal", locale, authMethods: ["password"] },
    configError: null,
    locale,
    isRtl: locale === "ar",
    messages: { app: { title: locale === "ar" ? "البوابة" : "Portal" } },
    me: { user: { id: "user-1", user_type: userType } },
    hasSession: true,
    contextError: null,
    safeBasePath: appBasePath,
  };
}

async function renderPage(page: typeof PortalHomePage) {
  return renderToStaticMarkup((await page({})) as ReactElement);
}

beforeEach(() => {
  jest.mocked(redirect).mockClear();
  dashboardConfig.mockReset().mockResolvedValue(landingConfig);
  jest
    .mocked(createUiServerClient)
    .mockReturnValue({ dashboardConfig } as never);
});

describe.each(["en", "ar"])("Portal role landing (%s)", (locale) => {
  test("a signed-in sender lands on the shipment list", async () => {
    mockPortalContext.current = signedIn(locale, "sender_user");
    await expect(PortalHomePage({})).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith("/resources/shipments");
  });

  test("the landing keeps the app base path", async () => {
    mockPortalContext.current = signedIn(locale, "sender_user", "/portal");
    await expect(PortalHomePage({})).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith("/portal/resources/shipments");
  });

  test.each<string | null>(["client_admin", "ops_admin", null])(
    "role %s without a configured landing keeps the dashboard",
    async (role) => {
      mockPortalContext.current = signedIn(locale, role);
      const markup = await renderPage(PortalHomePage);
      expect(markup).toContain('data-testid="portal-dashboard-ready"');
      expect(markup).toContain(`data-locale="${locale}"`);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  test("an unreadable landing configuration keeps the sender on the dashboard", async () => {
    dashboardConfig.mockRejectedValue(new Error("statement timeout"));
    mockPortalContext.current = signedIn(locale, "sender_user");
    expect(await renderPage(PortalHomePage)).toContain(
      'data-testid="portal-dashboard-ready"',
    );
    expect(redirect).not.toHaveBeenCalled();
  });

  test("the dashboard stays one click away at /overview for a sender", async () => {
    mockPortalContext.current = signedIn(locale, "sender_user");
    const markup = await renderPage(PortalOverviewPage);
    expect(markup).toContain('data-testid="portal-dashboard-ready"');
    expect(markup).toContain(`data-locale="${locale}"`);
    expect(redirect).not.toHaveBeenCalled();
  });

  test("an anonymous visitor keeps today's sign-in gate and nothing reads the landing", async () => {
    mockPortalContext.current = {
      ...signedIn(locale, null),
      me: null,
      hasSession: false,
    };
    const markup = await renderPage(PortalHomePage);
    expect(markup).toContain('data-testid="portal-auth-required"');
    expect(markup).not.toContain("portal-dashboard-ready");
    expect(dashboardConfig).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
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
