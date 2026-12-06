// #1114: Console /marketplace/cod-reconciliation formats COD minor-unit amounts
// and the pagination page number with the active UI Intl locale while preserving
// exact bigint minor-unit precision.
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));

import { cleanup, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as consoleArRaw from "../../apps/console/messages/ar.json";
import { CodReconciliationPage } from "../../packages/ui/src/cod-reconciliation-page";
import * as codReconciliationValues from "../../packages/ui/src/cod-reconciliation-values";
import { renderWithIntl } from "./test-utils";

const { formatCodMinor } = codReconciliationValues;

type MessagesImport = Record<string, unknown> | { default: Record<string, unknown> };
const arMessages = {
  ...unwrapMessagesImport(arRaw as MessagesImport),
  ...unwrapMessagesImport(consoleArRaw as MessagesImport),
};

const registryResource = {
  key: "cod_reconciliation",
  relation: "api.cod_reconciliation",
  id_column: "id",
  capability_read: "shipments.read",
  select: [
    "id",
    "order_reference",
    "tracking_number",
    "original_cod_amount",
    "original_cod_currency",
    "payment_collection_present",
    "payment_collection",
  ],
  filters: ["id", "client_id", "sender_id", "tracking_number"].map((key) => ({
    key,
    column: key,
    op: key === "tracking_number" ? "ilike" : "eq",
  })),
};

const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

function mockClient(items: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  const ui = {
    readRegistry: jest.fn().mockResolvedValue({ resources: [registryResource] }),
    me: jest.fn().mockResolvedValue({ capabilities: ["shipments.read"] }),
    settingsPreview: jest.fn().mockResolvedValue({
      value: { allowed_sizes: [3, 4, 10], default_page_size: 4, max_page_size: 10 },
    }),
    listResource: jest.fn().mockResolvedValue({
      resource: "cod_reconciliation",
      items,
      total: items.length,
      limit: 4,
      offset: 0,
      total_strategy: "exact",
      total_is_estimate: false,
      ...overrides,
    }),
  };
  (createUiServerClient as jest.Mock).mockReturnValue(ui);
  return ui;
}

function makeRow(id: string, payment: Record<string, unknown>) {
  return {
    id,
    order_reference: `ORDER-${id}`,
    tracking_number: `TRACK-${id}`,
    original_cod_amount: 0,
    original_cod_currency: "USD",
    payment_collection_present: true,
    payment_collection: payment,
  };
}

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
  if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
});

// Expected values are hand-written literals, never built with the helpers under test.
describe("formatCodMinor locale formatting and exact minor-unit precision", () => {
  test("formats English positive, negative, zero, fractional, 3-decimal, 0-decimal and MAX_SAFE_INTEGER amounts", () => {
    expect(formatCodMinor(10025n, "SAR", "en")).toBe("100.25 SAR");
    expect(formatCodMinor(-1050n, "SAR", "en")).toBe("-10.50 SAR");
    expect(formatCodMinor(0n, "SAR", "en")).toBe("0.00 SAR");
    expect(formatCodMinor(123n, "KWD", "en")).toBe("0.123 KWD");
    expect(formatCodMinor(-123n, "KWD", "en")).toBe("-0.123 KWD");
    expect(formatCodMinor(100n, "JPY", "en")).toBe("100 JPY");
    expect(formatCodMinor(-100n, "JPY", "en")).toBe("-100 JPY");
    expect(formatCodMinor(9007199254740991n, "SAR", "en")).toBe("90071992547409.91 SAR");
    expect(formatCodMinor(-9007199254740991n, "SAR", "en")).toBe("-90071992547409.91 SAR");
    expect(formatCodMinor(9007199254740991n, "KWD", "en")).toBe("9007199254740.991 KWD");
    expect(formatCodMinor(9007199254740991n, "JPY", "en")).toBe("9007199254740991 JPY");
  });

  test.each(["ar-SA", "ar-EG", "ar-u-nu-arab"])(
    "formats %s with Arabic-Indic digits, Arabic decimal separator and exact MAX_SAFE_INTEGER precision",
    (locale) => {
      expect(formatCodMinor(10025n, "SAR", locale)).toBe("١٠٠٫٢٥ SAR");
      expect(formatCodMinor(-1050n, "SAR", locale)).toBe("\u061C-١٠٫٥٠ SAR");
      expect(formatCodMinor(0n, "SAR", locale)).toBe("٠٫٠٠ SAR");
      expect(formatCodMinor(123n, "KWD", locale)).toBe("٠٫١٢٣ KWD");
      expect(formatCodMinor(-123n, "KWD", locale)).toBe("\u061C-٠٫١٢٣ KWD");
      expect(formatCodMinor(100n, "JPY", locale)).toBe("١٠٠ JPY");
      expect(formatCodMinor(-100n, "JPY", locale)).toBe("\u061C-١٠٠ JPY");
      expect(formatCodMinor(9007199254740991n, "SAR", locale)).toBe("٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩١ SAR");
      expect(formatCodMinor(-9007199254740991n, "SAR", locale)).toBe("\u061C-٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩١ SAR");
      expect(formatCodMinor(9007199254740991n, "KWD", locale)).toBe("٩٠٠٧١٩٩٢٥٤٧٤٠٫٩٩١ KWD");
      expect(formatCodMinor(9007199254740991n, "JPY", locale)).toBe("٩٠٠٧١٩٩٢٥٤٧٤٠٩٩١ JPY");
    },
  );

  test("follows bare ar Intl locale formatting for positive and negative amounts", () => {
    expect(formatCodMinor(10025n, "SAR", "ar")).toBe("100.25 SAR");
    expect(formatCodMinor(-1050n, "SAR", "ar")).toBe("\u200E-10.50 SAR");
  });

  test("defaults to the configured UI locale when locale is omitted or blank and returns null for missing inputs", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar-SA";
    expect(formatCodMinor(10025n, "SAR")).toBe("١٠٠٫٢٥ SAR");
    expect(formatCodMinor(10025n, "SAR", "   ")).toBe("١٠٠٫٢٥ SAR");

    process.env.NEXT_PUBLIC_LOCALE = "en";
    expect(formatCodMinor(10025n, "SAR")).toBe("100.25 SAR");

    expect(formatCodMinor(null, "SAR", "ar-SA")).toBeNull();
    expect(formatCodMinor(10025n, null, "ar-SA")).toBeNull();
    expect(formatCodMinor(10025n, "", "ar-SA")).toBeNull();
  });
});

describe("CodReconciliationPage locale rendering", () => {
  const sampleItems = [
    makeRow("sar-over", {
      expected_amount: "100.25",
      collected_amount: "110.75",
      variance_amount: "-10.50",
      currency: "SAR",
      outcome: "collected",
    }),
    makeRow("kwd", {
      expected_amount: "0.123",
      collected_amount: "0.120",
      variance_amount: "0.003",
      currency: "KWD",
      outcome: "collected",
    }),
    makeRow("jpy", {
      expected_amount: 100,
      collected_amount: 80,
      variance_amount: 20,
      currency: "JPY",
      outcome: "collected",
    }),
    makeRow("large-usd", {
      expected_amount: "90071992547409.91",
      collected_amount: "90071992547409.90",
      variance_amount: "0.01",
      currency: "USD",
      outcome: "collected",
    }),
  ];

  test("renders English amounts and pagination page label", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    mockClient(sampleItems.slice(0, 3), { total: 9, limit: 3, offset: 3 });
    renderWithIntl(
      await CodReconciliationPage({
        appBasePath: "/console",
        searchParams: { page: "2", limit: "3" },
      }),
      { locale: "en" },
    );

    const table = screen.getByRole("table", { name: "Order-level COD collection snapshots" });
    expect(within(table).getByText("100.25 SAR").tagName).toBe("BDI");
    expect(within(table).getByText("110.75 SAR").tagName).toBe("BDI");
    expect(within(table).getByText("-10.50 SAR").tagName).toBe("BDI");
    expect(within(table).getByText("0.123 KWD").tagName).toBe("BDI");
    expect(within(table).getByText("100 JPY").tagName).toBe("BDI");

    const nav = screen.getByRole("navigation", { name: "COD pages" });
    expect(within(nav).getByText("Page 2")).toBeInTheDocument();
  });

  test("passes active Arabic locale to formatCodMinor, isolates amounts in <bdi>, and localizes pagination digits", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar-SA";
    mockClient(sampleItems, { total: 12, limit: 4, offset: 4 });

    const formatSpy = jest.spyOn(codReconciliationValues, "formatCodMinor");
    try {
      renderWithIntl(
        await CodReconciliationPage({
          appBasePath: "/console",
          searchParams: { page: "2", limit: "4" },
        }),
        { locale: "ar-SA", messages: arMessages },
      );

      expect(formatSpy).toHaveBeenCalledWith(10025n, "SAR", "ar-SA");
      expect(formatSpy).toHaveBeenCalledWith(-1050n, "SAR", "ar-SA");
      expect(formatSpy).toHaveBeenCalledWith(123n, "KWD", "ar-SA");
      expect(formatSpy).toHaveBeenCalledWith(100n, "JPY", "ar-SA");
      expect(formatSpy).toHaveBeenCalledWith(9007199254740991n, "USD", "ar-SA");
      expect(formatSpy).toHaveBeenCalledWith(9007199254740990n, "USD", "ar-SA");
    } finally {
      formatSpy.mockRestore();
    }

    const summarySection = screen.getByRole("heading", { name: "الصفوف المعروضة" }).closest("section");
    expect(summarySection).not.toBeNull();
    const summary = within(summarySection!);
    expect(summary.getAllByText("SAR")[0]?.tagName).toBe("BDI");
    expect(summary.getByText("١٠٠٫٢٥ SAR").tagName).toBe("BDI");
    expect(summary.getByText("\u061C-١٠٫٥٠ SAR").tagName).toBe("BDI");
    expect(summary.getByText("٠٫١٢٣ KWD").tagName).toBe("BDI");
    expect(summary.getByText("١٠٠ JPY").tagName).toBe("BDI");
    expect(summary.getByText("٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩١ USD").tagName).toBe("BDI");
    expect(summary.getByText("٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩٠ USD").tagName).toBe("BDI");

    const table = screen.getByRole("table", { name: "لقطات تحصيل الدفع عند الاستلام لكل طلب" });
    expect(within(table).getByText("١٠٠٫٢٥ SAR").tagName).toBe("BDI");
    expect(within(table).getByText("١١٠٫٧٥ SAR").tagName).toBe("BDI");
    expect(within(table).getByText("\u061C-١٠٫٥٠ SAR").tagName).toBe("BDI");
    expect(within(table).getByText("٠٫١٢٣ KWD").tagName).toBe("BDI");
    expect(within(table).getByText("١٠٠ JPY").tagName).toBe("BDI");
    expect(within(table).getByText("٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩١ USD").tagName).toBe("BDI");
    expect(within(table).getByText("٩٠٠٧١٩٩٢٥٤٧٤٠٩٫٩٠ USD").tagName).toBe("BDI");
    expect(within(table).queryByText("100.25 SAR")).toBeNull();
    expect(within(table).queryByText("-10.50 SAR")).toBeNull();
    expect(within(table).queryByText("0.123 KWD")).toBeNull();
    expect(within(table).queryByText("90071992547409.91 USD")).toBeNull();

    const nav = screen.getByRole("navigation", { name: "صفحات الدفع عند الاستلام" });
    expect(within(nav).getByText("الصفحة ٢")).toBeInTheDocument();
    expect(within(nav).queryByText("الصفحة 2")).toBeNull();

    const nextLink = within(nav).getByRole("link", { name: "الصفحة التالية" });
    const nextUrl = new URL(nextLink.getAttribute("href")!, "https://example.invalid");
    expect(nextUrl.searchParams.get("page")).toBe("3");
  });
});
