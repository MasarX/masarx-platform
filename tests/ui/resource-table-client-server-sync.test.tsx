import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { UiResourceList } from "@masarx/api";
import {
  ResourceTableClient,
  type ServerFetchConfig,
} from "../../packages/ui/src/resource-table-client";
import { renderWithIntl } from "./test-utils";

// Issue #1661: a server render after an outside URL change (a tracking search
// submitted with router.push, a link) must reach the table's query state.

const mockListResource = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/tracking",
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ listResource: mockListResource }),
}));

jest.mock("../../packages/ui/src/resource-table", () => ({
  ResourceTable: (props: {
    items: Array<{ id: string }>;
    onServerNavigate?: (href: string) => void;
  }) => (
    <div>
      <ul data-testid="rows">
        {props.items.map((item) => <li key={item.id}>{item.id}</li>)}
      </ul>
      <button type="button" onClick={() => props.onServerNavigate?.("?limit=25&offset=25")}>
        next page
      </button>
    </div>
  ),
}));

function list(ids: string[], offset = 0): UiResourceList {
  return {
    items: ids.map((id) => ({ id })),
    total: 50,
    total_is_estimate: false,
    limit: 25,
    offset,
  } as unknown as UiResourceList;
}

function serverFetch(overrides: Partial<ServerFetchConfig>): ServerFetchConfig {
  return {
    resourceKey: "shipment_tracking",
    baseHref: "/portal/tracking",
    initialList: list([]),
    initialLimit: 25,
    initialOffset: 0,
    initialSort: null,
    initialFilters: null,
    initialTotalIsEstimate: false,
    searchParams: {},
    ...overrides,
  };
}

function renderTable(config: ServerFetchConfig) {
  const ui = (next: ServerFetchConfig) => (
    <ResourceTableClient
      columns={[{ key: "id", label: "ID" }]}
      items={(next.initialList?.items ?? []) as Array<{ id: string }>}
      idKey="id"
      resourceKey={next.resourceKey}
      serverFetch={next}
    />
  );
  const view = renderWithIntl(ui(config));
  return { rerender: (next: ServerFetchConfig) => view.rerender(ui(next)) };
}

function rowIds() {
  return Array.from(screen.getByTestId("rows").querySelectorAll("li")).map((li) => li.textContent);
}

beforeEach(() => {
  mockListResource.mockReset();
  jest.spyOn(window.history, "replaceState").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test("a second search in the same view shows the new server result, not the first one", () => {
  // First search: a reference that is not the sender's, so the server list is empty.
  const view = renderTable(serverFetch({
    initialFilters: { reference: "REF-FOREIGN-0001" },
    initialList: list([]),
  }));
  expect(rowIds()).toEqual([]);

  // Second search in the same view: router.push re-renders the page with new filters and rows.
  view.rerender(serverFetch({
    initialFilters: { reference: "REF-OWN-0002" },
    initialList: list(["shipment-own-0002"]),
  }));

  expect(rowIds()).toEqual(["shipment-own-0002"]);
  // The server already loaded the new rows; the table must not refetch or keep the empty result.
  expect(mockListResource).not.toHaveBeenCalled();
});

test("an outside page and sort change shows the server page for the new URL", () => {
  const view = renderTable(serverFetch({ initialList: list(["shipment-1"]) }));
  expect(rowIds()).toEqual(["shipment-1"]);

  view.rerender(serverFetch({
    initialOffset: 25,
    initialSort: { key: "created_at", direction: "desc" },
    initialList: list(["shipment-26"], 25),
  }));

  expect(rowIds()).toEqual(["shipment-26"]);
  expect(mockListResource).not.toHaveBeenCalled();
});

test("a server render for the first URL after client paging returns to that page", async () => {
  mockListResource.mockResolvedValue(list(["shipment-26"], 25));
  const view = renderTable(serverFetch({ initialList: list(["shipment-1"]) }));

  // The table's own paging fetches client-side and only replaces the URL.
  fireEvent.click(screen.getByRole("button", { name: "next page" }));
  await waitFor(() => expect(rowIds()).toEqual(["shipment-26"]));
  expect(mockListResource).toHaveBeenCalledTimes(1);

  // A link back to the first page re-renders the server page with the same parameters.
  act(() => view.rerender(serverFetch({ initialList: list(["shipment-1"]) })));

  expect(rowIds()).toEqual(["shipment-1"]);
  expect(mockListResource).toHaveBeenCalledTimes(1);
});
