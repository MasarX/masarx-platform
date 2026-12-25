import { randomUUID } from "crypto";
import { fireEvent, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { createServerClient } from "@masarx/auth/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { formatDateTime, formatDateTimeRange } from "../../packages/ui/src/pickup-operations-utils";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth/server", () => ({ createServerClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/resources/shipments",
  useParams: () => ({}),
}));

const id = randomUUID();
const tracking = "POD-SYNTH-2145";
const zone = "Asia/Riyadh";
const created = "2026-12-07T22:45:00.123456+00:00";
const lastUpdate = "2026-12-08T15:20:00Z";
const start = "2026-12-08T13:00:00Z";
const end = "2026-12-08T17:00:00Z";
const operations = {
  modify: { allowed: true },
  return: { allowed: true },
  address: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: ["pending"] },
  reschedule: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: [] },
  cancel: { allowed: false, reason: "shipment_delete_window_expired" },
};

describe.each([
  { locale: "en", dir: "ltr", messages: enMessages },
  { locale: "ar", dir: "rtl", messages: arMessages },
])("Portal shipment detail ($locale)", ({ locale, dir, messages }) => {
  const copy = messages.ui.shipmentSummary;
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  async function openDetail(overrides: Record<string, unknown> = {}, denied = false, decisions: Record<string, unknown> = operations) {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const row = { id, tracking_number: tracking, status: "delivered" };
    const rpc = jest.fn().mockResolvedValue(denied
      ? { data: null, error: { code: "42501", message: "access denied", details: null, hint: null } }
      : { data: { shipment_id: id, operations: decisions }, error: null });
    (createServerClient as jest.Mock).mockReturnValue({ schema: () => ({ rpc }) });
    (createUiServerClient as jest.Mock).mockReturnValue({
      me: async () => ({
        user: { id: randomUUID(), user_type: "sender_user" }, org: { id: randomUUID() },
        access_scope: { scope_type: "sender", scope_id: randomUUID() },
        capabilities: ["shipments.read"], timezone: zone, locale,
      }),
      readRegistry: async () => ({ resources: [{
        key: "shipments", id_column: "id", label: "Shipments", scope_columns: { sender: "sender_id" },
        columns: [{ key: "tracking_number" }, { key: "created_at", render_type: "text" }],
      }] }),
      listLookupValues: async () => [],
      settingsPreview: async () => ({ value: {} }),
      listResource: async () => ({ items: [row], total: 1, offset: 0, total_is_estimate: false }),
      getResource: async () => ({
        ...row, created_at: created, recipient_id: randomUUID(), special_instructions: "  ",
        cod_amount: null, cod_currency: "SAR", promised_window_start_at: start,
        promised_window_end_at: end, promised_delivery_date: "2026-12-08", ...overrides,
      }),
      getShipmentTimeline: async () => ({
        shipment_id: id,
        timeline_events: [
          { event_id: randomUUID(), event_source: "decision_log", event_type: "policy_decision", event_time: end },
          { event_id: randomUUID(), event_source: "shipment_action", event_type: "status_change",
            event_time: start, status: "in_transit", metadata: { canonical_status: "in_transit" } },
          { event_id: randomUUID(), event_source: "shipment_action", event_type: "note",
            event_time: lastUpdate, status: "timeline", metadata: { action_category: "timeline" } },
        ],
      }),
      getShipmentPodAssets: async () => [],
    });
    renderWithIntl(await PortalShipmentListPage({
      appBasePath: "/portal", searchParams: { id, detail_layout: "full" },
    }), { locale, messages });
    expect(rpc).toHaveBeenCalledWith("shipment_amend_cancel_options_v1", { p_shipment_id: id });
    return screen.getByTestId("portal-resource-detail");
  }

  it("leads with the completed shipment, latest customer event and one isolated range", async () => {
    const detail = await openDetail();
    const summary = within(detail).getByTestId("portal-resource-summary");
    expect(detail).toHaveAttribute("dir", dir);
    expect(detail.firstElementChild).toBe(summary);
    expect(within(summary).getByRole("heading")).toHaveTextContent(tracking);
    expect(screen.getByTestId("portal-resource-summary-status")).toHaveTextContent(
      messages.ui.portalShipmentList.statuses.delivered
    );
    const finalStep = screen.getByTestId("portal-resource-summary-status-step-delivered");
    expect(finalStep.querySelector('[aria-current="step"] svg')).toBeInTheDocument();
    const update = screen.getByTestId("portal-resource-summary-last-update");
    expect(update).toHaveTextContent(messages.ui.shipmentResource.timelineEventType.note);
    expect(update.querySelector("bdi")?.textContent).toContain(formatDateTime(lastUpdate, locale, zone));
    const delivery = screen.getByTestId("portal-resource-summary-delivery");
    expect(delivery.querySelectorAll("bdi")).toHaveLength(1);
    expect(delivery.querySelector("bdi")?.textContent).toBe(formatDateTimeRange(start, end, locale, zone));

    const disclosure = within(detail).getByText(copy.allDetails, { selector: "summary" });
    const details = disclosure.closest("details")!;
    expect(summary.nextElementSibling).toBe(details);
    expect(details.open).toBe(false);
    expect(screen.getByTestId("portal-resource-shipment-timeline")).toBeVisible();
    fireEvent.click(disclosure);
    expect(details.open).toBe(true);
    const field = (key: string) => details.querySelector(`[data-field-key="${key}"]`);
    for (const key of ["status", "promised_delivery_date", "promised_window_start_at", "promised_window_end_at",
      "special_instructions", "cod_amount", "cod_currency"]) expect(field(key)).toBeNull();
    expect(details).not.toHaveTextContent(/\d{4}-\d\d-\d\dT/);
    expect(field("created_at")?.querySelector("bdi")?.textContent).toBe(formatDateTime(created, locale, zone));
    const references = details.lastElementChild!;
    expect(references).toHaveTextContent(copy.references);
    expect(references.querySelector('[data-field-key="recipient_id"] bdi')?.textContent).toMatch(/^REF-/);
    expect(references.querySelector('[data-field-key="tracking_number"] bdi')?.textContent).toBe(tracking);
  });

  it("links allowed requests, explains both state blocks and hides unavailable operations", async () => {
    const detail = await openDetail();
    const changes = within(detail).getByRole("group", { name: copy.requestChange });
    expect(within(changes).getByRole("link", { name: copy.actions.return })).toHaveAttribute(
      "href", `/portal/operations/shipment-amend-cancel?shipment_id=${id}`
    );
    const address = within(changes).getByRole("button", { name: copy.actions.address });
    expect(address).toHaveAttribute("aria-disabled", "true");
    const status = messages.ui.portalShipmentList.statuses.delivered;
    expect(address).toHaveAccessibleDescription(
      `${copy.blocked.status.replace("{status}", status)} ${copy.blocked.detailNext}`
    );
    const cancel = within(changes).getByRole("button", { name: copy.actions.cancel });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).toHaveAccessibleDescription(`${copy.blocked.cancelWindow} ${copy.blocked.cancelWindowNext}`);
    expect(within(changes).queryByText(copy.actions.reschedule)).toBeNull();
    expect(screen.queryByTestId("portal-resource-summary-change-modify")).toBeNull();
  });

  it("explains a finalized route without offering a cancellation link", async () => {
    const detail = await openDetail({ status: "pending" }, false, {
      cancel: { allowed: false, reason: "shipment_route_frozen" },
    });
    const cancel = within(detail).getByRole("button", { name: copy.actions.cancel });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).toHaveAccessibleDescription(`${copy.blocked.routeFrozen} ${copy.blocked.detailNext}`);
    expect(detail).not.toHaveTextContent("shipment_route_frozen");
  });

  it("keeps zero COD and the estimate when the options read is denied", async () => {
    const detail = await openDetail({
      cod_amount: 0, promised_window_start_at: null, promised_window_end_at: null,
      promised_delivery_date: null, estimated_delivery_date: "2026-12-09",
    }, true);
    expect(screen.queryByTestId("portal-resource-summary-changes")).toBeNull();
    expect(detail).not.toHaveTextContent("access denied");
    expect(detail.querySelector('[data-field-key="cod_currency"]')).toHaveTextContent("SAR");
    expect(screen.getByTestId("portal-resource-summary-delivery").querySelector("bdi")?.textContent)
      .toBe(formatDateTime("2026-12-09", locale, zone));
  });
});
