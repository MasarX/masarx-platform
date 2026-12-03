import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import { MarketplaceProviderWorkboardPage } from "../../packages/ui/src/marketplace-provider-workboard-page";
import { MarketplacePrivatePoolsPage } from "../../packages/ui/src/marketplace-private-pools-page";
import { MarketplaceContractRoomPage } from "../../packages/ui/src/marketplace-contract-room-page";
import { MarketplaceRequestWorkspacePage } from "../../packages/ui/src/marketplace-request-workspace-page";
import { MarketplaceRequestCreatePage } from "../../packages/ui/src/marketplace-request-create-page";
import { ManualReviewQueuePage } from "../../packages/ui/src/manual-review-queue-page";
import { MarketplaceParticipantRequestsPage } from "../../packages/ui/src/marketplace-participant-requests-page";
import { TenantSignupRequestsPage } from "../../packages/ui/src/tenant-signup-requests-page";
import ProviderRouteError from "../../apps/portal/app/marketplace/provider/error";
import { renderWithIntl } from "./test-utils";

// #1526: a failed page read must reach the route error boundary (shared ErrorState with a retry),
// not render as empty lists. On origin/main each page caught the rejection and resolved instead.

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth/server", () => ({
  createServerReachableFetch: jest.fn(),
  getVerifiedAccessToken: jest.fn(),
}));
// The route error file imports the client barrel; point it at the source component under test.
jest.mock(
  "@masarx/ui/client",
  () => ({ RouteErrorPage: jest.requireActual("../../packages/ui/src/route-error-page").RouteErrorPage }),
  { virtual: true },
);
jest.mock("../../packages/ui/src/marketplace-action-form", () => ({ MarketplaceActionForm: () => null }));

type Tree = { [key: string]: string | Tree };
const en = unwrapMessagesImport(enRaw as unknown as Tree) as Tree;
const workboardText = ((en.ui as Tree).marketplace as Tree).providerWorkboard as Tree;
const text = (path: string) =>
  path.split(".").reduce<string | Tree>((node, key) => (node as Tree)[key], workboardText) as string;

const readFailure = () => new Error("Synthetic read failure");
const mockClient = (client: Record<string, unknown>) =>
  jest.mocked(createUiServerClient).mockReturnValue(client as unknown as ReturnType<typeof createUiServerClient>);
const lookups = (failing?: string) =>
  jest.fn(async (category: string) => {
    if (category === failing) throw readFailure();
    return [];
  });

beforeEach(() => {
  jest.mocked(createUiServerClient).mockReset();
  mockRefresh.mockClear();
});

describe("provider workboard (#1526)", () => {
  const props = { appBasePath: "/portal", baseHref: "/portal/marketplace/provider", testIdPrefix: "wb" };

  it("rejects when the workboard read fails, and the route boundary offers a retry", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockRejectedValue(readFailure()), listLookupValues: lookups() });
    const failure = await MarketplaceProviderWorkboardPage(props).then(() => null, (error: unknown) => error);
    expect(failure).toEqual(readFailure());

    const reset = jest.fn();
    render(<ProviderRouteError error={failure as Error} reset={reset} />);
    expect(screen.getByTestId("route-error-page")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("rejects when an offer lookup read fails instead of hiding the priced offer form", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockResolvedValue({}), listLookupValues: lookups("currency") });
    await expect(MarketplaceProviderWorkboardPage(props)).rejects.toThrow("Synthetic read failure");
  });

  it("still renders every empty state when a successful read returns no work", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockResolvedValue({}), listLookupValues: lookups() });
    renderWithIntl((await MarketplaceProviderWorkboardPage(props)) as ReactElement);
    for (const key of ["availability.empty", "requests.empty", "awards.empty", "work.noContracts", "work.noWorkPackages"]) {
      expect(screen.getByText(text(key))).toBeInTheDocument();
    }
    expect(screen.queryByTestId("route-error-page")).toBeNull();
  });
});

describe("other pages that turned a failed read into empty data (#1526)", () => {
  it.each([
    ["private pools workspace", () => {
      mockClient({ marketplacePrivatePoolsWorkspace: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplacePrivatePoolsPage({ appBasePath: "/portal", testIdPrefix: "pp" });
    }],
    ["contract room", () => {
      mockClient({ marketplaceContractRoom: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplaceContractRoomPage({ appBasePath: "/portal", contractId: "contract-1", contractsHref: "/portal/marketplace/contracts", testIdPrefix: "cr" });
    }],
    ["request workspace", () => {
      mockClient({ marketplaceRequestWorkspace: jest.fn().mockRejectedValue(readFailure()), listLookupValues: lookups() });
      return MarketplaceRequestWorkspacePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", requestId: "request-1", testIdPrefix: "rw" });
    }],
    ["request workspace release-state lookup", () => {
      mockClient({ marketplaceRequestWorkspace: jest.fn().mockResolvedValue({ ok: true }), listLookupValues: lookups("marketplace_request_release_state") });
      return MarketplaceRequestWorkspacePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", requestId: "request-1", testIdPrefix: "rw" });
    }],
    ["request create profile", () => {
      mockClient({ me: jest.fn().mockRejectedValue(readFailure()), marketplaceRequestKindCatalog: jest.fn().mockResolvedValue({}) });
      return MarketplaceRequestCreatePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", testIdPrefix: "rc" });
    }],
    ["request create kind catalog", () => {
      mockClient({ me: jest.fn().mockResolvedValue({ org: { id: "org-1" } }), marketplaceRequestKindCatalog: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplaceRequestCreatePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", testIdPrefix: "rc" });
    }],
    ["request create private-pool participants", () => {
      mockClient({
        me: jest.fn().mockResolvedValue({ org: { id: "org-1" } }),
        marketplaceRequestKindCatalog: jest.fn().mockResolvedValue({}),
        listResource: jest.fn().mockRejectedValue(readFailure()),
      });
      return MarketplaceRequestCreatePage({ appBasePath: "/console", requestsHref: "/console/marketplace/requests", testIdPrefix: "rc", privatePoolLookup: true });
    }],
    ["manual review outcome lookup", () => {
      mockClient({ listLookupValues: lookups("manual_review_resolution_outcome"), me: jest.fn() });
      return ManualReviewQueuePage({ searchParams: {}, appKey: "console", appBasePath: "/console", baseHref: "/console/workflows/tasks", testIdPrefix: "mr" } as Parameters<typeof ManualReviewQueuePage>[0]);
    }],
    ["participant request decision lookup", () => {
      mockClient({ listLookupValues: lookups("marketplace_participant_request_review_decision"), me: jest.fn() });
      return MarketplaceParticipantRequestsPage({ appKey: "console", searchParams: {}, appBasePath: "/console", baseHref: "/console/marketplace/participants", testIdPrefix: "pr" } as Parameters<typeof MarketplaceParticipantRequestsPage>[0]);
    }],
    ["tenant signup decision lookup", () => {
      mockClient({ listLookupValues: lookups("tenant_signup_review_decision"), me: jest.fn() });
      return TenantSignupRequestsPage({ appKey: "console", searchParams: {}, appBasePath: "/console", baseHref: "/console/organizations/requests", testIdPrefix: "ts" } as Parameters<typeof TenantSignupRequestsPage>[0]);
    }],
  ])("%s: a failed read rejects to the route error boundary", async (_name, renderPage) => {
    await expect(renderPage()).rejects.toThrow("Synthetic read failure");
  });
});
