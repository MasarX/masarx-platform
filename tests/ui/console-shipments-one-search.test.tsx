jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

// ResourcePage is an async server component that React Testing Library cannot render inside
// ShipmentResourcePage, so this file records the props the Shipments page hands it (#2260).
// tests/ui/resource-page-actions-menu.test.tsx renders the real ResourcePage with those props.
jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: jest.fn(() => <div data-testid="resource-page" />),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/console/resources/shipments",
  useParams: () => ({}),
}));

import { screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedResourcePage = ResourcePage as unknown as jest.Mock;
const prefix = "console-resource";

function createUiClientMock() {
  return {
    me: jest.fn().mockResolvedValue({
      org: { id: "org-1" },
      capabilities: ["shipments.read"],
    }),
    readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
  };
}

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  // Clear calls only: the ResourcePage stand-in keeps its implementation.
  jest.clearAllMocks();
});

afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each([
  ["en", enMessages],
  ["ar", arMessages],
] as const)("Shipments list search fields (%s)", (locale, messages) => {
  it("keeps one search field on the Console list: the Shipment search", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(createUiClientMock());

    renderWithIntl(
      await ShipmentResourcePage({
        appKey: "console",
        appBasePath: "/console",
        searchParams: {},
        testIdPrefix: prefix,
      }),
      { locale, messages },
    );

    const searchCard = screen.getByTestId(`${prefix}-shipment-search`);
    expect(
      within(searchCard).getByText(messages.ui.shipmentResource.search.title),
    ).toBeInTheDocument();
    const searchFields = screen.getAllByRole("searchbox");
    expect(searchFields).toHaveLength(1);
    expect(searchCard).toContainElement(searchFields[0]);
    // The list below it drops its row filter and moves its action counts into More actions.
    expect(mockedResourcePage).toHaveBeenCalledTimes(1);
    expect(mockedResourcePage.mock.calls[0][0]).toMatchObject({
      resourceKey: "shipments",
      showTableSearch: false,
      actionsInMenu: true,
    });
  });

  it("leaves Portal tracking's list as it was, where the page has no search card", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(createUiClientMock());

    renderWithIntl(
      await ShipmentResourcePage({
        appKey: "portal",
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "tracking-results",
        hideSearchCard: true,
      }),
      { locale, messages },
    );

    expect(screen.queryAllByRole("searchbox")).toHaveLength(0);
    expect(mockedResourcePage).toHaveBeenCalledTimes(1);
    expect(mockedResourcePage.mock.calls[0][0]).toMatchObject({
      resourceKey: "shipments",
      showTableSearch: true,
      actionsInMenu: false,
    });
  });
});
