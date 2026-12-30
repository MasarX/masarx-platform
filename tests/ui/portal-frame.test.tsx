import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UiNavigationSection, UiReadRegistry } from "@masarx/api";
import ar from "../../apps/portal/messages/areas/ar/frame.json";
import en from "../../apps/portal/messages/areas/en/frame.json";
import { Frame, type FrameProps } from "../../apps/portal/app/_frame/frame";
import { PageError } from "../../apps/portal/app/_frame/page-error";
import { ToastHost } from "../../packages/ui/src/use-toast";
import { resolveTenantBranding } from "@masarx/config/tenant-branding";

let mockRegistry: UiReadRegistry = { resources: [], scopes: null };
const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ usePathname: () => "/tracking", useRouter: () => ({ push: jest.fn(), refresh: mockRefresh }) }));
jest.mock("../../packages/ui/src/read-registry-client", () => ({ useReadRegistry: () => ({ data: mockRegistry, isError: false }) }));

const sections: UiNavigationSection[] = [
  { id: "home", label: "Home", items: [{ id: "portal-home", label: "Home", href: "/portal" }] },
  { id: "shipments", label: "Shipments", items: [
    { id: "portal-tracking", label: "Track", href: "/portal/tracking", capability: "shipments.read" },
    { id: "portal-labels", label: "Labels", href: "/portal/resources/labels", capability: "labels.read" },
  ] },
];
const props: FrameProps = {
  appName: "Portal",
  locale: "en",
  basePath: "",
  sections,
  capabilities: ["shipments.read"],
  organizationId: "org-1",
  account: {
    id: "user-1", email: "sender@example.test", organization: "Najd Delivery",
    scopeType: "sender", scopeId: "scope-1", scopeName: "Najd Store",
    signOut: { href: "/auth/sign-out", requestId: "req-1" }, requestAccess: null,
    details: [
      { key: "userId", value: "user-1" },
      { key: "scopeType", value: "sender" },
      { key: "scopeId", value: "scope-1" },
    ],
  },
  skipLink: null,
  children: <h1>Track</h1>,
};

const show = (node: React.ReactNode, locale: "en" | "ar" = "en") => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale={locale} messages={{ portal: { frame: locale === "ar" ? ar : en } }}>
        <ToastHost>{node}</ToastHost>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
};

beforeEach(() => {
  window.localStorage.clear();
  mockRegistry = { resources: [], scopes: null };
});

test("the menu marks the open page and leaves out pages the person cannot open", () => {
  show(<Frame {...props} />);
  const menu = screen.getByTestId("navigation-list");
  expect(within(menu).getAllByRole("link").map((link) => link.textContent)).toEqual(["Home", "Track"]);
  expect(within(menu).getByRole("link", { name: "Track" })).toHaveAttribute("aria-current", "page");
});

test("switching organizations replaces the Portal mark and validated color tokens", () => {
  const orgA = resolveTenantBranding({ organizationId: "org-a", name: "A Logistics", logoUrl: "https://cdn.example.test/a.svg", primaryColor: "#123456", accentColor: "#0f766e" });
  const orgB = resolveTenantBranding({ organizationId: "org-b", name: "B Express", logoUrl: "https://cdn.example.test/b.svg", primaryColor: "#1d4ed8", accentColor: "#ffffff", locale: "ar" });
  const view = show(<Frame {...props} branding={orgA} />);
  const shell = screen.getByTestId("portal-app-shell-toolbar").parentElement!;
  expect(shell).toHaveAttribute("data-tenant-branding", "org-a");
  expect(shell.querySelector("img")).toHaveAttribute("src", orgA.logoUrl);
  expect(shell.style.getPropertyValue("--action")).toBe(orgA.primaryColor);
  view.rerender(<NextIntlClientProvider locale="ar" messages={{ portal: { frame: ar } }}><QueryClientProvider client={new QueryClient()}><ToastHost><Frame {...props} organizationId="org-b" branding={orgB} /></ToastHost></QueryClientProvider></NextIntlClientProvider>);
  const switchedShell = screen.getByTestId("portal-app-shell-toolbar").parentElement!;
  expect(switchedShell).toHaveAttribute("data-tenant-branding", "org-b");
  expect(switchedShell.querySelector("img")).toHaveAttribute("src", orgB.logoUrl);
  expect(switchedShell.style.getPropertyValue("--action")).toBe(orgB.primaryColor);
  expect(screen.getByTestId("portal-app-shell-toolbar")).toHaveTextContent("B Express");
});

test("the icon menu keeps the names for screen readers and is remembered per person", async () => {
  const { unmount } = show(<Frame {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: en.menu.collapse }));
  expect(screen.getByTestId("portal-app-shell-sidebar")).toHaveAttribute("data-collapsed", "true");
  expect(within(screen.getByTestId("navigation-list")).getByRole("link", { name: "Track" })).toBeInTheDocument();
  unmount();

  const again = show(<Frame {...props} />);
  await waitFor(() => expect(screen.getByTestId("portal-app-shell-sidebar")).toHaveAttribute("data-collapsed", "true"));
  again.unmount();

  show(<Frame {...props} account={{ ...props.account, id: "user-2" }} />);
  expect(screen.getByTestId("portal-app-shell-sidebar")).toHaveAttribute("data-collapsed", "false");
});

test("on a phone the menu button opens the menu and choosing a page closes it", async () => {
  show(<Frame {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: en.menu.open }));
  const drawer = screen.getByRole("dialog", { name: "Portal" });
  const link = within(drawer).getByRole("link", { name: "Track" });
  link.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(link);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("the account menu says who, where and what in plain words, keeps ids in details and signs out", async () => {
  mockRegistry = { resources: [], scopes: [
    { scope_type: "sender", scope_id: "scope-1", scope_label: "Najd Store", href: "/scope/1" },
    { scope_type: "client", scope_id: "client-1", scope_label: "Najd Retail", href: "/scope/2" },
  ] } as UiReadRegistry;
  show(<Frame {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "sender@example.test, account" }));
  const menu = screen.getByTestId("portal-app-shell-account-menu");
  expect(within(menu).getByTestId("ui-context-strip-signed-in")).toHaveTextContent("sender@example.test");
  expect(within(menu).getByTestId("ui-context-strip-org")).toHaveTextContent("Najd Delivery");
  expect(within(menu).getByTestId("ui-context-strip-scope").textContent).toMatch(/Najd Store. \(sender\)/);
  expect(within(menu).getByTestId("ui-context-strip-details")).not.toHaveAttribute("open");
  const technical = within(menu).getByTestId("ui-context-strip-details");
  fireEvent.click(within(technical).getByTestId("ui-context-strip-details-trigger"));
  expect(technical).toHaveAttribute("open");
  expect(within(technical).getByTestId("ui-context-strip-detail-scopeType")).toHaveTextContent("sender");
  expect(within(technical).getByTestId("ui-context-strip-detail-scopeId")).toHaveTextContent("scope-1");
  fireEvent.click(within(technical).getByTestId("ui-context-strip-details-trigger"));
  expect(technical).not.toHaveAttribute("open");
  expect(within(menu).getByRole("combobox", { name: en.account.switch })).toHaveValue("sender::scope-1");
  expect(within(menu).getByTestId("ui-context-strip-sign-out")).toHaveAttribute("href", "/auth/sign-out?request_id=req-1");
});

test("a failed page offers another try, keeps raw text out of reference, and a refused one does not", () => {
  const reset = jest.fn();
  const unsafeError = Object.assign(new Error("boom Bearer secret-token"), {
    digest: "Bearer secret-token",
  });
  const { unmount } = show(<PageError error={unsafeError} reset={reset} />, "ar");
  const alert = screen.getByTestId("portal-page-error");
  expect(alert.textContent).not.toContain("secret-token");
  expect(alert.textContent).not.toContain("boom");
  fireEvent.click(screen.getByRole("button", { name: ar.states.retry }));
  expect(reset).toHaveBeenCalled();
  expect(mockRefresh).toHaveBeenCalled();
  unmount();

  const reqId = "550e8400-e29b-41d4-a716-446655440627";
  const refError = Object.assign(new Error("internal stack"), { digest: `request:${reqId}` });
  const { unmount: unmountRef } = show(<PageError error={refError} reset={reset} />, "ar");
  expect(screen.getByText(reqId).tagName).toBe("BDI");
  unmountRef();

  show(<PageError error={Object.assign(new Error("permission denied"), { code: "42501" })} reset={reset} />);
  expect(screen.getByTestId("portal-no-access")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});
