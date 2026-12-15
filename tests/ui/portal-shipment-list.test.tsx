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

import { screen, waitFor, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import {
  PortalShipmentListLoading,
  PortalShipmentListPage,
} from "../../packages/ui/src/portal-shipment-list-page";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedCreateUiClient = createUiClient as unknown as jest.Mock;
// The removed Search debounce control's former EN and AR labels (#2262).
const removedDebounceLabel = /^(Search debounce|تأخير البحث)$/;

const DEV_SHIPMENTS_RESOURCE = {
  key: "shipments",
  label: "Shipments",
  label_ar: "الشحنات",
  relation: "public.shipments",
  id_column: "id",
  capability_read: "shipments.read",
  capability_write: "shipments.write",
  scope_columns: {
    tenant: "organization_id",
    client: "client_id",
    sender: "sender_id",
  },
  filters: [
    {
      key: "identifier",
      column: "id",
      op: "eq",
      resolver: "shipment_identifier",
    },
    { key: "tracking_number", column: "tracking_number", op: "ilike" },
    { key: "status", column: "status", op: "eq" },
  ],
  default_sort: { column: "created_at", direction: "desc" as const },
  columns: [
    { key: "tracking_number", label: "Tracking #" },
    { key: "status", label: "Status" },
    { key: "promised_delivery_date", label: "Promised", render_type: "date" },
  ],
};

function createSenderClientMock(overrides?: Record<string, unknown>) {
  return {
    readRegistry: jest.fn().mockResolvedValue({
      resources: [DEV_SHIPMENTS_RESOURCE],
    }),
    me: jest.fn().mockResolvedValue({
      user: { id: "user-sender-1", user_type: "sender_user" },
      org: { id: "org-1" },
      locale: "en-US",
      timezone: "UTC",
      access_scope: { scope_type: "sender", scope_id: "sender-1" },
      capabilities: ["shipments.read"],
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([
      { value: "out_for_delivery", label: "Out for delivery" },
      { value: "in_transit", label: "In transit" },
      { value: "delivered", label: "Delivered" },
    ]),
    listResource: jest.fn().mockResolvedValue({
      items: [
        {
          id: "shp-1",
          tracking_number: "MX-1001",
          client_reference_number: "ORD-901",
          status: "out_for_delivery",
          promised_delivery_date: "2026-12-10",
        },
        {
          id: "shp-2",
          tracking_number: "MX-1002",
          status: "pending",
          promised_delivery_date: null,
        },
      ],
      total: 2,
      offset: 0,
      total_is_estimate: false,
    }),
    getResource: jest.fn().mockResolvedValue(null),
    getShipmentTimeline: jest.fn().mockResolvedValue({
      shipment_id: "shp-1",
      timeline_events: [],
    }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
    filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
    tableViews: jest.fn().mockResolvedValue({ views: {} }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    ...(overrides ?? {}),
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
] as const)("PortalShipmentListPage (%s)", (locale, messages) => {
  const copy = messages.ui.portalShipmentList;

  it("starts the status catalog while waiting for the registry but gates shipment data", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const ui = createSenderClientMock();
    let finishRegistry!: () => void;
    const pendingRegistry = new Promise<void>((resolve) => {
      finishRegistry = resolve;
    });
    const readRegistry = ui.readRegistry.getMockImplementation()!;
    ui.readRegistry.mockImplementationOnce(async () => {
      await pendingRegistry;
      return readRegistry();
    });
    mockedCreateUiServerClient.mockReturnValue(ui);

    const page = PortalShipmentListPage({ appBasePath: "/portal", searchParams: {} });
    try {
      await waitFor(() => expect(ui.listLookupValues).toHaveBeenCalledWith("shipment_status"));
      expect(ui.listResource).not.toHaveBeenCalled();
    } finally {
      finishRegistry();
      await page;
    }
    expect(ui.listLookupValues).toHaveBeenCalledTimes(1);
    expect(ui.listResource).toHaveBeenCalledTimes(1);
  });

  it("reads shipments with scoped pagination while the status catalog is pending", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    let finishLookups!: () => void;
    const pendingLookups = new Promise<void>((resolve) => {
      finishLookups = resolve;
    });
    const ui = createSenderClientMock({
      settingsPreview: jest.fn().mockResolvedValue({
        value: { default_page_size: 17, allowed_sizes: [17, 50] },
      }),
    });
    const readLookups = ui.listLookupValues.getMockImplementation()!;
    ui.listLookupValues.mockImplementationOnce(async () => {
      await pendingLookups;
      return readLookups();
    });
    mockedCreateUiServerClient.mockReturnValue(ui);

    const page = PortalShipmentListPage({ appBasePath: "/portal", searchParams: {} });
    try {
      await waitFor(() => {
        expect(ui.settingsPreview).toHaveBeenCalledWith({
          category: "ui_pagination",
          scopeType: "sender",
          scopeId: "sender-1",
        });
        expect(ui.listResource).toHaveBeenCalledWith(
          "shipments", {}, 17, 0, { key: "created_at", direction: "desc" }
        );
      });
    } finally {
      finishLookups();
      await page;
    }

    renderWithIntl(await page, { locale, messages });
    expect(screen.getByTestId("portal-resource-row-0")).toBeVisible();
  });

  it("renders customer shipment rows with status, delivery date, missing-date fallback, detail links, and no operator controls", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const ui = createSenderClientMock();
    mockedCreateUiServerClient.mockReturnValue(ui);

    const node = await PortalShipmentListPage({
      appBasePath: "/portal",
      searchParams: {},
      testIdPrefix: "portal-resource",
    });

    renderWithIntl(node, { locale, messages });

    const ready = screen.getByTestId("portal-resource-ready");
    expect(ready).toBeVisible();

    // Unfiltered request sends empty filters so sender scope contract stays untouched.
    expect(ui.listResource).toHaveBeenCalledWith(
      "shipments",
      {},
      expect.any(Number),
      0,
      { key: "created_at", direction: "desc" }
    );

    const row0 = screen.getByTestId("portal-resource-row-0");
    const row1 = screen.getByTestId("portal-resource-row-1");
    expect(ready.querySelectorAll('[data-column-key="tracking_number"]')).toHaveLength(2);

    const expectedDate = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      calendar: "gregory",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(2026, 11, 10)));

    expect(within(row0).getByText("MX-1001")).toBeVisible();
    expect(within(row0).getByText("ORD-901")).toBeVisible();
    expect(within(row0).getByText(copy.statuses.out_for_delivery)).toBeVisible();
    expect(within(row0).getByText(expectedDate)).toBeVisible();
    expect(screen.getByTestId("portal-resource-open-0")).toHaveAttribute(
      "href",
      "/portal/resources/shipments?id=shp-1"
    );

    // Row 2 has a missing promised_delivery_date and shows localized fallback text.
    expect(within(row1).getByText("MX-1002")).toBeVisible();
    expect(within(row1).getByText(copy.statuses.pending)).toBeVisible();
    expect(within(row1).getByText(copy.deliveryDateUnavailable)).toBeVisible();
    expect(row1).not.toHaveTextContent(/\bnull\b|\bundefined\b/i);

    // Operator-only toolbar controls must never appear.
    expect(screen.queryByText(removedDebounceLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(messages.ui.resourcePage.actions.manage)).not.toBeInTheDocument();
    expect(screen.queryByTestId("portal-resource-table-table-search-debounce")).not.toBeInTheDocument();
    expect(screen.queryByTestId("portal-resource-create-action")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Import|استيراد)$/ })).not.toBeInTheDocument();
  });

  it("handles minimal fixture rows without status or delivery date cleanly", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const ui = createSenderClientMock({
      readRegistry: jest.fn().mockResolvedValue({
        resources: [
          {
            key: "shipments",
            label: "Shipments",
            label_ar: "الشحنات",
            relation: "shipments",
            id_column: "id",
            capability_read: "shipments.read",
            read_scope_types: ["sender"],
            scope_columns: { sender: "sender_id" },
            strict_columns: true,
            columns: [{ key: "tracking_number", label: "Tracking number" }],
          },
        ],
      }),
      listResource: jest.fn().mockResolvedValue({
        items: [{ id: "fixture-id-1", tracking_number: "SWP-A1234" }],
        total: 1,
        offset: 0,
        total_is_estimate: false,
      }),
    });
    mockedCreateUiServerClient.mockReturnValue(ui);

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    const ready = screen.getByTestId("portal-resource-ready");
    expect(ready.querySelectorAll('[data-column-key="tracking_number"]')).toHaveLength(1);
    expect(screen.getByText("SWP-A1234")).toBeVisible();
    expect(screen.getByText(copy.statusUnavailable)).toBeVisible();
    expect(screen.getByText(copy.deliveryDateUnavailable)).toBeVisible();
    expect(ui.listResource).toHaveBeenCalledWith("shipments", {}, expect.any(Number), 0, null);
  });

  it("renders the loading state with localized accessible text and skeleton header", () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    renderWithIntl(
      <PortalShipmentListLoading testId="route-loading-page" locale={locale} />,
      { locale, messages }
    );

    const loading = screen.getByTestId("route-loading-page");
    expect(loading).toHaveAttribute("role", "status");
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("loading-state-header")).toBeInTheDocument();
    expect(screen.getByText(copy.loading)).toBeInTheDocument();
  });

  it("renders the empty state with canonical empty title and recovery action", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(
      createSenderClientMock({
        listResource: jest.fn().mockResolvedValue({
          items: [],
          total: 0,
          offset: 0,
          total_is_estimate: false,
        }),
      })
    );

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    const ready = screen.getByTestId("portal-resource-ready");
    const empty = ready.querySelector('[role="status"][data-state="empty"]');
    expect(empty).not.toBeNull();
    expect(within(empty as HTMLElement).getByText(messages.ui.resourcePage.table.empty)).toBeVisible();
    expect(within(empty as HTMLElement).getByText(copy.empty.description)).toBeVisible();
    expect(within(empty as HTMLElement).getByRole("link", { name: copy.actions.refresh })).toHaveAttribute(
      "href",
      "/portal/resources/shipments"
    );
  });

  it("renders the error state with a retry recovery link and never leaks raw server errors", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(
      createSenderClientMock({
        listResource: jest
          .fn()
          .mockRejectedValue(new Error("Synthetic internal database error details")),
      })
    );

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    const errorNotice = screen.getByTestId("portal-resource-error");
    expect(errorNotice).toBeVisible();
    expect(within(errorNotice).getByText(copy.error.title)).toBeVisible();
    expect(screen.getByTestId("portal-resource-error-retry")).toHaveAttribute(
      "href",
      "/portal/resources/shipments"
    );
    expect(errorNotice).not.toHaveTextContent("Synthetic internal database error details");
  });

  it("renders the permission-denied state on capability denial with an overview recovery link", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(
      createSenderClientMock({
        listResource: jest.fn().mockRejectedValue({
          code: "42501",
          message: "Missing required capability: shipments.read",
        }),
      })
    );

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    const blocked = screen.getByTestId("portal-resource-blocked");
    expect(blocked).toBeVisible();
    expect(within(blocked).getByText(copy.denied.title)).toBeVisible();
    expect(within(blocked).getByRole("link", { name: copy.actions.goHome })).toHaveAttribute(
      "href",
      "/portal"
    );
    expect(screen.queryByTestId("portal-resource-ready")).not.toBeInTheDocument();
  });

  it("blocks disallowed scope before issuing list reads", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const listResource = jest.fn();
    mockedCreateUiServerClient.mockReturnValue(
      createSenderClientMock({
        readRegistry: jest.fn().mockResolvedValue({
          resources: [
            {
              ...DEV_SHIPMENTS_RESOURCE,
              read_scope_types: ["sender"],
            },
          ],
        }),
        me: jest.fn().mockResolvedValue({
          user: { id: "user-platform", user_type: "super_admin" },
          org: null,
          access_scope: { scope_type: "platform", scope_id: null },
          capabilities: ["*"],
        }),
        listResource,
      })
    );

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    expect(screen.getByTestId("portal-resource-blocked")).toBeVisible();
    expect(listResource).not.toHaveBeenCalled();
  });

  it("falls back safely to root overview href when appBasePath is untrusted", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(
      createSenderClientMock({
        listResource: jest.fn().mockRejectedValue({
          code: "42501",
          message: "Missing required capability: shipments.read",
        }),
      })
    );

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "javascript:alert(1)",
        searchParams: {},
        testIdPrefix: "portal-resource",
      }),
      { locale, messages }
    );

    const blocked = screen.getByTestId("portal-resource-blocked");
    expect(
      within(blocked).getByRole("link", { name: copy.actions.goHome })
    ).toHaveAttribute("href", "/");
  });
});

describe("Portal shipment detail preservation and whole-class operator control removal", () => {
  it("loads shipment detail, timeline, and POD assets when a shipment id is selected", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const ui = createSenderClientMock({
      getResource: jest.fn().mockResolvedValue({
        id: "shp-1",
        tracking_number: "MX-1001",
        status: "delivered",
        promised_delivery_date: "2026-12-10",
      }),
      getShipmentTimeline: jest.fn().mockResolvedValue({
        shipment_id: "shp-1",
        timeline_events: [
          {
            event_id: "evt-1",
            event_source: "shipment_action",
            event_type: "delivered",
            status: "completed",
            event_time: "2026-12-10T10:00:00Z",
            summary: "Delivered to recipient",
            metadata: {},
          },
        ],
      }),
      getShipmentPodAssets: jest.fn().mockResolvedValue([
        {
          shipment_id: "shp-1",
          artifact_id: "pod-1",
          asset_kind: "photo",
          file_name: "proof-MX-1001.png",
          mime_type: "image/png",
          created_at: "2026-12-10T10:01:00Z",
        },
      ]),
    });
    mockedCreateUiServerClient.mockReturnValue(ui);

    renderWithIntl(
      await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: { id: "shp-1", detail_layout: "full" },
        testIdPrefix: "portal-resource",
      })
    );

    expect(ui.getResource).toHaveBeenCalledWith("shipments", "shp-1");
    expect(screen.getByTestId("portal-resource-detail")).toBeVisible();
    expect(screen.getByTestId("portal-resource-shipment-timeline")).toBeVisible();
    expect(screen.getByText("Delivered to recipient")).toBeVisible();
    expect(screen.getByTestId("portal-resource-shipment-pod-asset-0")).toBeVisible();
    expect(screen.getByTestId("portal-resource-shipment-pod-asset-link-0")).toHaveAttribute(
      "href",
      "/portal/api/resource-download?resource=shipment_pod_asset&id=pod-1&shipment_id=shp-1"
    );
  });

  it("hides Search debounce and Manage commands on generic Portal resource pages (whole-class fix)", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const ui = {
      readRegistry: jest.fn().mockResolvedValue({
        resources: [
          {
            key: "warehouse_transfers",
            label: "Warehouse Transfers",
            relation: "public.warehouse_transfers",
            id_column: "id",
            capability_read: "warehouse_transfers.read",
            columns: [{ key: "transfer_code", label: "Transfer code" }],
          },
        ],
      }),
      me: jest.fn().mockResolvedValue({
        org: { id: "org-1" },
        access_scope: { scope_type: "client", scope_id: "client-1" },
        capabilities: ["warehouse_transfers.read"],
      }),
      settingsPreview: jest.fn().mockResolvedValue({
        value: {
          search_debounce_ms: 200,
          search_debounce_options: [0, 200, 500],
        },
      }),
      filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
      tableViews: jest.fn().mockResolvedValue({ views: {} }),
      commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
      listResource: jest.fn().mockResolvedValue({
        items: [{ id: "wt-1", transfer_code: "WT-100" }],
        total: 1,
        offset: 0,
      }),
    };
    mockedCreateUiServerClient.mockReturnValue(ui);
    mockedCreateUiClient.mockReturnValue(ui);

    renderWithIntl(
      await ResourcePage({
        appKey: "portal",
        resourceKey: "warehouse_transfers",
        searchParams: {},
        appBasePath: "/portal",
        testIdPrefix: "portal-resource",
      })
    );

    expect(screen.getByTestId("portal-resource-ready")).toBeVisible();
    expect(screen.queryByTestId("portal-resource-table-table-search-debounce")).not.toBeInTheDocument();
    expect(screen.queryByText(removedDebounceLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(enMessages.ui.resourcePage.actions.manage)).not.toBeInTheDocument();
  });
});
