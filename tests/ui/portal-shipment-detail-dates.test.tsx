jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/resources/shipments",
  useParams: () => ({}),
}));

import { screen } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { ResourceDetail } from "../../packages/ui/src/resource-detail";
import { resolveRenderType } from "../../packages/ui/src/table/cell-renderers";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

// The raw value from the #2142 capture: a Postgres timestamptz with microseconds.
const CREATED_AT = "2026-12-08T00:58:01.713718+00:00";
const EVENT_TIME = "2026-12-08T00:58:00Z";
const POD_CREATED_AT = "2026-12-08T01:05:00Z";
const ORG_TIME_ZONE = "Asia/Riyadh";

// The app's date and time format (DESIGN.md section 9): Gregorian, 12-hour clock, display time zone.
function appDateTime(value: string, locale: string, timeZone: string) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    calendar: "gregory",
    hour12: true,
    timeZone,
  }).format(new Date(value));
}

// A calendar date keeps its day: it is formatted in UTC, where it was parsed.
function appCalendarDate(value: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    calendar: "gregory",
    hour12: true,
    timeZone: "UTC",
  }).format(new Date(value));
}

function bdiTexts(container: Element | null) {
  return Array.from(container?.querySelectorAll("bdi") ?? []).map((node) => node.textContent);
}

function createPortalClientMock(locale: string) {
  return {
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "shipments",
          label: "Shipments",
          label_ar: "الشحنات",
          relation: "public.shipments",
          id_column: "id",
          capability_read: "shipments.read",
          scope_columns: { tenant: "organization_id", sender: "sender_id" },
          default_sort: { column: "created_at", direction: "desc" as const },
          // created_at has no column definition, as in the #2142 capture.
          columns: [
            { key: "tracking_number", label: "Tracking #" },
            { key: "status", label: "Status" },
          ],
        },
      ],
    }),
    me: jest.fn().mockResolvedValue({
      user: { id: "user-sender-2142", user_type: "sender_user" },
      org: { id: "org-2142" },
      locale,
      timezone: ORG_TIME_ZONE,
      access_scope: { scope_type: "sender", scope_id: "sender-2142" },
      capabilities: ["shipments.read"],
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({
      items: [{ id: "shp-2142-1", tracking_number: "MX-2142-001", status: "delivered" }],
      total: 1,
      offset: 0,
      total_is_estimate: false,
    }),
    getResource: jest.fn().mockResolvedValue({
      id: "shp-2142-1",
      tracking_number: "MX-2142-001",
      status: "delivered",
      created_at: CREATED_AT,
    }),
    getShipmentTimeline: jest.fn().mockResolvedValue({
      shipment_id: "shp-2142-1",
      timeline_events: [
        {
          event_id: "evt-2142-1",
          event_source: "shipment_action",
          event_type: "delivered",
          status: "completed",
          event_time: EVENT_TIME,
          metadata: {},
        },
      ],
    }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([
      {
        shipment_id: "shp-2142-1",
        artifact_id: "pod-2142-1",
        asset_kind: "photo",
        file_name: "proof-MX-2142-001.png",
        mime_type: "image/png",
        created_at: POD_CREATED_AT,
      },
    ]),
  };
}

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  jest.resetAllMocks();
});

afterEach(() => {
  if (previousLocale === undefined) {
    delete process.env.NEXT_PUBLIC_LOCALE;
  } else {
    process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  }
});

describe("Portal shipment detail dates and times (#2142)", () => {
  it.each([
    ["en", enMessages],
    ["ar", arMessages],
  ] as const)(
    "shows the created date and history times in the app format, org time zone and bdi under %s",
    async (locale, messages) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
      mockedCreateUiServerClient.mockReturnValue(createPortalClientMock(locale));

      renderWithIntl(
        await PortalShipmentListPage({
          appBasePath: "/portal",
          searchParams: { id: "shp-2142-1", detail_layout: "full" },
          testIdPrefix: "portal-resource",
        }),
        { locale, messages }
      );

      const created = screen
        .getByTestId("portal-resource-detail")
        .querySelector('[data-field-key="created_at"]');
      expect(created).not.toBeNull();
      expect(created?.textContent).not.toContain("2026-12-08T00:58");
      expect(bdiTexts(created?.querySelector("dd") ?? null)).toEqual([
        appDateTime(CREATED_AT, locale, ORG_TIME_ZONE),
      ]);

      const event = screen.getByTestId("portal-resource-shipment-timeline-event-0");
      expect(event.textContent).not.toContain(EVENT_TIME);
      expect(bdiTexts(event)).toEqual([appDateTime(EVENT_TIME, locale, ORG_TIME_ZONE)]);

      const podAsset = screen.getByTestId("portal-resource-shipment-pod-asset-0");
      expect(bdiTexts(podAsset)).toEqual([appDateTime(POD_CREATED_AT, locale, ORG_TIME_ZONE)]);
    }
  );
});

describe("Untyped date fields go through the app date formatter (#2142)", () => {
  it("formats date fields with no column definition or no declared type, and keeps a declared type", () => {
    const timeZone = "America/Los_Angeles";
    renderWithIntl(
      <ResourceDetail
        locale="en"
        timeZone={timeZone}
        data={{
          tracking_number: "MX-2142-002",
          created_at: CREATED_AT,
          delivered_at: "2026-12-09T18:30:00Z",
          promised_delivery_date: "2026-12-10",
          sla_due_at: "2026-12-11T09:00:00Z",
        }}
        columns={[
          { key: "tracking_number", label: "Tracking #" },
          { key: "delivered_at", label: "Delivered" },
          { key: "sla_due_at", label: "SLA due", renderType: "text" },
        ]}
        testIdPrefix="untyped"
      />
    );

    const detail = screen.getByTestId("untyped-detail");
    const field = (key: string) => detail.querySelector(`[data-field-key="${key}"] dd`);

    // No column definition: a timestamp and a calendar date.
    expect(bdiTexts(field("created_at"))).toEqual([appDateTime(CREATED_AT, "en", timeZone)]);
    expect(bdiTexts(field("promised_delivery_date"))).toEqual([
      appCalendarDate("2026-12-10", "en"),
    ]);
    // A column definition without a declared render type.
    expect(bdiTexts(field("delivered_at"))).toEqual([
      appDateTime("2026-12-09T18:30:00Z", "en", timeZone),
    ]);
    // A declared type wins over the key rule.
    expect(field("sla_due_at")?.textContent).toContain("2026-12-11T09:00:00Z");
    expect(bdiTexts(field("sla_due_at"))).toEqual([]);
    expect(bdiTexts(field("tracking_number"))).toEqual([]);
  });

  it("renders untyped date columns in tables as dates", () => {
    expect(resolveRenderType({ key: "created_at" })).toBe("datetime");
    expect(resolveRenderType({ key: "promised_delivery_date" })).toBe("date");
    expect(resolveRenderType({ key: "sla_due_at", renderType: "text" })).toBe("text");
    expect(resolveRenderType({ key: "tracking_number" })).toBe("text");
  });
});
