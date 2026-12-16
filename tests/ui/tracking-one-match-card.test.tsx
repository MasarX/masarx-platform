import { randomUUID } from "crypto";
import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { createServerClient } from "@masarx/auth/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { formatDateTimeRange } from "../../packages/ui/src/pickup-operations-utils";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import { ShipmentStatusStepper } from "../../packages/ui/src/shipment-status-stepper";
import { TrackingPage } from "../../packages/ui/src/tracking-page";
import { renderWithIntl } from "./test-utils";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/tracking",
}));

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth/server", () => ({ createServerClient: jest.fn() }));

// The operator table and every control it carries; the card view must not mount any of it.
const OPERATOR_CONTROL_TEST_IDS = [
  "saved-views",
  "view-management",
  "filter-chips",
  "action-counters",
  "table-toolbar",
  "export",
] as const;
const SETTINGS_DENIAL = "Permission denied: settings.read";

jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: ({ testIdPrefix }: { testIdPrefix?: string }) => (
    <div data-testid={`${testIdPrefix}-ready`}>
      {OPERATOR_CONTROL_TEST_IDS.map((id) => (
        <div key={id} data-testid={`operator-${id}`} />
      ))}
      <p>{SETTINGS_DENIAL}</p>
    </div>
  ),
}));

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
const mockedCreateServerClient = createServerClient as unknown as jest.Mock;

// Synthetic ids, generated per run.
const SHIPMENT_ID = randomUUID();
const OTHER_SHIPMENT_ID = randomUUID();
const TRACKING = "TRK-SYNTH-1680";
const WINDOW_START = "2026-12-08T14:00:00Z";
const WINDOW_END = "2026-12-08T18:00:00Z";
const LAST_EVENT_AT = "2026-12-08T10:42:00Z";

type Row = Record<string, unknown>;

// jest-dom collapses the DOM side's whitespace, including the narrow no-break space ICU puts before AM/PM.
const collapsed = (value: string | null) => (value ?? "").replace(/\s+/g, " ").trim();

function shipmentRow(overrides: Row = {}): Row {
  return {
    id: SHIPMENT_ID,
    tracking_number: TRACKING,
    client_reference_number: "ORD-SYNTH-1680",
    status: "out_for_delivery",
    promised_window_start_at: WINDOW_START,
    promised_window_end_at: WINDOW_END,
    ...overrides,
  };
}

const ALL_OPERATIONS_OPTIONS = {
  operations: {
    modify: { allowed: true },
    reschedule: { allowed: true },
    address: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: ["pending"] },
    cancel: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: [] },
    return: { allowed: false, reason: "invalid_operation" },
  },
};

function seed({
  items,
  total = items.length,
  options = { data: ALL_OPERATIONS_OPTIONS, error: null },
}: {
  items: Row[];
  total?: number;
  options?: { data: unknown; error: unknown };
}) {
  const listResource = jest.fn().mockResolvedValue({
    resource: "shipments",
    items,
    total,
    limit: 2,
    offset: 0,
  });
  mockedCreateUiServerClient.mockReturnValue({
    publicTrackingConfig: jest.fn().mockResolvedValue({
      resource_key: "shipments",
      filter_key: "tracking_number",
      param_key: "tracking_number",
    }),
    me: jest.fn().mockResolvedValue({
      user: { id: "sender-1" },
      org: { id: "org-1" },
      timezone: "UTC",
      capabilities: ["shipments.read", "shipments.write"],
    }),
    trackingRegistry: jest.fn().mockResolvedValue({ resource_key: "shipments" }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "shipments",
          label: "Shipments",
          id_column: "id",
          capability_read: "shipments.read",
          filters: [{ key: "identifier", column: "identifier" }],
        },
      ],
    }),
    listResource,
    listLookupValues: jest.fn().mockResolvedValue([]),
    getShipmentTimeline: jest.fn().mockResolvedValue({
      shipment_id: SHIPMENT_ID,
      timeline_events: [
        {
          event_id: "decision-1",
          event_source: "decision_log",
          event_type: "policy_decision",
          event_time: "2026-12-08T11:00:00Z",
        },
        {
          event_id: "action-1",
          event_source: "shipment_action",
          event_type: "status_update",
          status: "out_for_delivery",
          event_time: LAST_EVENT_AT,
          metadata: { canonical_status: "out_for_delivery" },
        },
      ],
    }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
  });
  const rpc = jest.fn().mockResolvedValue(options);
  mockedCreateServerClient.mockReturnValue({ schema: () => ({ rpc }) });
  return { listResource, rpc };
}

async function resolveTree(node: React.ReactNode): Promise<React.ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map((child) => resolveTree(child)));
  if (!React.isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  if (node.type === ShipmentResourcePage) {
    return resolveTree(
      await ShipmentResourcePage(props as React.ComponentProps<typeof ShipmentResourcePage>)
    );
  }
  if ("children" in props && props.children !== undefined) {
    return React.cloneElement(node, undefined, await resolveTree(props.children as React.ReactNode));
  }
  return node;
}

describe.each([
  { locale: "en" as const, dir: "ltr" as const, messages: enMessages },
  { locale: "ar" as const, dir: "rtl" as const, messages: arMessages },
])("Portal /tracking one-match result card ($locale)", ({ locale, dir, messages }) => {
  const summary = messages.ui.shipmentSummary;
  const list = messages.ui.portalShipmentList;
  let previousLocale: string | undefined;

  beforeEach(() => {
    previousLocale = process.env.NEXT_PUBLIC_LOCALE;
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReset();
    mockedCreateServerClient.mockReset();
  });

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  async function renderTracking() {
    const tree = await TrackingPage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: { tracking: TRACKING },
      testIdPrefix: "portal-tracking",
      locale,
    });
    return renderWithIntl(<div dir={dir}>{await resolveTree(tree)}</div>, { locale, messages });
  }

  it("renders the card, answer first, under dir and without the operator table or its controls", async () => {
    const { listResource } = seed({ items: [shipmentRow()] });
    const { container } = await renderTracking();

    const card = screen.getByTestId("portal-tracking-one-match");
    expect(card.closest(`[dir="${dir}"]`)).not.toBeNull();
    expect(listResource).toHaveBeenCalledWith("shipments", expect.objectContaining({ type: "group" }), 2);
    expect(within(card).getByRole("heading", { level: 2 })).toHaveTextContent(TRACKING);
    expect(within(card).getByTestId("portal-tracking-one-match-status-stepper")).toBeInTheDocument();
    const lastUpdate = within(card).getByTestId("portal-tracking-one-match-last-update");
    expect(lastUpdate).toHaveTextContent(summary.lastUpdate);
    expect(lastUpdate).toHaveTextContent(collapsed(formatDateTimeRange(LAST_EVENT_AT, null, locale, "UTC")));
    expect(within(card).getByTestId("portal-tracking-one-match-delivery")).toHaveTextContent(list.columns.deliveryDate);
    const open = within(card).getByTestId("portal-tracking-one-match-open");
    expect(open).toHaveTextContent(list.actions.openShipment);
    expect(open).toHaveAttribute("href", `/portal/resources/shipments?id=${SHIPMENT_ID}`);

    // Controls the sender's role can never use are absent, not denied.
    expect(screen.queryByTestId("portal-tracking-results-ready")).toBeNull();
    for (const id of OPERATOR_CONTROL_TEST_IDS) {
      expect(screen.queryByTestId(`operator-${id}`)).toBeNull();
    }
    expect(container).not.toHaveTextContent("settings.read");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows allowed changes in customer wording, a state-blocked change disabled with its reason, and hides the rest", async () => {
    seed({ items: [shipmentRow()] });
    await renderTracking();

    const changes = screen.getByRole("group", { name: summary.requestChange });
    const reschedule = within(changes).getByRole("link", { name: summary.actions.reschedule });
    expect(reschedule).toHaveAttribute(
      "href",
      `/portal/operations/shipment-amend-cancel?shipment_id=${SHIPMENT_ID}`
    );

    const statusLabel = collapsed(screen.getByTestId("portal-tracking-one-match-status").textContent);
    expect(statusLabel).not.toBe("");
    const address = within(changes).getByRole("button", { name: summary.actions.address });
    expect(address).toHaveAttribute("aria-disabled", "true");
    expect(address).toHaveAccessibleDescription(
      collapsed(`${summary.blocked.status.replace("{status}", statusLabel)} ${summary.blocked.statusNext}`)
    );

    // Never allowed by policy, unknown to the customer surface, or operator-only: not drawn.
    expect(within(changes).queryByText(summary.actions.cancel)).toBeNull();
    expect(within(changes).queryByText(summary.actions.return)).toBeNull();
    expect(screen.queryByTestId("portal-tracking-one-match-change-modify")).toBeNull();
  });

  it("draws no change actions when the options read is denied to the role", async () => {
    seed({ items: [shipmentRow()], options: { data: null, error: { code: "42501", message: "denied" } } });
    await renderTracking();

    expect(screen.getByTestId("portal-tracking-one-match")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: summary.requestChange })).toBeNull();
    expect(screen.queryByText("denied")).toBeNull();
  });

  it("keeps the delivery window as one range in one bdi, start before end", async () => {
    seed({ items: [shipmentRow()] });
    await renderTracking();

    const delivery = screen.getByTestId("portal-tracking-one-match-delivery");
    const isolates = delivery.querySelectorAll("bdi");
    expect(isolates).toHaveLength(1);
    const text = isolates[0].textContent ?? "";
    expect(text).toBe(formatDateTimeRange(WINDOW_START, WINDOW_END, locale, "UTC"));

    const parts = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      calendar: "gregory",
      hour12: true,
      timeZone: "UTC",
    }).formatRangeToParts(new Date(WINDOW_START), new Date(WINDOW_END));
    const start = parts.filter((part) => part.source === "startRange").map((part) => part.value).join("");
    const end = parts.filter((part) => part.source === "endRange").map((part) => part.value).join("");
    expect(start).not.toBe("");
    expect(end).not.toBe("");
    // Logical order is start then end, so the bidi algorithm reads it start to end in both directions.
    expect(text.indexOf(start)).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(start)).toBeLessThan(text.indexOf(end));
  });

  it("shows a completed check, not a step number, on a delivered shipment's last step", async () => {
    seed({ items: [shipmentRow({ status: "delivered" })] });
    await renderTracking();

    const step = screen.getByTestId("portal-tracking-one-match-status-step-delivered");
    const circle = step.querySelector("[aria-current]");
    expect(circle).toHaveAttribute("aria-current", "step");
    expect(circle?.querySelector("svg")).not.toBeNull();
    expect(circle).not.toHaveTextContent(/\S/);
  });

  it.each([
    { name: "zero", items: [] as Row[] },
    { name: "many", items: [shipmentRow(), shipmentRow({ id: OTHER_SHIPMENT_ID, tracking_number: `${TRACKING}-2` })] },
  ])("keeps the results table unchanged for $name matches", async ({ items }) => {
    const { listResource } = seed({ items });
    await renderTracking();

    expect(listResource).toHaveBeenCalledWith("shipments", expect.objectContaining({ type: "group" }), 2);
    expect(screen.queryByTestId("portal-tracking-one-match")).toBeNull();
    expect(screen.getByTestId("portal-tracking-results-ready")).toBeInTheDocument();
    for (const id of OPERATOR_CONTROL_TEST_IDS) {
      expect(screen.getByTestId(`operator-${id}`)).toBeInTheDocument();
    }
  });

  it("keeps the results table when the server total says more than the one row returned", async () => {
    seed({ items: [shipmentRow()], total: 3 });
    await renderTracking();

    expect(screen.queryByTestId("portal-tracking-one-match")).toBeNull();
    expect(screen.getByTestId("portal-tracking-results-ready")).toBeInTheDocument();
  });
});

describe("ShipmentStatusStepper final step", () => {
  it("draws the delivered step as completed with a check and keeps it as the current step", () => {
    render(<ShipmentStatusStepper status="delivered" testIdPrefix="stepper" />);
    const circle = screen.getByTestId("stepper-status-step-delivered").querySelector("[aria-current]");
    expect(circle).toHaveAttribute("aria-current", "step");
    expect(circle?.querySelector("svg")).not.toBeNull();
    expect(circle).not.toHaveTextContent("5");
  });

  it("keeps a step number on the current step before delivery", () => {
    render(<ShipmentStatusStepper status="out_for_delivery" testIdPrefix="stepper" />);
    const circle = screen.getByTestId("stepper-status-step-out_for_delivery").querySelector("[aria-current]");
    expect(circle).toHaveTextContent("4");
    expect(circle?.querySelector("svg")).toBeNull();
  });
});
