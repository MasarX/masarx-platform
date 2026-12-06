// #428: with no session the shared root layout shows a minimal frame (brand, theme and the page) with no app chrome.
import { renderToStaticMarkup } from "react-dom/server.node";
import { within } from "@testing-library/react";
import { createRootLayout, type AppAuthMode, type AppKey } from "../../apps/shared/app-layout";
import { createUiServerClient } from "@masarx/api/server";
import { createUiTranslator } from "../../packages/ui/src/i18n";

let mockLocale = "en";
let mockSignedIn = false;

// The real AppShell and PageContainer render; navigation, context strip and sign-in are markers.
jest.mock("@masarx/ui", () => {
  const React = require("react");
  return {
    ...jest.requireActual("../../packages/ui/src/capabilities"),
    localizeNavigation: (navigation: unknown) => navigation,
    AppShell: jest.requireActual("../../packages/ui/src/app-shell").AppShell,
    PageContainer: jest.requireActual("../../packages/ui/src/page-container").PageContainer,
    NavigationNext: () => React.createElement("nav", { "data-testid": "navigation-list" }),
    ContextStrip: () => React.createElement("div", { "data-testid": "ui-context-strip" }),
    AuthGate: ({ children, forceAuth }: { children?: import("react").ReactNode; forceAuth?: boolean }) =>
      React.createElement("section", { "data-testid": "auth-gate", "data-force-auth": String(Boolean(forceAuth)) }, children),
  };
});
jest.mock("@masarx/ui/client", () => {
  const React = require("react");
  const wrap = ({ children }: { children?: import("react").ReactNode }) => React.createElement(React.Fragment, null, children);
  return { ErrorBoundary: wrap, QueryProvider: wrap, ThemeProvider: wrap, ToastHost: wrap, UiNavigationProvider: wrap,
    ErrorReload: () => null, ThemeToggle: () => React.createElement("div", { "data-testid": "theme-toggle" }) };
});
jest.mock("next/navigation", () => ({ usePathname: () => "/tracking" }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth", () => ({
  getVerifiedAccessToken: async () => mockSignedIn
    ? { user: { id: "user-1" }, accessToken: "verified-test-token", error: null }
    : { user: null, accessToken: null, error: new Error("verified_access_token_required") },
}));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ appName: "Layout test", locale: mockLocale, authMethods: [] }),
}));
jest.mock("../../apps/shared/ui-context-cache", () => ({
  loadUiContextCached: ({ load }: { load: () => unknown }) => load(),
}));
jest.mock("../../apps/shared/ui-telemetry", () => ({ UiTelemetryReporter: () => null }));

const containers: HTMLElement[] = [];
afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});
beforeEach(() => {
  jest.mocked(createUiServerClient).mockReturnValue({
    context: async () => ({
      me: { user: { id: "user-1", user_type: "ops_admin" }, org: null, access_scope: null, capabilities: [] },
      navigation: { app: null, sections: [] },
    }),
  } as any);
});

async function renderLayout(appKey: AppKey, authMode: AppAuthMode) {
  const Layout = createRootLayout({ appKey, appBasePath: "", loadMessages: async () => ({}), authMode });
  const markup = renderToStaticMarkup(await Layout({ children: <p>Page content</p> }));
  const parsed = new DOMParser().parseFromString(markup, "text/html");
  const container = document.createElement("div");
  container.append(...Array.from(parsed.body.childNodes, (node) => document.importNode(node, true)));
  document.body.append(container);
  containers.push(container);
  return { dom: within(container), html: parsed.documentElement };
}

describe.each(["en", "ar"])("shared root layout (%s)", (locale) => {
  const nav = createUiTranslator("ui.navigation", { locale });
  const shell = createUiTranslator("ui.appShell", { locale });
  beforeEach(() => {
    mockLocale = locale;
  });

  test.each([
    ["console", "required"],
    ["portal", "optional"],
  ] as const)("signed out, %s shows only the brand, theme and the page", async (appKey, authMode) => {
    mockSignedIn = false;
    const { dom, html } = await renderLayout(appKey, authMode);

    expect(html.getAttribute("lang")).toBe(locale);
    expect(html.getAttribute("dir")).toBe(locale === "ar" ? "rtl" : "ltr");
    const frame = dom.getByTestId(`${appKey}-signed-out-frame`);
    expect(within(frame).getByText("Layout test")).toBeTruthy();
    expect(within(frame).getByTestId("theme-toggle")).toBeTruthy();
    const main = within(frame).getByRole("main");
    expect(main.id).toBe("main-content");
    expect(within(main).getByText("Page content")).toBeTruthy();
    // The page stays behind the sign-in gate where the app requires it.
    expect(dom.getByTestId("auth-gate").getAttribute("data-force-auth")).toBe(String(authMode === "required"));

    expect(dom.queryByTestId(`${appKey}-app-shell-sidebar`)).toBeNull();
    expect(dom.queryByTestId("navigation-list")).toBeNull();
    expect(dom.queryByTestId("ui-context-strip")).toBeNull();
    expect(dom.queryByTestId(`${appKey}-app-shell-account-open`)).toBeNull();
    for (const name of [nav("collapseAria"), nav("openMobileAria"), nav("commandPaletteAria"), shell("layoutFullAria")]) {
      expect(dom.queryAllByRole("button", { name })).toHaveLength(0);
    }
  });

  test("signed in, the full shell still renders", async () => {
    mockSignedIn = true;
    const { dom } = await renderLayout("portal", "optional");

    expect(dom.queryByTestId("portal-signed-out-frame")).toBeNull();
    expect(dom.getByTestId("portal-app-shell-sidebar")).toBeTruthy();
    expect(dom.getByTestId("navigation-list")).toBeTruthy();
    expect(dom.getByTestId("portal-app-shell-account-open")).toBeTruthy();
    expect(dom.getAllByRole("button", { name: nav("collapseAria") })).toHaveLength(1);
  });
});
