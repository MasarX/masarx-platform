import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { InvestigationLinks } from "../../apps/console/app/_components/investigation-links";
import { MarketplacePublishLink } from "../../apps/console/app/automation/marketplace/_components/marketplace-page";
import ConsoleIntegrationPluginNewPage from "../../apps/console/app/integrations/plugins/new/page";

// #2158 (Console, same class): a failed ui_me read rejects to the route error boundary, whose
// "Try again" re-renders and reads ui_me again; only a loaded read or a server refusal can deny.
// On origin/main each of these turned a failed read into not-found or hidden links.

const mockMe = jest.fn();
const mockGetSession = jest.fn();
const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});

jest.mock("@masarx/api/server", () => ({ createUiServerClient: () => ({ me: () => mockMe() }) }));
jest.mock("@masarx/auth", () => ({
  createServerClient: () => ({ auth: { getSession: () => mockGetSession() } }),
  getVerifiedAccessToken: async () => ({ user: { id: "user-1" }, accessToken: "synthetic-session" }),
}));
jest.mock("@masarx/ui", () => ({
  ...jest.requireActual("../../packages/ui/src/url-guard"),
  ...jest.requireActual("../../packages/ui/src/button"),
  ...jest.requireActual("../../packages/ui/src/empty-state"),
  ...jest.requireActual("../../packages/ui/src/i18n"),
  ...jest.requireActual("../../packages/ui/src/capabilities"),
  isAccessRefusalUiError: jest.requireActual("../../packages/ui/src/utils").isAccessRefusalUiError,
  LoadingState: () => null,
  MappingStudioPage: () => null,
}));
jest.mock("next/dynamic", () => () => function DynamicStub() {
  return null;
});
jest.mock("next/navigation", () => ({ notFound: () => mockNotFound() }));
jest.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string, values: { id: string }) => `${key} ${values.id}`,
}));
jest.mock("../../apps/console/app/_components/resource-page", () => ({ ResourcePage: () => null }));
jest.mock("../../apps/console/app/app-context", () => ({
  withConsoleConfig:
    (renderPage: (context: { appKey: string; appBasePath: string }, props: Record<string, unknown>) => unknown) =>
    async (props: { searchParams: Promise<Record<string, string>> }) =>
      renderPage({ appKey: "console", appBasePath: "/console" }, { searchParams: await props.searchParams }),
}));

const loadFailure = () => new Error("Synthetic ui_me network failure");
const refusal = () => Object.assign(new Error("permission denied for function ui_me_v1"), { code: "42501" });

beforeEach(() => {
  mockMe.mockReset();
  mockNotFound.mockClear();
  mockGetSession.mockResolvedValue({ data: { session: { user: { id: "user-1" } } } });
});

describe("Console plugin create gate", () => {
  const renderPage = () => ConsoleIntegrationPluginNewPage({ searchParams: Promise.resolve({}) } as never);

  it("rejects a failed me() to the route error state instead of not-found, and the retry re-reads me()", async () => {
    mockMe.mockRejectedValueOnce(loadFailure()).mockResolvedValue({ capabilities: ["integration_plugins.write"] });
    await expect(renderPage()).rejects.toEqual(loadFailure());
    expect(mockNotFound).not.toHaveBeenCalled();

    await expect(renderPage()).resolves.toBeDefined();
    expect(mockMe).toHaveBeenCalledTimes(2);
    expect(mockNotFound).not.toHaveBeenCalled();
  });

  it("keeps not-found for a server refusal", async () => {
    mockMe.mockRejectedValue(refusal());
    await expect(renderPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockNotFound).toHaveBeenCalledTimes(1);
  });
});

describe("Console investigation links gate", () => {
  const detail = { correlation_id: "correlation-1", settings_resolution_id: "resolution-1" };
  const renderLinks = () => InvestigationLinks({ detail, appBasePath: "/console" });

  it("rejects a failed me() instead of hiding the links, and the retry re-reads me()", async () => {
    mockMe.mockRejectedValueOnce(loadFailure()).mockResolvedValue({ capabilities: ["audit_log.read"] });
    await expect(renderLinks()).rejects.toEqual(loadFailure());

    render((await renderLinks()) as ReactElement);
    expect(mockMe).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("link", { name: "trace correlation-1" })).toBeInTheDocument();
  });

  it("hides the links for a server refusal", async () => {
    mockMe.mockRejectedValue(refusal());
    render((await renderLinks()) as ReactElement);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

describe("Console marketplace publish link gate", () => {
  const renderLink = () =>
    MarketplacePublishLink({ appBasePath: "/console", sourceId: "version-1", assetKind: "integration_plugin" });

  it("rejects a failed me() instead of hiding the link, and the retry re-reads me()", async () => {
    mockMe.mockRejectedValueOnce(loadFailure())
      .mockResolvedValue({ user: { id: "user-1" }, capabilities: ["automation_marketplace.publish"] });
    await expect(renderLink()).rejects.toEqual(loadFailure());

    render((await renderLink()) as ReactElement);
    expect(mockMe).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("link")).toHaveAttribute("href", expect.stringContaining("source_id=version-1"));
  });

  it("hides the link for a server refusal", async () => {
    mockMe.mockRejectedValue(refusal());
    await expect(renderLink()).resolves.toBeNull();
  });
});
