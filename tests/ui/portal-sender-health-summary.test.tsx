jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/resources/shipments",
  useParams: () => ({}),
}));

import { screen, within } from "@testing-library/react";
import type { UiReadRegistry } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { resolveSenderHealth } from "../../packages/ui/src/portal-sender-health";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

// The seeded reporting configuration (supabase/migrations/20260913090000_*), enabled for the Portal.
const reporting = {
  enabled: true,
  resource: "shipments",
  status_filter: "status",
  statuses: [
    { key: "delivered", label_key: "delivered" },
    { key: "in_transit", label_key: "in_transit" },
    { key: "out_for_delivery", label_key: "out_for_delivery" },
    { key: "pending", label_key: "pending" },
    { key: "delivery_failed", label_key: "exceptions" },
    { key: "cancelled", label_key: "cancelled" },
    { key: "return_to_origin", label_key: "returned" },
  ],
  active_status_keys: ["in_transit", "out_for_delivery"],
  delivered_status_key: "delivered",
  pending_status_key: "pending",
  exception_status_key: "delivery_failed",
  app_keys: ["console", "portal"],
};

const SHIPMENTS = {
  key: "shipments",
  label: "Shipments",
  label_ar: "الشحنات",
  relation: "public.shipments",
  id_column: "id",
  capability_read: "shipments.read",
  scope_columns: { tenant: "organization_id", client: "client_id", sender: "sender_id" },
  filters: [
    { key: "identifier", column: "id", op: "eq", resolver: "shipment_identifier" },
    { key: "status", column: "status", op: "eq" },
    { key: "promised_window_end_at", column: "promised_window_end_at", op: "lt" },
  ],
  default_sort: { column: "created_at", direction: "desc" as const },
  columns: [
    { key: "tracking_number", label: "Tracking #" },
    { key: "status", label: "Status" },
  ],
};
const REQUESTS = {
  key: "customer_shipment_changes",
  relation: "public.support_cases",
  id_column: "id",
  capability_read: "shipments.read",
  scope_columns: { tenant: "organization_id", client: "client_id", sender: "sender_id" },
  filters: [{ key: "request_outcome", column: "request_outcome", op: "eq" }],
};
const registry = { resources: [SHIPMENTS, REQUESTS] } as UiReadRegistry;

const LATE_FILTER = {
  op: "and",
  rules: [
    { key: "promised_window_end_at", op: "lt", value: "$now" },
    { key: "status", op: "ne", value: ["delivered", "cancelled", "return_to_origin"] },
  ],
};

const POPULATED: Record<string, number | null> = {
  total: 1000, delivered: 700, in_transit: 100, out_for_delivery: 50, pending: 20,
  delivery_failed: 10, cancelled: 5, return_to_origin: 0, late: 7, open: 3,
};

function metrics(values: Record<string, number | null> = POPULATED) {
  return jest.fn(async (resource: string, filters: Record<string, unknown> = {}) => {
    const key = resource === "customer_shipment_changes" ? "open"
      : "rules" in filters ? "late"
        : String(filters.status ?? "total");
    const total = values[key];
    if (total === null || total === undefined) throw { message: "private backend diagnostic", code: "57014" };
    return { resource, total, columns: {} };
  });
}

const cardValues = (health: Awaited<ReturnType<typeof resolveSenderHealth>>) =>
  Object.fromEntries(health!.cards.map((card) => [card.key, card.value]));

describe("resolveSenderHealth", () => {
  const capabilities = new Set(["shipments.read"]);

  it("reads every count through the scoped metrics read with the late and open-request filters", async () => {
    const read = metrics();
    const health = await resolveSenderHealth(reporting, "portal", registry, capabilities, read);

    expect(cardValues(health)).toEqual({ active: 150, exceptions: 10, late: 7, openRequests: 3 });
    expect(health).toMatchObject({ partial: false, total: 1000 });
    expect(health!.statuses).toHaveLength(7);
    expect(read).toHaveBeenCalledWith("shipments", LATE_FILTER, ["id"]);
    expect(read).toHaveBeenCalledWith("customer_shipment_changes", { request_outcome: "pending_review" }, ["id"]);
    // No caller-supplied tenant, client or sender: the server applies the signed-in scope.
    for (const [, filters] of read.mock.calls) {
      expect(JSON.stringify(filters)).not.toMatch(/organization_id|client_id|sender_id/);
    }
  });

  it("returns nothing and reads nothing when reporting is not configured for the app", async () => {
    const read = metrics();
    expect(await resolveSenderHealth({ ...reporting, app_keys: ["console"] }, "portal", registry, capabilities, read))
      .toBeNull();
    expect(await resolveSenderHealth({ enabled: false }, "portal", registry, capabilities, read)).toBeNull();
    expect(await resolveSenderHealth(null, "portal", registry, capabilities, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves the open-request card out when the caller cannot read change requests", async () => {
    const read = metrics();
    const withoutRequests = { resources: [SHIPMENTS] } as UiReadRegistry;
    const health = await resolveSenderHealth(reporting, "portal", withoutRequests, capabilities, read);

    expect(Object.keys(cardValues(health))).toEqual(["active", "exceptions", "late"]);
    expect(health!.partial).toBe(false);
    expect(read.mock.calls.map(([resource]) => resource)).not.toContain("customer_shipment_changes");
  });

  it("marks a count unavailable, never zero, when its filter is undeclared or its read fails", async () => {
    const read = metrics();
    const withoutLateFilter = { resources: [
      { ...SHIPMENTS, filters: SHIPMENTS.filters.filter((filter) => filter.key !== "promised_window_end_at") },
      REQUESTS,
    ] } as UiReadRegistry;
    const undeclared = await resolveSenderHealth(reporting, "portal", withoutLateFilter, capabilities, read);
    expect(cardValues(undeclared).late).toBeNull();
    expect(undeclared!.partial).toBe(true);
    expect(read.mock.calls.some(([, filters]) => filters && "rules" in filters)).toBe(false);

    const failed = await resolveSenderHealth(reporting, "portal", registry, capabilities,
      metrics({ ...POPULATED, open: null, in_transit: null }));
    expect(cardValues(failed)).toEqual({ active: null, exceptions: 10, late: 7, openRequests: null });
    expect(failed!.partial).toBe(true);
  });
});

function createClient(overrides: Record<string, unknown> = {}) {
  return {
    readRegistry: jest.fn().mockResolvedValue(registry),
    me: jest.fn().mockResolvedValue({
      user: { id: "user-sender-1", user_type: "sender_user" },
      org: { id: "org-1" },
      locale: "en-US",
      timezone: "UTC",
      access_scope: { scope_type: "sender", scope_id: "sender-1" },
      capabilities: ["shipments.read"],
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({
      items: [{ id: "shp-1", tracking_number: "MX-1001", status: "in_transit" }],
      total: 1,
      offset: 0,
      total_is_estimate: false,
    }),
    getResource: jest.fn().mockResolvedValue(null),
    getShipmentTimeline: jest.fn().mockResolvedValue({ shipment_id: "shp-1", timeline_events: [] }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
    dashboardConfig: jest.fn().mockResolvedValue({ shipment_reporting: reporting }),
    resourceMetrics: metrics(),
    ...overrides,
  };
}

let previousLocale: string | undefined;
beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  jest.clearAllMocks();
});
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each([
  ["en", enMessages, "ltr"],
  ["ar", arMessages, "rtl"],
] as const)("Portal shipment list health summary (%s)", (locale, messages, dir) => {
  const copy = messages.ui.portalShipmentList.health;
  const statuses = messages.ui.portalShipmentList.statuses;
  const number = (value: number) => new Intl.NumberFormat(locale).format(value);

  async function renderPage(ui: ReturnType<typeof createClient>, props: Partial<Parameters<typeof PortalShipmentListPage>[0]> = {}) {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(ui);
    const page = await PortalShipmentListPage({ appBasePath: "/portal", appKey: "portal", searchParams: {}, ...props });
    return renderWithIntl(<div dir={dir}>{page}</div>, { locale, messages });
  }

  it("shows the sender's counts above the search and list, in the page language", async () => {
    await renderPage(createClient());

    const summary = screen.getByRole("region", { name: copy.title });
    expect(summary.closest("[dir]")).toHaveAttribute("dir", dir);
    const card = (key: string) => within(screen.getByTestId(`portal-resource-health-${key}`));
    card("active").getByText(copy.cards.active);
    card("active").getByText(number(150));
    card("exceptions").getByText(number(10));
    card("late").getByText(copy.cards.late);
    card("late").getByText(number(7));
    card("late").getByText(copy.hints.late);
    card("openRequests").getByText(copy.cards.openRequests);
    card("openRequests").getByText(number(3));
    expect(screen.getByTestId("portal-resource-health-total")).toHaveTextContent(number(1000));

    const breakdown = within(screen.getByTestId("portal-resource-health-statuses"));
    breakdown.getByText(statuses.delivery_failed);
    breakdown.getByText(statuses.out_for_delivery);
    expect(breakdown.queryByText(statuses.return_to_origin)).toBeNull();
    expect(screen.queryByTestId("portal-resource-health-partial")).toBeNull();

    // Placement: below the page header, above the search form and the list.
    const search = screen.getByTestId("portal-resource-search-form");
    expect(summary.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.compareDocumentPosition(screen.getByTestId("portal-resource-list"))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // No raw status keys, filter keys, resource keys or permission keys reach the screen.
    expect(summary.textContent).not.toMatch(
      /delivery_failed|out_for_delivery|pending_review|promised_window_end_at|customer_shipment_changes|shipments\.read/
    );
    // Logical spacing only, so the layout mirrors in RTL.
    expect(summary.innerHTML).not.toMatch(/\b(ml|mr|pl|pr|left|right)-\d|\btext-(left|right)\b/);
  });

  it("shows zero counts and a clear empty message for a sender without shipments", async () => {
    const zeros = Object.fromEntries(Object.keys(POPULATED).map((key) => [key, 0]));
    await renderPage(createClient({ resourceMetrics: metrics(zeros) }));

    expect(screen.getByTestId("portal-resource-health-empty")).toHaveTextContent(copy.empty);
    expect(within(screen.getByTestId("portal-resource-health-late")).getByText(number(0))).toBeVisible();
    expect(screen.queryByTestId("portal-resource-health-statuses")).toBeNull();
  });

  it("marks unread counts unavailable and keeps the shipment list when a read fails", async () => {
    await renderPage(createClient({ resourceMetrics: metrics({ ...POPULATED, late: null, open: null }) }));

    expect(screen.getByTestId("portal-resource-health-partial")).toHaveTextContent(copy.partial);
    expect(within(screen.getByTestId("portal-resource-health-late")).getByText(copy.unavailable)).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-health-openRequests")).getByText(copy.unavailable)).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-health-active")).getByText(number(150))).toBeVisible();
    expect(screen.getByTestId("portal-resource-list")).toBeVisible();
  });

  it("shows every count unavailable when the reporting configuration cannot be read", async () => {
    const ui = createClient({
      dashboardConfig: jest.fn().mockRejectedValue({ message: "private backend diagnostic", code: "57014" }),
    });
    await renderPage(ui);

    const summary = screen.getByRole("region", { name: copy.title });
    expect(within(summary).getAllByText(copy.unavailable)).toHaveLength(3);
    expect(summary.textContent).not.toContain("private backend diagnostic");
    expect(ui.resourceMetrics).not.toHaveBeenCalled();
  });

  it("omits the open-request card without leaking the missing permission", async () => {
    await renderPage(createClient({ readRegistry: jest.fn().mockResolvedValue({ resources: [SHIPMENTS] }) }));

    const summary = screen.getByRole("region", { name: copy.title });
    expect(screen.queryByTestId("portal-resource-health-openRequests")).toBeNull();
    expect(summary.textContent).not.toContain(copy.cards.openRequests);
    expect(screen.queryByTestId("portal-resource-health-partial")).toBeNull();
  });

  it("shows no summary when reporting is off for the app, when no app is given or while a detail is open", async () => {
    const off = createClient({ dashboardConfig: jest.fn().mockResolvedValue({ shipment_reporting: { enabled: false } }) });
    await renderPage(off);
    expect(screen.queryByRole("region", { name: copy.title })).toBeNull();
    expect(off.resourceMetrics).not.toHaveBeenCalled();

    const noApp = createClient();
    await renderPage(noApp, { appKey: undefined });
    expect(noApp.dashboardConfig).not.toHaveBeenCalled();

    const detail = createClient();
    mockedCreateUiServerClient.mockReturnValue(detail);
    await PortalShipmentListPage({ appBasePath: "/portal", appKey: "portal", searchParams: { id: "shp-1" } });
    expect(detail.dashboardConfig).not.toHaveBeenCalled();
    expect(detail.resourceMetrics).not.toHaveBeenCalled();
  });
});
