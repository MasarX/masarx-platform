import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { createUiClient } from "@masarx/api";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { writeTerms } from "../../apps/portal/app/marketplace/_parts/offer-dialog";
import { RequestForm } from "../../apps/portal/app/marketplace/_parts/request-form";
import { RequestScreen } from "../../apps/portal/app/marketplace/_parts/request-screen";
import { NetworkList } from "../../apps/portal/app/marketplace/_parts/network-list";
import { RequestList } from "../../apps/portal/app/marketplace/_parts/request-list";
import { WorkPackageList } from "../../apps/portal/app/marketplace/_parts/work-package-list";
import kitAr from "../../apps/portal/messages/areas/ar/kit.json";
import marketplaceAr from "../../apps/portal/messages/areas/ar/marketplace.json";
import kit from "../../apps/portal/messages/areas/en/kit.json";
import marketplace from "../../apps/portal/messages/areas/en/marketplace.json";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

const ORG = "11111111-1111-4111-8111-111111111111";
const PARTNER = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const FORM = "portal-marketplace-request-create";
const PAGE = "portal-marketplace-request-workspace";

const offer = {
  id: "offer-1",
  status: "submitted",
  updated_at: "v1",
  supplier_organization_id: PARTNER,
  pricing: { amount: 900, currency: "SAR" },
  terms: { service_level: "same_day", insured: true },
};
const workspace = (over = {}) => ({
  ok: true,
  request: {
    id: REQUEST,
    title: "Evening block",
    status: "negotiation",
    release_state: "private_pool",
    requester_organization_id: ORG,
  },
  offers: [offer],
  ...over,
});

const api = {
  listResource: jest.fn(async () => ({
    items: [
      { organization_id: PARTNER, display_name: "Swift", status: "approved" },
    ],
    total: 1,
  })),
  listLookupValues: jest.fn(async () => []),
  marketplaceRequestKindCatalog: jest.fn(async () => ({
    request_kinds: [
      {
        kind_key: "tenant_kind",
        label: "Tenant kind",
        payload_schema: {
          required: ["bays"],
          properties: { bays: { type: "integer", title: "Dock bays" } },
        },
      },
    ],
  })),
  marketplaceVisibilityPolicy: jest.fn(async () => ({})),
  marketplaceRequestWorkspace: jest.fn(async (): Promise<unknown> =>
    workspace(),
  ),
  marketplaceCreateRequest: jest.fn(async () => ({
    ok: true,
    id: REQUEST,
    status: "draft",
  })),
  marketplacePublishRequest: jest.fn(async (): Promise<unknown> => ({
    ok: true,
  })),
  marketplaceAwardOffer: jest.fn(async () => ({ ok: true })),
};

function show(
  ui: React.ReactElement,
  capabilities = [
    "marketplace_requests.read",
    "marketplace_requests.write",
    "marketplace_awards.write",
    "marketplace_offers.write",
  ],
  organization = ORG,
) {
  render(
    <NextIntlClientProvider
      locale="en"
      messages={{ portal: { kit, marketplace } }}
      timeZone="UTC"
    >
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <PortalContextProvider
          value={{
            basePath: "/portal",
            userId: "user-1",
            timeZone: "UTC",
            organization: { id: organization, name: "Najd" },
            scopeType: null,
            scopeId: null,
            capabilities,
          }}
        >
          {ui}
        </PortalContextProvider>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(createUiClient)
    .mockReturnValue(api as unknown as ReturnType<typeof createUiClient>);
});

describe("new request", () => {
  const fill = async () => {
    fireEvent.change(await screen.findByLabelText("Title"), {
      target: { value: " Night bays " },
    });
    fireEvent.change(screen.getByLabelText("Dock bays"), {
      target: { value: "4" },
    });
  };

  it("checks the configured fields and the pool before anything is saved", async () => {
    show(<RequestForm />);
    fireEvent.click(await screen.findByTestId(`${FORM}-submit`));
    expect(screen.getByLabelText("Dock bays")).toBeInvalid();
    expect(screen.getByText(marketplace.audience.required)).toBeVisible();
    expect(api.marketplaceCreateRequest).not.toHaveBeenCalled();
  });

  it("creates and posts to the chosen partner", async () => {
    show(<RequestForm partner={PARTNER} />);
    await fill();
    fireEvent.click(screen.getByTestId(`${FORM}-submit`));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        `/portal/marketplace/requests/${REQUEST}`,
      ),
    );
    expect(api.marketplaceCreateRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestKindKey: "tenant_kind",
        title: "Night bays",
        requestDetails: { bays: 4 },
        privatePool: [PARTNER],
      }),
    );
    expect(api.marketplacePublishRequest).toHaveBeenCalledWith({
      requestId: REQUEST,
      releaseState: "private_pool",
    });
  });

  it("says when the request was saved but not posted, and cannot make a second one", async () => {
    api.marketplacePublishRequest.mockResolvedValueOnce({
      ok: false,
      error: { code: "curated_network_release_blocked" },
    });
    show(<RequestForm partner={PARTNER} />);
    await fill();
    fireEvent.click(screen.getByTestId(`${FORM}-submit`));
    expect(await screen.findByTestId(`${FORM}-not-posted`)).toHaveTextContent(
      marketplace.errors.curated_network_release_blocked,
    );
    expect(screen.queryByTestId(`${FORM}-submit`)).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});

describe("request", () => {
  it("awards the offer with its own terms", async () => {
    show(<RequestScreen id={REQUEST} />);
    fireEvent.click(await screen.findByTestId(`${PAGE}-award-offer-1`));
    fireEvent.click(screen.getByTestId(`${PAGE}-award-confirm`));
    await waitFor(() =>
      expect(api.marketplaceAwardOffer).toHaveBeenCalledWith(
        expect.objectContaining({
          offerId: "offer-1",
          awardTerms: offer.terms,
          expectedUpdatedAt: "v1",
        }),
      ),
    );
  });

  it("does not award an offer the partner has changed since", async () => {
    show(<RequestScreen id={REQUEST} />);
    fireEvent.click(await screen.findByTestId(`${PAGE}-award-offer-1`));
    api.marketplaceRequestWorkspace.mockResolvedValue(
      workspace({ offers: [{ ...offer, updated_at: "v2" }] }),
    );
    fireEvent.click(screen.getByTestId(`${PAGE}-award-confirm`));
    expect(
      await within(screen.getByTestId(`${PAGE}-award`)).findByRole("alert"),
    ).toHaveTextContent(marketplace.errors.offer_changed);
    expect(api.marketplaceAwardOffer).not.toHaveBeenCalled();
    api.marketplaceRequestWorkspace.mockImplementation(async () => workspace());
  });

  it("shows a partner that its offer won from its own award", async () => {
    api.marketplaceRequestWorkspace.mockResolvedValue(
      workspace({
        awards: [
          { id: "a1", offer_id: "offer-1", status: "pending_acceptance" },
        ],
      }),
    );
    show(<RequestScreen id={REQUEST} />, undefined, PARTNER);
    const card = (await screen.findByText(/900/)).closest("li");
    expect(card).toHaveClass("border-ui-accent");
    api.marketplaceRequestWorkspace.mockImplementation(async () => workspace());
  });

  it("gives a partner no requester actions", async () => {
    show(<RequestScreen id={REQUEST} />, undefined, PARTNER);
    expect(
      await screen.findByRole("link", { name: marketplace.request.myWork }),
    ).toBeVisible();
    expect(
      screen.queryByTestId(`${PAGE}-award-offer-1`),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId(`${PAGE}-close-open`)).not.toBeInTheDocument();
    expect(
      screen.queryByText(marketplace.audience.title),
    ).not.toBeInTheDocument();
  });

  it("tells a failed read from a request that is not there", async () => {
    api.marketplaceRequestWorkspace.mockRejectedValueOnce(new Error("down"));
    show(<RequestScreen id={REQUEST} />);
    fireEvent.click(
      await screen.findByRole("button", { name: marketplace.retry }),
    );
    api.marketplaceRequestWorkspace.mockResolvedValueOnce({
      ok: false,
      error: { code: "request_not_found" },
    });
    show(<RequestScreen id={REQUEST} />);
    expect(await screen.findByText(marketplace.request.notFound)).toBeVisible();
  });
});

it("keeps untouched terms and turns shown words back into codes", () => {
  const terms = {
    proof_requirements: ["otp", "photo"],
    insured: true,
    days: 2,
  };
  const label = (code: string) =>
    ({ otp: "Code", photo: "Photo" })[code] ?? code;
  expect(
    writeTerms(terms, { proof_requirements: "Code, Seal", days: "3" }, label),
  ).toEqual({ proof_requirements: ["otp", "Seal"], insured: true, days: 3 });
  expect(
    writeTerms(terms, { proof_requirements: "Code, Photo" }, label),
  ).toEqual(terms);
});

describe("Arabic lists", () => {
  it.each([
    [
      "requests",
      RequestList,
      "marketplace_requests.read",
      marketplaceAr.requests,
    ],
    [
      "network",
      NetworkList,
      "marketplace_participants.read",
      marketplaceAr.network,
    ],
    [
      "work packages",
      WorkPackageList,
      "marketplace_work_packages.read",
      marketplaceAr.work,
    ],
  ])(
    "shows %s with no English, and says so when there are none",
    async (_name, List, capability, words) => {
      api.listResource.mockResolvedValue({ items: [], total: 0 });
      const { container } = render(
        <NextIntlClientProvider
          locale="ar"
          messages={{ portal: { kit: kitAr, marketplace: marketplaceAr } }}
          timeZone="UTC"
        >
          <QueryClientProvider client={new QueryClient()}>
            <PortalContextProvider
              value={{
                basePath: "/portal",
                userId: "user-1",
                timeZone: "UTC",
                organization: null,
                scopeType: null,
                scopeId: null,
                capabilities: [capability],
              }}
            >
              <List />
            </PortalContextProvider>
          </QueryClientProvider>
        </NextIntlClientProvider>,
      );
      expect(await screen.findByText(words.empty)).toBeVisible();
      expect(
        screen.getByRole("heading", { level: 1, name: words.title }),
      ).toBeVisible();
      expect(container.textContent).not.toMatch(/[A-Za-z]/);
    },
  );
});
