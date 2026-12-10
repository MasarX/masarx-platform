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

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("../../packages/ui/src/pickup-lookups", () => ({ loadPickupLookups: jest.fn() }));
jest.mock("../../packages/ui/src/pickup-page-shared", () => ({
  ...jest.requireActual("../../packages/ui/src/pickup-page-shared"),
  loadPickupRequestRows: jest.fn(),
  loadPickupFailureRows: jest.fn(),
  loadPickupWaveRows: jest.fn(),
}));

import { screen } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { PickupFailuresPage } from "../../packages/ui/src/pickup-failures-page";
import { loadPickupLookups } from "../../packages/ui/src/pickup-lookups";
import {
  loadPickupFailureRows,
  loadPickupRequestRows,
  loadPickupWaveRows,
} from "../../packages/ui/src/pickup-page-shared";
import { PickupRequestsPage } from "../../packages/ui/src/pickup-requests-page";
import { PickupWavesPage } from "../../packages/ui/src/pickup-waves-page";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { ResourceDetail } from "../../packages/ui/src/resource-detail";
import { resolveRenderType } from "../../packages/ui/src/table/cell-renderers";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

// The raw value from the #2142 capture: a Postgres timestamptz with microseconds.
const CREATED_AT = "2026-12-08T00:58:01.713718+00:00";
const EVENT_TIME = "2026-12-08T09:15:00Z";
const POD_CREATED_AT = "2026-12-08T13:40:00Z";
const FAILED_AT = "2026-12-08T00:58:00Z";
const WINDOW_START = "2026-12-08T06:00:00Z";
const WINDOW_END = "2026-12-08T09:00:00Z";
const PLANNED_DATE = "2026-12-10";
// Asia/Riyadh is UTC+3: 00:58Z is 3:58 AM, 09:15Z is 12:15 PM, 13:40Z is 4:40 PM, 06:00-09:00Z is 9 AM-12 PM.
const ORG_TIME_ZONE = "Asia/Riyadh";

/**
 * Literal expected output in the organization time zone, Gregorian calendar and 12-hour clock
 * (DESIGN.md section 9). `\s` accepts the space or narrow space ICU puts before the day period and
 * around the range dash. `ar-SA` defaults to the Hijri calendar (1448), which the app must not show.
 */
const EXPECTED = {
  en: {
    created: [/^Dec 8, 2026, 3:58\sAM$/],
    event: [/^Dec 8, 2026, 12:15\sPM$/],
    pod: [/^Dec 8, 2026, 4:40\sPM$/],
    failed: [/^Dec 8, 2026, 3:58\sAM$/],
    window: [/^Dec 8, 2026, 9:00\sAM\s–\s12:00\sPM$/],
    planned: [/^Dec 10, 2026$/],
  },
  ar: {
    created: [/(2026|٢٠٢٦)/, /(3:58|٣:٥٨)\sص/],
    event: [/(2026|٢٠٢٦)/, /(12:15|١٢:١٥)\sم/],
    pod: [/(2026|٢٠٢٦)/, /(4:40|٤:٤٠)\sم/],
    failed: [/(2026|٢٠٢٦)/, /(3:58|٣:٥٨)\sص/],
    window: [/(2026|٢٠٢٦)/, /(9:00|٩:٠٠)\sص\s–\s(12:00|١٢:٠٠)\sم/],
    planned: [/(10|١٠)‏?\/(12|١٢)‏?\/(2026|٢٠٢٦)/],
  },
  "ar-SA": {
    created: [/٢٠٢٦/, /٣:٥٨\sص/],
    event: [/٢٠٢٦/, /١٢:١٥\sم/],
    pod: [/٢٠٢٦/, /٤:٤٠\sم/],
    failed: [/٢٠٢٦/, /٣:٥٨\sص/],
    window: [/٢٠٢٦/, /٩:٠٠\sص\s–\s١٢:٠٠\sم/],
    planned: [/^١٠‏?\/١٢‏?\/٢٠٢٦$/],
  },
} as const;
type LocaleKey = keyof typeof EXPECTED;
const LOCALES: Array<[LocaleKey, Record<string, unknown>]> = [
  ["en", enMessages],
  ["ar", arMessages],
  ["ar-SA", arMessages],
];
const HIJRI = /١٤٤٨|1448|هـ/;
const RAW_ISO = /\d{4}-\d{2}-\d{2}T/;

function bdiTexts(container: Element | null) {
  return Array.from(container?.querySelectorAll("bdi") ?? []).map((node) => node.textContent ?? "");
}

function expectOneBdi(container: Element | null, patterns: readonly RegExp[]) {
  const texts = bdiTexts(container);
  expect(texts).toHaveLength(1);
  for (const pattern of patterns) expect(texts[0]).toMatch(pattern);
  expect(texts[0]).not.toMatch(HIJRI);
}

function expectSomeBdi(container: Element, patterns: readonly RegExp[]) {
  const match = bdiTexts(container).find((text) => patterns.every((pattern) => pattern.test(text)));
  expect(match).toBeDefined();
  expect(match).not.toMatch(HIJRI);
}

function intlFor(locale: LocaleKey, messages: Record<string, unknown>) {
  return { locale: locale === "en" ? "en" : "ar", messages };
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
  it.each(LOCALES)(
    "shows the created date, history and proof-of-delivery times in the app format, org zone and bdi under %s",
    async (locale, messages) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
      mockedCreateUiServerClient.mockReturnValue(createPortalClientMock(locale));

      renderWithIntl(
        await PortalShipmentListPage({
          appBasePath: "/portal",
          searchParams: { id: "shp-2142-1", detail_layout: "full" },
          testIdPrefix: "portal-resource",
        }),
        intlFor(locale, messages)
      );

      const created = screen
        .getByTestId("portal-resource-detail")
        .querySelector('[data-field-key="created_at"]');
      expect(created).not.toBeNull();
      expect(created?.textContent).not.toMatch(RAW_ISO);
      expectOneBdi(created?.querySelector("dd") ?? null, EXPECTED[locale].created);

      const event = screen.getByTestId("portal-resource-shipment-timeline-event-0");
      expect(event.textContent).not.toMatch(RAW_ISO);
      expectOneBdi(event, EXPECTED[locale].event);

      const podAsset = screen.getByTestId("portal-resource-shipment-pod-asset-0");
      expect(podAsset.textContent).not.toMatch(RAW_ISO);
      expectOneBdi(podAsset, EXPECTED[locale].pod);
    }
  );
});

describe("Portal pickup dates and times (#2170)", () => {
  const props = { appBasePath: "/portal", searchParams: {}, testIdPrefix: "pickup" };

  function mockPickupContext(locale: string) {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue({
      me: jest.fn().mockResolvedValue({
        org: { id: "org-2170" },
        locale,
        timezone: ORG_TIME_ZONE,
        capabilities: ["shipments.read"],
      }),
    });
    (loadPickupLookups as jest.Mock).mockResolvedValue({
      error: null,
      options: { clients: [], senders: [], branches: [], drivers: [], vehicles: [], shipments: [] },
    });
  }

  it.each(LOCALES)("shows request window, planned date and failure time in bdi under %s", async (locale, messages) => {
    mockPickupContext(locale);
    (loadPickupRequestRows as jest.Mock).mockResolvedValue({
      error: null,
      rows: [{
        shipment_id: "ship-2170-1",
        status: "requested",
        requested_window_start_at: WINDOW_START,
        requested_window_end_at: WINDOW_END,
        planned_date: PLANNED_DATE,
        failed_at: FAILED_AT,
      }],
    });

    const view = renderWithIntl(
      await PickupRequestsPage({ appKey: "portal", ...props }),
      intlFor(locale, messages)
    );

    expect(view.container.textContent).not.toMatch(RAW_ISO);
    expectSomeBdi(view.container, EXPECTED[locale].window);
    expectSomeBdi(view.container, EXPECTED[locale].planned);
    expectSomeBdi(view.container, EXPECTED[locale].failed);
  });

  it.each(LOCALES)("shows wave planned date and window in bdi under %s", async (locale, messages) => {
    mockPickupContext(locale);
    (loadPickupWaveRows as jest.Mock).mockResolvedValue({
      error: null,
      rows: [{
        route_run_id: "run-2170-1",
        status: "planned",
        planned_date: PLANNED_DATE,
        planned_start_at: WINDOW_START,
        planned_end_at: WINDOW_END,
        shipments: [],
      }],
    });

    const view = renderWithIntl(
      await PickupWavesPage({ appKey: "portal", ...props }),
      intlFor(locale, messages)
    );

    expect(view.container.textContent).not.toContain(PLANNED_DATE);
    expectSomeBdi(view.container, EXPECTED[locale].planned);
    expectSomeBdi(view.container, EXPECTED[locale].window);
  });

  it.each(LOCALES)("shows the pickup failure time in bdi under %s", async (locale, messages) => {
    mockPickupContext(locale);
    (loadPickupFailureRows as jest.Mock).mockResolvedValue({
      error: null,
      rows: [{
        shipment_id: "ship-2170-2",
        tracking_number: "TRK-2170",
        status: "pickup_failed",
        organization_id: "org-2170",
        failed_at: FAILED_AT,
      }],
    });

    const view = renderWithIntl(await PickupFailuresPage(props), intlFor(locale, messages));

    expect(view.container.textContent).not.toMatch(RAW_ISO);
    expectSomeBdi(view.container, EXPECTED[locale].failed);
  });
});

describe("Untyped date fields go through the app date formatter (#2142)", () => {
  it("formats date fields with no column definition or no declared type, and keeps a declared type", () => {
    // America/Los_Angeles is UTC-8 in December: 00:58Z on 8 Dec is 4:58 PM on 7 Dec.
    renderWithIntl(
      <ResourceDetail
        locale="en"
        timeZone="America/Los_Angeles"
        data={{
          tracking_number: "MX-2142-002",
          created_at: CREATED_AT,
          delivered_at: "2026-12-09T18:30:00Z",
          promised_delivery_date: PLANNED_DATE,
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

    // No column definition: a timestamp and a calendar date that keeps its day.
    expectOneBdi(field("created_at"), [/^Dec 7, 2026, 4:58\sPM$/]);
    expectOneBdi(field("promised_delivery_date"), [/^Dec 10, 2026$/]);
    // A column definition without a declared render type.
    expectOneBdi(field("delivered_at"), [/^Dec 9, 2026, 10:30\sAM$/]);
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
