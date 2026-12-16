jest.mock("server-only", () => ({}));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));
// The forms are the editable state; a stub with a test ID proves a denial never reaches them.
jest.mock("../../packages/ui/src/access-policy-request-form", () => ({
  AccessPolicyRequestForm: () => <div data-testid="request-form" />,
}));
jest.mock("../../packages/ui/src/settings-request-form", () => ({
  SettingsRequestForm: () => <div data-testid="request-form" />,
}));

import type React from "react";
import { screen } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import enMessages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";
import { AccessPolicyRequestPage } from "../../packages/ui/src/access-policy-request-page";
import { SettingsRequestPage } from "../../packages/ui/src/settings-request-page";
import { renderWithIntl } from "./test-utils";

// #1624: the request pages classify a capability denial from the original error, never from the shown text.
// In Arabic the shown text has no English prefix, so a page that went back to matching it would show the error state.

const catalogs = { en: enMessages, ar: arMessages } as const;
type Locale = keyof typeof catalogs;
// #2319: the notice names the permission by its catalog label, or leaves it out; the key never shows.
// Labels are written by hand, not read from the helper, so each is pinned on its own.
const settingsReadLabel = { en: "settings access", ar: "الوصول إلى الإعدادات" } as const;
const denialNotice = (locale: Locale, label?: string) =>
  label
    ? catalogs[locale].ui.common.capabilityDeniedWithLabel.replace("{permission}", label)
    : catalogs[locale].ui.common.capabilityDenied;
const capabilityRefusal = (key: string) => new Error(`Capability denied: ${key}`);
const mockClient = (client: Record<string, unknown>) =>
  (createUiServerClient as unknown as jest.Mock).mockReturnValue(client);
const category = { category: "shipment_filters", request_capability: "settings.request.write", allowed_scopes: ["tenant"] };

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each(["en", "ar"] as const)("capability denial on the request pages in %s", (locale) => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    (createUiServerClient as unknown as jest.Mock).mockReset();
  });
  const render = (node: unknown) =>
    renderWithIntl(node as React.ReactElement, { locale, messages: catalogs[locale] as Record<string, unknown> });

  test("access policy request page shows the blocked state when the policy read is denied", async () => {
    mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      accessPolicy: jest.fn().mockRejectedValue(capabilityRefusal("access_policy.request")),
    });
    render(await AccessPolicyRequestPage({ appLabel: "Console", testIdPrefix: "apr" }));
    expect(screen.getByTestId("apr-blocked").textContent).toContain(denialNotice(locale));
    expect(screen.getByTestId("apr-blocked").textContent).not.toContain("access_policy.request");
    expect(screen.queryByTestId("apr-error")).toBeNull();
    expect(screen.queryByTestId("apr-ready")).toBeNull();
    expect(screen.queryByTestId("request-form")).toBeNull();
  });

  test("settings request page shows the blocked state when the category read is denied", async () => {
    mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      listResource: jest.fn().mockRejectedValue(capabilityRefusal("settings.request.write")),
      settingsPreview: jest.fn(),
    });
    render(await SettingsRequestPage({ appLabel: "Portal", testIdPrefix: "srp", searchParams: {}, requestHref: "/portal/settings/request" }));
    expect(screen.getByTestId("srp-blocked")).toBeInTheDocument();
    expect(screen.getByTestId("srp-blocked-notice").textContent).toContain(denialNotice(locale));
    expect(screen.getByTestId("srp-blocked-notice").textContent).not.toContain("settings.request.write");
    expect(screen.queryByTestId("srp-error-notice")).toBeNull();
    expect(screen.queryByTestId("request-form")).toBeNull();
  });

  test("settings request page shows the blocked state when the preview read is denied", async () => {
    const settingsPreview = jest.fn().mockRejectedValue(capabilityRefusal("settings.read"));
    mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: ["settings.request.write"] }),
      listResource: jest.fn().mockResolvedValue({ items: [category], total: 1 }),
      settingsPreview,
    });
    render(
      await SettingsRequestPage({
        appLabel: "Portal",
        testIdPrefix: "srp",
        searchParams: { category: "shipment_filters", scope_type: "tenant" },
        requestHref: "/portal/settings/request",
      }),
    );
    expect(settingsPreview).toHaveBeenCalled();
    expect(screen.getByTestId("srp-blocked")).toBeInTheDocument();
    expect(screen.getByTestId("srp-blocked-notice").textContent).toContain(denialNotice(locale, settingsReadLabel[locale]));
    expect(screen.getByTestId("srp-blocked-notice").textContent).not.toContain("settings.read");
    expect(screen.queryByTestId("srp-error-notice")).toBeNull();
    expect(screen.queryByTestId("request-form")).toBeNull();
  });

  test("settings request page leaves the missing category capability key out", async () => {
    mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      listResource: jest.fn().mockResolvedValue({ items: [category], total: 1 }),
      settingsPreview: jest.fn(),
    });
    render(await SettingsRequestPage({ appLabel: "Portal", testIdPrefix: "srp", searchParams: {}, requestHref: "/portal/settings/request" }));
    expect(screen.getByTestId("srp-blocked-notice").textContent).toContain(denialNotice(locale));
    expect(screen.getByTestId("srp-blocked-notice").textContent).not.toContain("settings.request.write");
    expect(screen.queryByTestId("request-form")).toBeNull();
  });
});
