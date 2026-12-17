import { randomUUID } from "crypto";
import { fireEvent, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { createServerClient } from "@masarx/auth/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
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

const mask = '[data-evidence-mask="record-id"]';

afterEach(() => {
  jest.restoreAllMocks();
});

it.each([
  { locale: "ar", dir: "rtl", messages: arMessages },
  { locale: "en", dir: "ltr", messages: enMessages },
])("keeps shipment masks visible as All details toggles ($locale)", async ({ locale, dir, messages }) => {
  const id = randomUUID();
  const tracking = "POD-SYNTH-2145";
  const row = { id, tracking_number: tracking, status: "delivered" };
  jest.replaceProperty(process, "env", { ...process.env, NEXT_PUBLIC_LOCALE: locale });
  (createServerClient as jest.Mock).mockReturnValue({
    schema: () => ({ rpc: async () => ({ data: { shipment_id: id, operations: {} }, error: null }) }),
  });
  (createUiServerClient as jest.Mock).mockReturnValue({
    me: async () => ({
      user: { id: randomUUID(), user_type: "sender_user" }, org: { id: randomUUID() },
      access_scope: { scope_type: "sender", scope_id: randomUUID() },
      capabilities: ["shipments.read"], timezone: "Asia/Riyadh", locale,
    }),
    readRegistry: async () => ({ resources: [{
      key: "shipments", id_column: "id", label: "Shipments", scope_columns: { sender: "sender_id" },
      columns: [{ key: "tracking_number" }, { key: "created_at" }],
      filters: [{ key: "tracking_number" }],
    }] }),
    listLookupValues: async () => [],
    settingsPreview: async () => ({ value: {} }),
    listResource: async () => ({ items: [row], total: 1, offset: 0, total_is_estimate: false }),
    getResource: async () => ({
      ...row, recipient_id: randomUUID(), service_type: "delivery", service_level: "standard",
      created_at: "2026-12-08T15:20:00Z", cod_amount: 0, cod_currency: "SAR",
    }),
    getShipmentTimeline: async () => ({
      shipment_id: id,
      timeline_events: [{
        event_id: randomUUID(), event_source: "shipment_action", event_type: "note",
        event_time: "2026-12-08T15:20:00Z", summary: "Fixture delivery confirmed",
      }],
    }),
    getShipmentPodAssets: async () => [{
      shipment_id: id, artifact_id: randomUUID(), asset_kind: "photo",
      file_name: `proof-${tracking}.png`, mime_type: "image/png", created_at: "2026-12-08T15:21:00Z",
    }],
  });
  renderWithIntl(await PortalShipmentListPage({
    appBasePath: "/portal", searchParams: { id, detail_layout: "full", tracking_number: tracking },
  }), { locale, messages });
  const detail = screen.getByTestId("portal-resource-detail");
  expect(detail).toHaveAttribute("dir", dir);
  const summary = within(detail).getByText(messages.ui.shipmentSummary.allDetails, { selector: "summary" });
  const details = summary.closest("details")!;
  const primary = within(detail).getByTestId("resource-detail-primary-identifier");
  expect(primary).toHaveTextContent(tracking);
  expect(primary.closest(mask)).toBeVisible();
  const expectClosed = () => {
    expect(details.open).toBe(false);
    expect(summary).toBeVisible();
    expect(details.querySelector(mask)).toBeNull();
    expect(summary.closest(mask)).toBe(details);
  };
  expectClosed();

  expect(screen.getByDisplayValue(tracking).closest(mask)).toBeVisible();
  expect(screen.getByText(`proof-${tracking}.png`).closest(mask)).toBeVisible();
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  const reference = details.querySelector('[data-field-key="recipient_id"] bdi');
  expect(reference).toHaveTextContent(/^REF-/);
  expect(reference?.closest(mask)).toBeVisible();
  expect(within(details).getByText(tracking)).toBeVisible();
  for (const value of screen.getAllByText(tracking, { exact: false })) {
    expect(value.closest(mask)).toBeVisible();
  }

  fireEvent.click(summary);
  expectClosed();
});
