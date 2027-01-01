import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createUiServerClient } from "@masarx/api/server";
import { createAppViewContext, type AppKey } from "../../apps/shared/app-layout";
import { DefaultAppFrame } from "../../apps/shared/app-default-frame";
import { PortalFrame } from "../../apps/portal/app/_frame/portal-frame";
import { loadMessages as portalMessages } from "../../apps/portal/i18n";
import { loadMessages as consoleMessages } from "../../apps/console/i18n";
import { ToastHost } from "../../packages/ui/src/use-toast";

const mockReadProfile = jest.fn();
const mockSignedUrl = jest.fn();
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({
    listNotifications: async () => ({ items: [] }),
    organizationProfile: { read: mockReadProfile, signedUrl: mockSignedUrl },
  }),
}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth", () => ({
  getVerifiedAccessToken: async () => ({ user: { id: "person" }, accessToken: "synthetic", error: null }),
}));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ appName: "Portal", locale: "en", authMethods: [] }),
}));
jest.mock("@masarx/ui", () => ({
  ...jest.requireActual("../../packages/ui/src/capabilities"),
  AppShell: jest.requireActual("../../packages/ui/src/app-shell").AppShell,
  SkipLink: jest.requireActual("../../packages/ui/src/skip-link").SkipLink,
  localizeNavigation: (navigation: unknown) => navigation,
  NavigationNext: () => null,
  ContextStrip: () => null,
}));
jest.mock("next/navigation", () => ({
  usePathname: () => "/tracking",
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("../../packages/ui/src/read-registry-client", () => ({
  useReadRegistry: () => ({ data: { resources: [], scopes: null }, isError: false }),
}));
jest.mock("../../apps/shared/ui-telemetry", () => ({ UiTelemetryReporter: () => null }));

const getResource = jest.fn();
const context = jest.fn();
let client: QueryClient;
beforeEach(() => {
  jest.clearAllMocks();
  mockReadProfile.mockReset();
  mockSignedUrl.mockReset();
  getResource.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.mocked(createUiServerClient).mockReturnValue({ context, getResource } as never);
});
afterEach(() => client.clear());

async function shell(
  appKey: AppKey,
  id: string | null,
  capabilities = ["organizations.read"],
  locale = "en",
  scope = "tenant",
) {
  const name = "Session " + id;
  const loadMessages = appKey === "portal" ? portalMessages : consoleMessages;
  context.mockResolvedValue({
    me: {
      user: { id: "person" },
      org: id ? { id, name } : null,
      access_scope: {
        scope_type: scope,
        scope_id: scope === "sender" ? "sender" : null,
        scope_label: scope === "sender" ? "Store" : scope === "tenant" && id ? name : null,
      },
      capabilities,
    },
    navigation: { app: null, sections: [] },
  });
  const view = await createAppViewContext({ appKey, appBasePath: "", loadMessages, readLocale: async () => locale });
  if (!("hasSession" in view)) throw new Error("Missing app configuration");
  expect(view.contextError).toBeNull();
  const Frame = appKey === "portal" ? PortalFrame : DefaultAppFrame;
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale={view.locale} messages={view.messages}>
        <ToastHost>
          <div dir={view.isRtl ? "rtl" : "ltr"}>
            <Frame context={view}>
              <div>Content</div>
            </Frame>
          </div>
        </ToastHost>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

test("Console keeps one banner with the masked session brand across sidebar and drawer changes", async () => {
  render(await shell("console", "a", ["console_metadata.read", "shipments.read"]));
  const assertSingleBrand = () => {
    const banner = screen.getByRole("banner");
    expect(banner).toContainElement(document.getElementById("console-app-shell-name"));
    const labels = document.querySelectorAll('[data-evidence-mask="context-identity"]');
    expect(labels).toHaveLength(1);
    expect(banner).toContainElement(labels[0]);
    expect(labels[0]).toHaveTextContent("Session a");
    expect(screen.getAllByText("Session a")).toHaveLength(1);
    expect(labels[0].closest(".hidden, .lg\\:hidden, [aria-hidden=true]")).toBeNull();
  };
  assertSingleBrand();
  const toggle = screen.getByTestId("console-app-shell-sidebar-toggle-main");
  fireEvent.click(toggle);
  expect(screen.getByTestId("console-app-shell-sidebar")).toHaveAttribute("aria-hidden", "true");
  assertSingleBrand();
  const banner = screen.getByRole("banner");
  fireEvent.click(screen.getByTestId("console-app-shell-mobile-open"));
  expect(await screen.findByTestId("console-app-shell-mobile-close")).toBeVisible();
  // The modal drawer hides the rest of the page from assistive technology.
  expect(screen.getByRole("banner", { hidden: true })).toBe(banner);
  expect(screen.getAllByText("Session a")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("console-app-shell-mobile-close"));
  await waitFor(() => expect(screen.queryByTestId("console-app-shell-mobile-close")).toBeNull());
  fireEvent.click(toggle);
  assertSingleBrand();
  expect(getResource).not.toHaveBeenCalled();
  expect(mockReadProfile).not.toHaveBeenCalled();
});

describe.each(["portal", "console"] as const)("%s tenant identity", (appKey) => {
  const header = () =>
    appKey === "portal"
      ? screen.getByTestId("portal-app-shell-toolbar").querySelector("a")!
      : document.getElementById("console-app-shell-name")!;

  test("the mounted shell switches from A to Arabic B and discards failed and stale logos", async () => {
    getResource
      .mockResolvedValueOnce({
        id: "a",
        name: "A Logistics",
        default_settings: { branding: { logo_url: "https://cdn.example.test/a.svg", primary_color: "#123456" } },
      })
      .mockResolvedValueOnce({
        id: "b",
        name: "شركة باء",
        default_settings: {
          branding: {
            organizationId: "a",
            orgName: "Wrong tenant",
            logo_url: "https://cdn.example.test/b.svg",
            primary_color: "#1d4ed8",
            secondary_color: "#ffffff",
          },
        },
      });
    const view = render(await shell(appKey, "a"));
    const first = header();
    expect(getResource).toHaveBeenCalledWith("organizations", "a");
    expect(first).toHaveTextContent("A Logistics");
    expect(first).not.toHaveTextContent("Session a");
    expect(first.closest("[dir]")).toHaveAttribute("dir", "ltr");
    expect(first.querySelector("img")).toHaveAttribute("src", "https://cdn.example.test/a.svg");
    expect(first.querySelector("[style]")).toHaveStyle({ "--ui-action": "18 52 86" });
    fireEvent.error(first.querySelector("img")!);
    expect(first.querySelector("img")).toBeNull();
    expect(first.querySelector("svg .fill-ui-action")).toBeInTheDocument();

    view.rerender(await shell(appKey, "b", ["organizations.read"], "ar"));
    expect(header()).toBe(first);
    expect(getResource).toHaveBeenLastCalledWith("organizations", "b");
    expect(first.closest("[dir]")).toHaveAttribute("dir", "rtl");
    expect(first.querySelector("img")).toHaveAttribute("src", "https://cdn.example.test/b.svg");
    const label = first.querySelector("[data-evidence-mask]")!;
    expect(label).toHaveTextContent("شركة باء");
    expect(label).not.toHaveClass("sr-only");
    expect(label.parentElement).toHaveStyle({
      "--ui-action": "29 78 216",
      "--ui-action-ink": "255 255 255",
      "--ui-accent": "255 255 255",
      "--ui-accent-ink": "17 24 39",
    });
    expect(first).not.toHaveTextContent(/A Logistics|Wrong tenant|Session b/);
    expect(mockReadProfile).not.toHaveBeenCalled();

    view.rerender(await shell(appKey, "c", ["organizations.write"]));
    expect(first).toHaveTextContent("Session c");
    expect(first.querySelector("img")).toBeNull();
    expect(getResource).toHaveBeenCalledTimes(2);
    expect(mockReadProfile).not.toHaveBeenCalled();
    view.rerender(await shell(appKey, null, ["*"]));
    expect(first).not.toHaveTextContent(/Session c|شركة باء/);
    expect(getResource).toHaveBeenCalledTimes(2);
  });

  test.each(["missing", "wrong-id", "refused"])("ignores a %s organization result", async (failure) => {
    if (failure === "refused") getResource.mockRejectedValueOnce(new Error("forbidden"));
    else
      getResource.mockResolvedValueOnce(
        failure === "missing"
          ? null
          : {
              id: "b",
              name: "Other tenant",
              default_settings: { branding: { logo_url: "https://cdn.example.test/b.svg" } },
            },
      );
    render(await shell(appKey, "a", ["*"]));
    expect(getResource).toHaveBeenCalledWith("organizations", "a");
    expect(header()).toHaveTextContent("Session a");
    expect(header()).not.toHaveTextContent("Other tenant");
    expect(header().querySelector("img")).toBeNull();
    expect(mockReadProfile).not.toHaveBeenCalled();
  });

  test("keeps sender context without attempting the editor-only profile", async () => {
    getResource.mockResolvedValue({ id: "a", name: "A Logistics" });
    render(await shell(appKey, "a", ["*"], "en", "sender"));
    expect(header()).toHaveTextContent("A Logistics");
    if (appKey === "portal") expect(header()).toHaveTextContent("Store");
    expect(mockReadProfile).not.toHaveBeenCalled();
    expect(mockSignedUrl).not.toHaveBeenCalled();
  });

  test("rejects another organization's profile before requesting a signed URL", async () => {
    getResource.mockResolvedValue({ id: "a", name: "A Logistics" });
    mockReadProfile.mockResolvedValue({
      ok: true,
      profile: { id: "b", name: "Wrong tenant" },
      logo: { artifact_id: "artifact" },
    });
    render(await shell(appKey, "a", ["*"], "en", "platform"));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(mockReadProfile).toHaveBeenCalledWith("a");
    expect(mockSignedUrl).not.toHaveBeenCalled();
    expect(header()).toHaveTextContent("A Logistics");
    expect(header()).not.toHaveTextContent("Wrong tenant");
  });

  test("only editors fetch the saved profile and trusted signed logo for the active row", async () => {
    const previous = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://files.example.test";
    try {
      getResource.mockResolvedValue({ id: "a", name: "A Logistics", locale: "en" });
      mockReadProfile.mockResolvedValue({
        ok: true,
        profile: { id: "a", name: "A Logistics", default_settings: { branding: { primary_color: "#123456" } } },
        logo: { artifact_id: "artifact" },
      });
      mockSignedUrl.mockResolvedValue({ ok: true, signed_url: "https://files.example.test/logo" });
      const view = render(await shell(appKey, "a", ["organizations.read", "organizations.write"]));
      await waitFor(() =>
        expect(header().querySelector("img")).toHaveAttribute("src", "https://files.example.test/logo"),
      );
      expect(mockReadProfile).toHaveBeenCalledWith("a");
      expect(mockSignedUrl).toHaveBeenCalledWith("a");
      expect(mockReadProfile).toHaveBeenCalledTimes(1);
      expect(mockSignedUrl).toHaveBeenCalledTimes(1);
      expect(header().querySelector("[style]")).toHaveStyle({ "--ui-action": "18 52 86" });
      getResource.mockResolvedValue({ id: "b", name: "B Logistics" });
      mockReadProfile.mockResolvedValue({
        ok: true,
        profile: { id: "b", name: "شركة باء", default_settings: { branding: { secondary_color: "#ffffff" } } },
        logo: { artifact_id: "artifact-b" },
      });
      mockSignedUrl.mockResolvedValue({ ok: true, signed_url: "https://untrusted.example.test/logo" });
      view.rerender(await shell(appKey, "b", ["*"], "ar"));
      await waitFor(() => expect(header()).toHaveTextContent("شركة باء"));
      expect(mockSignedUrl).toHaveBeenLastCalledWith("b");
      expect(header().querySelector("img")).toBeNull();
      expect(header().querySelector("[style]")).toHaveStyle({ "--ui-accent": "255 255 255" });
      view.rerender(await shell(appKey, "b", []));
      expect(header().querySelector("img")).toBeNull();
      expect(header()).toHaveTextContent("Session b");
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = previous;
    }
  });
});
