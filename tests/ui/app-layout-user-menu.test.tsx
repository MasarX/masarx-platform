import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server.node";
import { within } from "@testing-library/react";
import { DefaultAppFrame } from "../../apps/shared/app-default-frame";
import { createRootLayout } from "../../apps/shared/app-layout";
import { createUiServerClient } from "@masarx/api/server";
import { getVerifiedAccessToken } from "@masarx/auth";

// Real RootLayout and ContextStrip; the shell mock shows where the layout puts the menu and the page.
jest.mock("@masarx/ui", () => {
  const React = require("react");
  const wrap = ({ children }: { children?: import("react").ReactNode }) => React.createElement(React.Fragment, null, children);
  const AppShell = ({ accountMenu, children }: {
    accountMenu?: { label?: string | null; content: import("react").ReactNode } | null;
    children?: import("react").ReactNode;
  }) => React.createElement(React.Fragment, null,
    React.createElement("header", { "data-testid": "shell-user-menu", "data-label": accountMenu?.label ?? "" },
      accountMenu?.content ?? null),
    React.createElement("div", { "data-testid": "shell-page" }, children));
  return {
    ...jest.requireActual("../../packages/ui/src/capabilities"),
    ContextStrip: jest.requireActual("../../packages/ui/src/context-strip").ContextStrip,
    SkipLink: jest.requireActual("../../packages/ui/src/skip-link").SkipLink,
    AppShell, PageContainer: wrap, AuthGate: wrap, NavigationNext: () => null,
  };
});
jest.mock("@masarx/ui/client", () => {
  const React = require("react");
  const wrap = ({ children }: { children?: import("react").ReactNode }) => React.createElement(React.Fragment, null, children);
  return { ErrorBoundary: wrap, QueryProvider: wrap, ThemeProvider: wrap, ToastHost: wrap,
    UiNavigationProvider: wrap, ErrorReload: () => null, ThemeToggle: () => null };
});
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth", () => ({ getVerifiedAccessToken: jest.fn() }));
jest.mock("@masarx/config", () => ({
  getPublicConfig: () => ({ appName: "Portal", locale: "en", authMethods: [] }),
  getUiDefaults: jest.requireActual("@masarx/config").getUiDefaults,
}));
jest.mock("../../apps/shared/ui-context-cache", () => ({
  loadUiContextCached: ({ load }: { load: () => unknown }) => load(),
}));
jest.mock("../../apps/shared/ui-telemetry", () => ({ UiTelemetryReporter: () => null }));
jest.mock("../../packages/ui/src/use-toast", () => ({ useToast: () => ({ toast: jest.fn() }) }));
jest.mock("../../packages/ui/src/read-registry-client", () => ({ useReadRegistry: () => ({ data: {
  scopes: [{ scope_type: "sender", scope_id: "scope-sender", scope_label: "Sender one", href: "/scope/sender" }],
} }) }));
jest.mock("../../packages/ui/src/i18n", () => ({
  createUiTranslator: () => (key: string) => key === "scopeSwitcher.aria" ? "Change scope" : key,
}));

const containers: HTMLElement[] = [];
afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

async function renderLayout(signedIn: boolean, email: string | null = "sender@example.test") {
  const context = jest.fn().mockResolvedValue({ me: {
    user: { id: "user-1", email, user_type: "sender_user" },
    org: { id: "org-1", name: "Sender organization" },
    access_scope: { scope_type: "sender", scope_id: "scope-sender", scope_label: null },
    capabilities: [], settings_resolution_id: null,
  }, navigation: { app: null, sections: [] } });
  jest.mocked(createUiServerClient).mockReturnValue({ context } as any);
  jest.mocked(getVerifiedAccessToken).mockResolvedValue((signedIn
    ? { user: { id: "user-1" }, accessToken: "verified-test-token", error: null }
    : { user: null, accessToken: null, error: new Error("verified_access_token_required") }) as any);
  const Layout = createRootLayout({ frame: DefaultAppFrame, appKey: "portal", appBasePath: "", loadMessages: async () => ({}) });
  const markup = renderToStaticMarkup(await Layout({ children: <section data-testid="page">Page content</section> }));
  const parsed = new DOMParser().parseFromString(markup, "text/html");
  const container = document.createElement("div");
  container.append(...Array.from(parsed.body.childNodes, node => document.importNode(node, true)));
  document.body.append(container);
  containers.push(container);
  return within(container);
}

test("signed-in access details live in the user menu and the page comes first", async () => {
  const dom = await renderLayout(true);
  const page = dom.getByTestId("shell-page");
  expect(page.firstElementChild).toBe(dom.getByTestId("page"));
  expect(within(page).queryByTestId("ui-context-strip-signed-in")).toBeNull();

  const menu = dom.getByTestId("shell-user-menu");
  expect(menu).toHaveAttribute("data-label", "sender@example.test");
  expect(within(menu).getByTestId("ui-context-strip-signed-in")).toHaveTextContent("sender@example.test");
  expect(within(menu).getByTestId("ui-context-strip-org")).toHaveTextContent("Sender organization");
  expect(within(menu).getByTestId("ui-context-strip-scope")).toHaveTextContent("sender scope-sender");
  expect(within(menu).getByRole("combobox", { name: "Change scope" })).toHaveValue("sender::scope-sender");
  expect(within(menu).getByTestId("ui-context-strip-sign-out")).toHaveAttribute(
    "href", expect.stringContaining("/auth/sign-out"),
  );
});

test("an account with no email gets no trigger label, so the shell shows the menu title, never the id", async () => {
  const dom = await renderLayout(true, null);
  expect(dom.getByTestId("shell-user-menu")).toHaveAttribute("data-label", "");
});

test("signed-out pages get no user menu and no access details", async () => {
  const dom = await renderLayout(false);
  expect(dom.queryByTestId("shell-user-menu")).toBeNull();
  expect(dom.queryByTestId("ui-context-strip-sign-out")).toBeNull();
  expect(within(dom.getByTestId("portal-signed-out-frame")).getByTestId("page")).toBeTruthy();
});
