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
import { ResourcePage } from "../../packages/ui/src/resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedCreateUiClient = createUiClient as unknown as jest.Mock;

const prefix = "console-resource";
// The props ShipmentResourcePage passes when its Shipment search card is shown (#2260).
const shipmentsListProps = {
  appKey: "console",
  resourceKey: "shipments",
  searchParams: {},
  appBasePath: "/console",
  testIdPrefix: prefix,
  showTableSearch: false,
  actionsInMenu: true,
} as const;
const READ_ONLY = ["shipments.read"];
const SETTINGS_MANAGER = ["shipments.read", "settings.write"];

function count(template: string, value: number) {
  return template.replace("{count}", String(value));
}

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
    // One configured shipments command the viewer cannot run: 1 configured, 0 available, 1 blocked.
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

// ResourcePage's catalog translator is created when the module loads, in English here.
describe("Shipments list toolbar and More actions (en)", () => {
  async function renderShipmentsList(capabilities: string[]) {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const ui = createConsoleClientMock(capabilities);
    mockedCreateUiServerClient.mockReturnValue(ui);
    mockedCreateUiClient.mockReturnValue(ui);
    renderWithIntl(await ResourcePage(shipmentsListProps), {
      locale: "en",
      messages: enMessages,
    });
    expect(screen.getByTestId(`${prefix}-ready`)).toBeVisible();
    expect(screen.getByTestId(`${prefix}-table-root`)).toBeVisible();
  }

  it("drops the table's row filter", async () => {
    await renderShipmentsList(READ_ONLY);

    expect(
      screen.queryByTestId(`${prefix}-table-table-search`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", {
        name: enMessages.ui.resourceTable.search.aria,
      }),
    ).not.toBeInTheDocument();
  });

  it("shows no action counts or Manage commands without settings.write", async () => {
    await renderShipmentsList(READ_ONLY);

    expect(
      screen.queryByTestId(`${prefix}-actions-menu`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`${prefix}-actions-configured`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(enMessages.ui.resourcePage.actions.manage),
    ).not.toBeInTheDocument();
  });

  it("names the More actions group with the counts and keeps Manage commands the only item", async () => {
    await renderShipmentsList(SETTINGS_MANAGER);

    expect(
      screen.queryByTestId(`${prefix}-actions-configured`),
    ).not.toBeInTheDocument();
    const trigger = screen.getByTestId(`${prefix}-actions-menu`);
    expect(trigger).toHaveTextContent(
      enMessages.ui.resourceActions.actionsMenu,
    );

    await userEvent.setup().click(trigger);

    const menu = await screen.findByRole("menu");
    const group = within(menu).getByRole("group");
    const actions = enMessages.ui.resourcePage.actions;
    expect(group).toHaveAccessibleName(new RegExp(actions.label));
    expect(group).toHaveAccessibleName(
      new RegExp(count(actions.configured, 1)),
    );
    expect(group).toHaveAccessibleName(new RegExp(count(actions.available, 0)));
    expect(group).toHaveAccessibleName(new RegExp(count(actions.blocked, 1)));
    // The counts are the group's label, not items, so arrow keys reach only Manage commands.
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAccessibleName(actions.manage);
    expect(items[0]).toHaveAttribute(
      "href",
      expect.stringMatching(/^\/console\/commands/),
    );
    expect(group).toContainElement(items[0]);
  });
});

// Arabic server copy needs the catalog translator created under an Arabic locale, so this
// renders a fresh module registry to static markup, as resource-page-arabic-fallback-heading does.
async function renderArabicMarkup(capabilities: string[]): Promise<string> {
  process.env.NEXT_PUBLIC_LOCALE = "ar";
  const modules = {} as {
    React: typeof import("react");
    server: typeof import("react-dom/server");
    intl: typeof import("next-intl");
    serverApi: typeof import("@masarx/api/server");
    api: typeof import("@masarx/api");
    page: typeof import("../../packages/ui/src/resource-page");
    query: typeof import("../../packages/ui/src/query-provider");
    toast: typeof import("../../packages/ui/src/use-toast");
  };
  jest.isolateModules(() => {
    Object.assign(modules, {
      React: require("react"),
      server: require("react-dom/server"),
      intl: require("next-intl"),
      serverApi: require("@masarx/api/server"),
      api: require("@masarx/api"),
      page: require("../../packages/ui/src/resource-page"),
      query: require("../../packages/ui/src/query-provider"),
      toast: require("../../packages/ui/src/use-toast"),
    });
  });
  const { React, server, intl, serverApi, api, page, query, toast } = modules;
  const ui = createConsoleClientMock(capabilities);
  (serverApi.createUiServerClient as unknown as jest.Mock).mockReturnValue(ui);
  (api.createUiClient as unknown as jest.Mock).mockReturnValue(ui);

  const element = await page.ResourcePage(shipmentsListProps);
  return server.renderToStaticMarkup(
    React.createElement(
      intl.NextIntlClientProvider,
      { locale: "ar", messages: arMessages },
      React.createElement(
        query.QueryProvider,
        null,
        React.createElement(toast.ToastHost, null, element),
      ),
    ),
  );
}

describe("Shipments list toolbar and More actions (ar)", () => {
  it("drops the row filter and offers More actions to settings managers", async () => {
    const markup = await renderArabicMarkup(SETTINGS_MANAGER);

    expect(markup).toContain(`data-testid="${prefix}-table-root"`);
    expect(markup).not.toContain(`data-testid="${prefix}-table-table-search"`);
    expect(markup).toContain(`data-testid="${prefix}-actions-menu"`);
    expect(markup).toContain(arMessages.ui.resourceActions.actionsMenu);
    // The counts live in the closed menu, not in the list's summary row.
    expect(markup).not.toContain(`data-testid="${prefix}-actions-configured"`);
  });

  it("shows no action counts or Manage commands without settings.write", async () => {
    const markup = await renderArabicMarkup(READ_ONLY);

    expect(markup).toContain(`data-testid="${prefix}-table-root"`);
    expect(markup).not.toContain(`data-testid="${prefix}-actions-menu"`);
    expect(markup).not.toContain(`data-testid="${prefix}-actions-configured"`);
    expect(markup).not.toContain(arMessages.ui.resourcePage.actions.manage);
  });
});
