import { render, screen } from "@testing-library/react";
import arMessages from "../../packages/config/messages/ar.json";
import { ResourceFilterBuilder } from "../../packages/ui/src/resource-filter-builder";
import { ResourceFilterChips } from "../../packages/ui/src/resource-filter-chips";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(() => ({
    listResource: jest.fn(),
    filterOperators: jest.fn().mockResolvedValue([]),
  })),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// The shipments `identifier` filter as the replayed registry stores it:
// no `label` and no `label_ar` (202605061330 seeds it without either).
const identifierFilter = {
  key: "identifier",
  column: "id",
  op: "eq",
  resolver: "shipment_identifier",
};

function renderChip(
  filters: Parameters<typeof ResourceFilterChips>[0]["filters"],
  key: string,
  locale: string
) {
  return render(
    <ResourceFilterChips
      filters={filters}
      appliedFilters={[{ key, value: "MX-0001", source: "query" }]}
      searchParams={{ [key]: "MX-0001" }}
      actionHref="/portal/tracking"
      locale={locale}
    />
  );
}

test("Arabic identifier chip shows the reviewed Arabic label, not English", () => {
  renderChip([identifierFilter], "identifier", "ar");
  expect(screen.getByText("المعرّف")).toBeInTheDocument();
  expect(screen.queryByText("Identifier")).toBeNull();
});

test("English identifier chip keeps the English label", () => {
  renderChip([identifierFilter], "identifier", "en");
  expect(screen.getByText("Identifier")).toBeInTheDocument();
  expect(screen.queryByText("المعرّف")).toBeNull();
});

test("an explicit Arabic filter label still wins in Arabic", () => {
  renderChip(
    [{ ...identifierFilter, label: "Identifier", label_ar: "معرّف الشحنة المراجَع" }],
    "identifier",
    "ar"
  );
  expect(screen.getByText("معرّف الشحنة المراجَع")).toBeInTheDocument();
});

test("an English-only filter label falls back to the Arabic catalog, never the raw key", () => {
  renderChip(
    [{ key: "tracking_number", column: "tracking_number", op: "ilike", label: "Tracking number" }],
    "tracking_number",
    "ar"
  );
  expect(screen.getByText("رقم التتبع")).toBeInTheDocument();
  expect(screen.queryByText("Tracking number")).toBeNull();
  expect(screen.queryByText("tracking_number")).toBeNull();
});

test("the filter builder field list uses the same Arabic label as the chip", () => {
  renderWithIntl(
    <ResourceFilterBuilder
      filters={[identifierFilter]}
      searchParams={{}}
      actionHref="/portal/tracking"
      limit={25}
    />,
    { locale: "ar", messages: arMessages }
  );
  expect(screen.getByRole("option", { name: "المعرّف" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "Identifier" })).toBeNull();
});
