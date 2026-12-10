jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/resources/shipments",
  useParams: () => ({}),
}));

import { screen } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedCreateUiClient = createUiClient as unknown as jest.Mock;

// The removed toolbar control's former EN and AR labels (#2262).
const removedDebounceLabel = /^(Search debounce|تأخير البحث)$/;
const toolbarTestIdPrefix = "console-resource-table-table";

function createConsoleClientMock() {
  return {
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "shipments",
          label: "Shipments",
          relation: "public.shipments",
          id_column: "id",
          capability_read: "shipments.read",
          columns: [{ key: "reference", label: "Reference" }],
        },
      ],
    }),
    me: jest.fn().mockResolvedValue({
      org: { id: "org-1" },
      access_scope: { scope_type: "tenant", scope_id: "tenant-1" },
      capabilities: ["shipments.read"],
    }),
    // Several configured delays: on origin/main this rendered the select.
    settingsPreview: jest.fn().mockResolvedValue({
      value: {
        search_debounce_ms: 300,
        search_debounce_options: [0, 150, 300, 600],
      },
    }),
    filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
    tableViews: jest.fn().mockResolvedValue({ views: {} }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    listResource: jest.fn().mockResolvedValue({
      items: [{ id: "shp-1", reference: "MX-1001" }],
      total: 1,
      offset: 0,
    }),
  };
}

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  jest.resetAllMocks();
});

afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each([
  ["en", enMessages],
  ["ar", arMessages],
] as const)("Console resource list toolbar (%s)", (locale, messages) => {
  it("shows quick search without a Search debounce control", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const ui = createConsoleClientMock();
    mockedCreateUiServerClient.mockReturnValue(ui);
    mockedCreateUiClient.mockReturnValue(ui);

    renderWithIntl(
      await ResourcePage({
        appKey: "console",
        resourceKey: "shipments",
        searchParams: {},
        appBasePath: "",
        testIdPrefix: "console-resource",
      }),
      { locale, messages },
    );

    expect(screen.getByTestId("console-resource-ready")).toBeVisible();
    // ResourceTable passes `<prefix>-table` to the toolbar, which appends
    // `-table-search`; the visible search box proves the id prefix is right.
    expect(screen.getByTestId(`${toolbarTestIdPrefix}-search`)).toBeVisible();
    expect(
      screen.queryByTestId(`${toolbarTestIdPrefix}-search-debounce`),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(removedDebounceLabel)).not.toBeInTheDocument();
  });
});
