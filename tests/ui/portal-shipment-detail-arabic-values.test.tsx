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

import { screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { ResourceDetail } from "../../packages/ui/src/resource-detail";
import { ResourceDetailEditable } from "../../packages/ui/src/resource-detail-editable";
import {
  extractLookupLabelMaps,
  formatResourceValue,
} from "../../packages/ui/src/resource-utils";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

const SHIPMENT_RESOURCE = {
  key: "shipments",
  label: "Shipments",
  label_ar: "الشحنات",
  relation: "public.shipments",
  id_column: "id",
  capability_read: "shipments.read",
  scope_columns: {
    tenant: "organization_id",
    client: "client_id",
    sender: "sender_id",
  },
  default_sort: { column: "created_at", direction: "desc" as const },
  columns: [
    { key: "tracking_number", label: "Tracking #" },
    { key: "service_type", label: "Service" },
    { key: "status", label: "Status" },
    { key: "service_level", label: "Service level" },
    { key: "payment_method", label: "Payment method" },
    { key: "delivery_option", label: "Delivery option" },
    { key: "current_location_type", label: "Current location type" },
    { key: "priority", label: "Priority" },
  ],
};

function createPortalClientMock(overrides?: Record<string, unknown>) {
  return {
    readRegistry: jest.fn().mockResolvedValue({
      resources: [SHIPMENT_RESOURCE],
    }),
    me: jest.fn().mockResolvedValue({
      user: { id: "user-sender-1961", user_type: "sender_user" },
      org: { id: "org-1961" },
      locale: "ar-SA",
      timezone: "UTC",
      access_scope: { scope_type: "sender", scope_id: "sender-1961" },
      capabilities: ["shipments.read"],
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({
      items: [
        {
          id: "shp-1961-1",
          tracking_number: "MX-1961-001",
          status: "delivered",
          service_type: "delivery",
          promised_delivery_date: "2026-12-10",
        },
        {
          id: "shp-1961-2",
          tracking_number: "MX-1961-002",
          status: "pending_dispatch",
          service_type: "pickup",
          promised_delivery_date: "2026-12-11",
        },
        {
          id: "shp-1961-3",
          tracking_number: "MX-1961-003",
          status: "pickup_failed",
          service_type: "return_to_origin",
          promised_delivery_date: "2026-12-12",
        },
        {
          id: "shp-1961-4",
          tracking_number: "MX-1961-004",
          status: "return_to_origin",
          service_type: "swap",
          promised_delivery_date: "2026-12-13",
        },
      ],
      total: 4,
      offset: 0,
      total_is_estimate: false,
    }),
    getResource: jest.fn().mockResolvedValue({
      id: "shp-1961-1",
      tracking_number: "MX-1961-001",
      service_type: "delivery",
      status: "delivered",
      service_level: "express",
      payment_method: "cod",
      delivery_option: "branch_pickup",
      current_location_type: "warehouse",
      priority: "high",
    }),
    getShipmentTimeline: jest.fn().mockResolvedValue({
      shipment_id: "shp-1961-1",
      timeline_events: [],
    }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
    ...(overrides ?? {}),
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

describe("Portal shipment detail and list localized enum values (#1961)", () => {
  it.each(["ar", "ar-SA"] as const)(
    "translates shipment type, status, and related enum values in Portal detail and list under %s without leaking raw English codes",
    async (locale) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
      mockedCreateUiServerClient.mockReturnValue(
        createPortalClientMock({
          // Simulate server returning English-only lookup rows without label_ar.
          listLookupValues: jest.fn().mockResolvedValue([
            { value: "delivered", label: "Delivered" },
            { value: "pending_dispatch", label: "Pending Dispatch" },
            { value: "pickup_failed", label: "Pickup Failed" },
            { value: "return_to_origin", label: "Return to Origin" },
          ]),
        })
      );

      const node = await PortalShipmentListPage({
        appBasePath: "/portal",
        searchParams: { id: "shp-1961-1", detail_layout: "full" },
        testIdPrefix: "portal-resource",
      });

      renderWithIntl(node, { locale: "ar", messages: arMessages });

      // Portal list rows translate canonical statuses including pending_dispatch, pickup_failed, return_to_origin.
      expect(within(screen.getByTestId("portal-resource-row-0")).getByText("تم التسليم")).toBeVisible();
      expect(within(screen.getByTestId("portal-resource-row-1")).getByText("بانتظار الإرسال")).toBeVisible();
      expect(within(screen.getByTestId("portal-resource-row-2")).getByText("فشل الاستلام")).toBeVisible();
      expect(within(screen.getByTestId("portal-resource-row-3")).getByText("إرجاع إلى المصدر")).toBeVisible();

      // Portal detail fields translate every shipment enum value in Arabic with zero raw English leakage.
      const detail = screen.getByTestId("portal-resource-detail");
      const expectedDetailValues: Record<string, string> = {
        service_type: "توصيل",
        status: "تم التسليم",
        service_level: "سريع",
        payment_method: "الدفع عند الاستلام",
        delivery_option: "استلام من الفرع",
        current_location_type: "المستودع",
        priority: "مرتفع",
      };

      for (const [fieldKey, expectedText] of Object.entries(expectedDetailValues)) {
        const dd = detail.querySelector(`[data-field-key="${fieldKey}"] dd`);
        expect(dd).not.toBeNull();
        expect(dd!.textContent).toContain(expectedText);
        expect(dd!.textContent).not.toMatch(/[A-Za-z]/);
      }

      expect(within(detail).queryByText(/^delivery$/i)).not.toBeInTheDocument();
      expect(within(detail).queryByText(/^delivered$/i)).not.toBeInTheDocument();
    }
  );

  it("renders clean translated labels in English for Portal shipment detail and list", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    mockedCreateUiServerClient.mockReturnValue(createPortalClientMock());

    const node = await PortalShipmentListPage({
      appBasePath: "/portal",
      searchParams: { id: "shp-1961-1", detail_layout: "full" },
      testIdPrefix: "portal-resource",
    });

    renderWithIntl(node, { locale: "en", messages: enMessages });

    expect(within(screen.getByTestId("portal-resource-row-0")).getByText("Delivered")).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-row-1")).getByText("Pending dispatch")).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-row-2")).getByText("Pickup failed")).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-row-3")).getByText("Return to origin")).toBeVisible();

    const detail = screen.getByTestId("portal-resource-detail");
    expect(detail.querySelector('[data-field-key="service_type"] dd')?.textContent).toContain("Delivery");
    expect(detail.querySelector('[data-field-key="status"] dd')?.textContent).toContain("Delivered");
    expect(detail.querySelector('[data-field-key="service_level"] dd')?.textContent).toContain("Express");
    expect(detail.querySelector('[data-field-key="payment_method"] dd')?.textContent).toContain("Cash on delivery");
    expect(detail.querySelector('[data-field-key="delivery_option"] dd')?.textContent).toContain("Branch pickup");
    expect(detail.querySelector('[data-field-key="current_location_type"] dd')?.textContent).toContain("Warehouse");
    expect(detail.querySelector('[data-field-key="priority"] dd')?.textContent).toContain("High");
  });

  it("prefers server-supplied localized lookup metadata over catalog defaults when provided", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    mockedCreateUiServerClient.mockReturnValue(
      createPortalClientMock({
        listLookupValues: jest.fn().mockResolvedValue([
          {
            value: "delivered",
            label: "Delivered",
            metadata: { label_ar: "تم التسليم المعتمد" },
          },
          {
            value: "pending_dispatch",
            label: "بانتظار الإرسال المخصص",
          },
        ]),
      })
    );

    const node = await PortalShipmentListPage({
      appBasePath: "/portal",
      searchParams: { id: "shp-1961-1", detail_layout: "full" },
      testIdPrefix: "portal-resource",
    });

    renderWithIntl(node, { locale: "ar", messages: arMessages });

    expect(within(screen.getByTestId("portal-resource-row-0")).getByText("تم التسليم المعتمد")).toBeVisible();
    expect(within(screen.getByTestId("portal-resource-row-1")).getByText("بانتظار الإرسال المخصص")).toBeVisible();

    const detail = screen.getByTestId("portal-resource-detail");
    expect(detail.querySelector('[data-field-key="status"] dd')?.textContent).toContain(
      "تم التسليم المعتمد"
    );

    // Server-supplied English label takes precedence in English.
    expect(
      formatResourceValue("delivered", {
        renderType: "lookup",
        fieldKey: "status",
        locale: "en",
        formatOptions: {
          lookup_category: "shipment_status",
          lookup_labels: { delivered: "Delivered (Verified)" },
        },
      })
    ).toBe("Delivered (Verified)");
  });

  it("covers all canonical shipment statuses and shipment types in Arabic and English via shared catalog", () => {
    const canonicalStatuses: Array<[string, string, string]> = [
      ["pending", "Pending", "قيد الانتظار"],
      ["created", "Created", "تم الإنشاء"],
      ["pending_dispatch", "Pending dispatch", "بانتظار الإرسال"],
      ["pickup_requested", "Pickup requested", "تم طلب الاستلام"],
      ["pickup_scheduled", "Pickup scheduled", "الاستلام مجدول"],
      ["in_transit", "In transit", "قيد النقل"],
      ["out_for_delivery", "Out for delivery", "خارج للتسليم"],
      ["delivered", "Delivered", "تم التسليم"],
      ["delivery_failed", "Delivery failed", "تعذّر التسليم"],
      ["pickup_failed", "Pickup failed", "فشل الاستلام"],
      ["return_to_origin", "Return to origin", "إرجاع إلى المصدر"],
      ["cancelled", "Cancelled", "ملغاة"],
    ];

    for (const [code, expectedEn, expectedAr] of canonicalStatuses) {
      expect(formatResourceValue(code, { fieldKey: "status", locale: "en" })).toBe(expectedEn);
      expect(formatResourceValue(code, { fieldKey: "status", locale: "ar" })).toBe(expectedAr);
      expect(formatResourceValue(code, { fieldKey: "status", locale: "ar-SA" })).toBe(expectedAr);
    }

    const serviceTypes: Array<[string, string, string]> = [
      ["delivery", "Delivery", "توصيل"],
      ["pickup", "Pickup", "استلام"],
      ["return", "Return", "إرجاع"],
      ["swap", "Swap", "استبدال"],
      ["cod", "Cash on delivery", "الدفع عند الاستلام"],
      ["inter_hub", "Inter-hub transfer", "نقل بين المراكز"],
      ["return_to_origin", "Return to origin", "إرجاع إلى المصدر"],
    ];

    for (const [code, expectedEn, expectedAr] of serviceTypes) {
      expect(formatResourceValue(code, { fieldKey: "service_type", locale: "en" })).toBe(expectedEn);
      expect(formatResourceValue(code, { fieldKey: "service_type", locale: "ar" })).toBe(expectedAr);
    }

    // Non-shipment generic status "completed" stays "Completed"/"مكتمل", while explicit shipment_status keeps "Delivered"/"تم التسليم".
    expect(formatResourceValue("completed", { fieldKey: "status", locale: "en" })).toBe("Completed");
    expect(formatResourceValue("completed", { fieldKey: "status", locale: "ar" })).toBe("مكتمل");
    expect(
      formatResourceValue("completed", {
        fieldKey: "status",
        locale: "ar",
        formatOptions: { lookup_category: "shipment_status" },
      })
    ).toBe("تم التسليم");

    // Non-catalog status tokens remain untouched.
    expect(formatResourceValue("ready", { fieldKey: "status", locale: "en" })).toBe("ready");
    expect(formatResourceValue("active", { fieldKey: "status", locale: "en" })).toBe("active");
  });

  it("localizes enum values in sibling ResourceDetail and ResourceDetailEditable views in Arabic", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";

    const { getByTestId } = renderWithIntl(
      <>
        <ResourceDetail
          locale="ar"
          data={{
            service_type: "delivery",
            status: "return_to_origin",
          }}
          columns={[
            { key: "service_type", label: "Service" },
            { key: "status", label: "Status" },
          ]}
          testIdPrefix="sibling-detail"
        />
        <ResourceDetailEditable
          locale="ar"
          data={{
            service_type: "pickup",
            status: "pending_dispatch",
          }}
          columns={[
            {
              key: "service_type",
              label: "Service",
              editOptions: [{ value: "pickup", label: "Pickup" }],
            },
            {
              key: "status",
              label: "Status",
              editOptions: [{ value: "pending_dispatch", label: "Pending Dispatch" }],
            },
          ]}
          onUpdate={jest.fn().mockResolvedValue(undefined)}
          testIdPrefix="sibling-editable"
        />
      </>,
      { locale: "ar", messages: arMessages }
    );

    const detail = getByTestId("sibling-detail-detail");
    expect(detail.querySelector('[data-field-key="service_type"] dd')?.textContent).toContain("توصيل");
    expect(detail.querySelector('[data-field-key="status"] dd')?.textContent).toContain("إرجاع إلى المصدر");

    const editable = getByTestId("sibling-editable-detail-editable");
    expect(editable.textContent).toContain("استلام");
    expect(editable.textContent).toContain("بانتظار الإرسال");
    expect(editable.textContent).not.toContain("Pending Dispatch");

    // extractLookupLabelMaps ignores prototype keys and extracts Arabic metadata cleanly.
    const maps = extractLookupLabelMaps([
      { value: "__proto__", label: "Bad" },
      { value: "delivered", label: "Delivered", metadata: { label_ar: "تم التسليم الموثق" } },
      { value: "pickup_failed", label: "فشل الاستلام المباشر" },
    ]);
    expect(Object.prototype.hasOwnProperty.call(maps.lookupLabels, "__proto__")).toBe(false);
    expect(maps.lookupLabels.delivered).toBe("Delivered");
    expect(maps.lookupLabelsAr.delivered).toBe("تم التسليم الموثق");
    expect(maps.lookupLabelsAr.pickup_failed).toBe("فشل الاستلام المباشر");
  });
});
