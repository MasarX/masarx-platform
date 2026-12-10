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
  usePathname: () => "/console/resources/shipments",
  useParams: () => ({}),
}));

import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedCreateUiClient = createUiClient as unknown as jest.Mock;

// The table toolbar's client row filter, in EN and AR (#2260).
const rowFilterLabel = new RegExp(
  `^(${enMessages.ui.resourceTable.search.aria}|${arMessages.ui.resourceTable.search.aria})$`,
);
const prefix = "console-resource";

function createConsoleClientMock(capabilities: string[]) {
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
      capabilities,
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
    tableViews: jest.fn().mockResolvedValue({ views: {} }),
    // One configured shipments command the viewer cannot run.
    commandRegistry: jest.fn().mockResolvedValue({
      commands: [
        {
          key: "shipments.cancel",
          label: "Cancel shipments",
          capability: "shipments.write",
          schema_category: "resource:shipments",
          execution: {
            type: "rpc",
            rpc: "ui_execute_shipment_batch_operation_v1",
          },
        },
      ],
    }),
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
] as const)("Console Shipments list (%s)", (locale, messages) => {
  async function renderShipments(capabilities: string[]) {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const ui = createConsoleClientMock(capabilities);
    mockedCreateUiServerClient.mockReturnValue(ui);
    mockedCreateUiClient.mockReturnValue(ui);
    renderWithIntl(
      await ShipmentResourcePage({
        appKey: "console",
        appBasePath: "/console",
        searchParams: {},
        testIdPrefix: prefix,
      }),
      { locale, messages },
    );
    expect(screen.getByTestId(`${prefix}-ready`)).toBeVisible();
  }

  it("has one search field: the server-wide Shipment search", async () => {
    await renderShipments(["shipments.read"]);

    const searchCard = screen.getByTestId(`${prefix}-shipment-search`);
    const searchFields = screen.getAllByRole("searchbox");
    expect(searchFields).toHaveLength(1);
    expect(searchCard).toContainElement(searchFields[0]);
    expect(
      screen.queryByTestId(`${prefix}-table-table-search`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: rowFilterLabel }),
    ).not.toBeInTheDocument();
  });

  it("hides action counts and Manage commands without settings.write", async () => {
    await renderShipments(["shipments.read"]);

    expect(
      screen.queryByTestId(`${prefix}-actions-menu`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`${prefix}-actions-configured`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(messages.ui.resourcePage.actions.manage),
    ).not.toBeInTheDocument();
  });

  it("shows action counts and Manage commands in More actions with settings.write", async () => {
    await renderShipments(["shipments.read", "settings.write"]);

    // Nothing sits between the list summary and the table until the menu opens.
    expect(
      screen.queryByTestId(`${prefix}-actions-configured`),
    ).not.toBeInTheDocument();
    const trigger = screen.getByTestId(`${prefix}-actions-menu`);
    expect(trigger).toHaveTextContent(messages.ui.resourceActions.actionsMenu);

    await userEvent.setup().click(trigger);

    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByText(messages.ui.resourcePage.actions.label),
    ).toBeInTheDocument();
    expect(
      within(menu).getByTestId(`${prefix}-actions-configured`),
    ).toBeInTheDocument();
    expect(
      within(menu).getByTestId(`${prefix}-actions-blocked`),
    ).toBeInTheDocument();
    const manage = within(menu).getByRole("menuitem", {
      name: messages.ui.resourcePage.actions.manage,
    });
    expect(manage).toHaveAttribute(
      "href",
      expect.stringMatching(/^\/console\/commands/),
    );
  });
});
