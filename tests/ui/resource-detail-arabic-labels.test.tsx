jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/resources/shipments",
}));

import { within } from "@testing-library/react";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { ResourceDetail } from "../../packages/ui/src/resource-detail";
import { ResourceDetailEditable } from "../../packages/ui/src/resource-detail-editable";
import { resolveColumns } from "../../packages/ui/src/resource-page-utils";
import {
  resolveColumnLabel,
  resolveColumnLabelByKey,
  type ResourceColumn,
} from "../../packages/ui/src/table/columns";
import { renderWithIntl } from "./test-utils";

const SHIPMENT_COLUMNS = [
  { key: "tracking_number", label: "Tracking #" },
  { key: "client_reference_number", label: "Client ref" },
  { key: "carrier_reference_number", label: "Carrier ref" },
  { key: "client_id", label: "Client" },
  { key: "sender_id", label: "Sender" },
  { key: "recipient_id", label: "Recipient" },
  { key: "destination_address_id", label: "Destination address" },
  { key: "origin_address_id", label: "Origin address" },
  { key: "service_type", label: "Service" },
  { key: "status", label: "Status" },
  { key: "box_count", label: "Boxes" },
  { key: "cod_amount", label: "COD" },
  { key: "cod_currency", label: "COD currency" },
  { key: "promised_delivery_date", label: "Promised" },
  { key: "special_instructions", label: "Instructions" },
];

const SHIPMENT_DATA: Record<string, unknown> = {
  id: "ship-1889-1",
  organization_id: "org-1889-1",
  client_id: "client-1889-1",
  sender_id: "sender-1889-1",
  recipient_id: "recipient-1889-1",
  destination_address_id: "addr-dest-1889-1",
  origin_address_id: "addr-orig-1889-1",
  tracking_number: "MSX-1889-001",
  client_reference_number: "ORD-1889",
  carrier_reference_number: "CAR-1889",
  service_type: "delivery",
  status: "out_for_delivery",
  box_count: 2,
  cod_amount: 125,
  cod_currency: "SAR",
  promised_delivery_date: "2026-12-09",
  special_instructions: "Call on arrival",
  created_at: "2026-12-05T10:00:00Z",
  updated_at: "2026-12-05T11:00:00Z",
};

const EXPECTED_ARABIC_LABELS: Record<string, string> = {
  id: "المعرّف",
  organization_id: "معرّف المؤسسة",
  client_id: "العميل",
  sender_id: "المرسل",
  recipient_id: "المستلم",
  destination_address_id: "عنوان الوجهة",
  origin_address_id: "عنوان المصدر",
  tracking_number: "رقم التتبع",
  client_reference_number: "مرجع العميل",
  carrier_reference_number: "مرجع الناقل",
  service_type: "الخدمة",
  status: "الحالة",
  box_count: "الصناديق",
  cod_amount: "الدفع عند الاستلام",
  cod_currency: "عملة الدفع عند الاستلام",
  promised_delivery_date: "الموعد الموعود",
  special_instructions: "التعليمات",
  created_at: "تاريخ الإنشاء",
  updated_at: "تاريخ التحديث",
};

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
});

afterEach(() => {
  if (previousLocale === undefined) {
    delete process.env.NEXT_PUBLIC_LOCALE;
  } else {
    process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  }
});

describe("ResourceDetail Arabic field labels (#1889)", () => {
  test("renders hand-written Arabic <dt> labels with zero English leaks for shipment and metadata fields", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";

    const { getByTestId } = renderWithIntl(
      <ResourceDetail
        data={SHIPMENT_DATA}
        columns={SHIPMENT_COLUMNS}
        testIdPrefix="portal-resource"
      />,
      { locale: "ar", messages: arMessages }
    );

    const detail = getByTestId("portal-resource-detail");
    const fieldTerms = Array.from(detail.querySelectorAll("dt"));
    expect(fieldTerms).toHaveLength(Object.keys(SHIPMENT_DATA).length);

    for (const [fieldKey, expectedLabel] of Object.entries(EXPECTED_ARABIC_LABELS)) {
      const fieldWrapper = detail.querySelector(`[data-field-key="${fieldKey}"]`);
      expect(fieldWrapper).not.toBeNull();
      const dt = fieldWrapper!.querySelector("dt");
      expect(dt).not.toBeNull();
      expect(dt!.textContent).toBe(expectedLabel);
    }

    for (const dt of fieldTerms) {
      const text = dt.textContent ?? "";
      expect(text).toMatch(/[\u0600-\u06FF]/);
      expect(text).not.toMatch(/[A-Za-z]/);
    }

    expect(within(detail).getByText("عام")).toBeInTheDocument();
  });

  test("prefers explicit column label_ar over catalog and English labels in Arabic", () => {
    const { getByTestId } = renderWithIntl(
      <ResourceDetail
        locale="ar"
        data={{
          status: "in_transit",
          sender_id: "sender-1889-1",
        }}
        columns={[
          { key: "status", label: "Status", label_ar: "الحالة الحالية للشحنة" },
          { key: "sender_id", label: "Sender" },
        ]}
        testIdPrefix="override-resource"
      />,
      { locale: "ar", messages: arMessages }
    );

    const detail = getByTestId("override-resource-detail");
    expect(
      detail.querySelector('[data-field-key="status"] dt')?.textContent
    ).toBe("الحالة الحالية للشحنة");
    expect(
      detail.querySelector('[data-field-key="sender_id"] dt')?.textContent
    ).toBe("المرسل");
  });

  test("preserves English column labels when locale is en", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";

    const { getByTestId } = renderWithIntl(
      <ResourceDetail
        locale="en"
        data={{
          id: "ship-1889-1",
          sender_id: "sender-1889-1",
          destination_address_id: "addr-dest-1889-1",
          cod_currency: "SAR",
          created_at: "2026-12-05T10:00:00Z",
        }}
        columns={SHIPMENT_COLUMNS}
        testIdPrefix="english-resource"
      />,
      { locale: "en", messages: enMessages }
    );

    const detail = getByTestId("english-resource-detail");
    expect(detail.querySelector('[data-field-key="id"] dt')?.textContent).toBe("ID");
    expect(detail.querySelector('[data-field-key="sender_id"] dt')?.textContent).toBe("Sender");
    expect(
      detail.querySelector('[data-field-key="destination_address_id"] dt')?.textContent
    ).toBe("Destination address");
    expect(
      detail.querySelector('[data-field-key="cod_currency"] dt')?.textContent
    ).toBe("COD currency");
    expect(
      detail.querySelector('[data-field-key="created_at"] dt')?.textContent
    ).toBe("Created At");
  });

  test("localizes sibling editable detail, table column helpers, and list-only columns in Arabic", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";

    const { getByTestId } = renderWithIntl(
      <ResourceDetailEditable
        locale="ar"
        data={{
          id: "ship-1889-1",
          sender_id: "sender-1889-1",
          cod_currency: "SAR",
          created_at: "2026-12-05T10:00:00Z",
        }}
        columns={[
          { key: "sender_id", label: "Sender" },
          { key: "cod_currency", label: "COD currency" },
        ]}
        onUpdate={jest.fn().mockResolvedValue(undefined)}
        testIdPrefix="editable-ar"
      />,
      { locale: "ar", messages: arMessages }
    );

    const editable = getByTestId("editable-ar-detail-editable");
    const editableTerms = Array.from(editable.querySelectorAll("dt")).map(
      (node) => node.textContent
    );
    expect(editableTerms).toEqual(
      expect.arrayContaining(["المعرّف", "المرسل", "عملة الدفع عند الاستلام", "تاريخ الإنشاء"])
    );

    const columnsByKey = new Map<string, ResourceColumn>([
      ["sender_id", { key: "sender_id", label: "Sender" }],
      ["status", { key: "status", label: "Status", label_ar: "الحالة المخصصة" }],
    ]);
    expect(resolveColumnLabel({ key: "destination_address_id", label: "Destination address" }, "ar")).toBe(
      "عنوان الوجهة"
    );
    expect(resolveColumnLabelByKey(columnsByKey, "sender_id", "ar")).toBe("المرسل");
    expect(resolveColumnLabelByKey(columnsByKey, "status", "ar")).toBe("الحالة المخصصة");
    expect(resolveColumnLabelByKey(columnsByKey, "organization_id", "ar")).toBe("معرّف المؤسسة");

    const resolvedListOnly = resolveColumns(
      {
        key: "shipments",
        relation: "shipments",
        column_labels: { created_at: "Created At" },
        column_labels_ar: { created_at: "تاريخ الإنشاء المسجل" },
        columns: [{ key: "status", label: "Status", label_ar: "الحالة" }],
      },
      {
        resource: "shipments",
        keys: ["status", "created_at"],
        items: [],
        limit: 25,
        offset: 0,
      },
      "ar"
    );
    expect(resolvedListOnly.find((column) => column.key === "created_at")?.label).toBe(
      "تاريخ الإنشاء المسجل"
    );
  });
});
