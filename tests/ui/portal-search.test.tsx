import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import frame from "../../apps/portal/messages/areas/en/frame.json";
import kit from "../../apps/portal/messages/areas/en/kit.json";
import { PageLoading, loadingShape } from "../../apps/portal/app/_frame/page-loading";
import { Search } from "../../apps/portal/app/_frame/search";

const mockPush = jest.fn();
const mockList = jest.fn();
let mockPath = "/";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ listResource: mockList, commandRegistry: async () => ({ commands: [] }) }),
}));

const words = frame.palette;
const show = (node: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ portal: { frame, kit } }}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>
    </NextIntlClientProvider>
  );
const item = (id: string, label: string, href: string) => ({ id, label, href });
const search = (capabilities: string[]) => (
  <Search
    onClose={jest.fn()}
    menu={[{ id: "shipments", label: "Shipments", items: [item("shipments", "Shipments", "/resources/shipments"), item("track", "Track", "/tracking")] }]}
    searchOnly={[{ id: "more", label: "Shipments", items: [item("boxes", "Shipment boxes", "/resources/shipment_boxes")] }]}
    recents={["track"]}
    onRecordRecent={jest.fn()}
    capabilities={new Set(capabilities)}
    registry={null}
    basePath=""
  />
);
const type = (value: string) => fireEvent.change(screen.getByRole("combobox"), { target: { value } });

beforeEach(() => jest.clearAllMocks());

test("opens on what was used last and what can be started; pages outside the menu appear only when asked for", () => {
  show(search(["shipments.read", "shipments.create"]));
  expect(within(screen.getByRole("group", { name: words.recent })).getByRole("option", { name: /Track/ })).toHaveAttribute("aria-selected", "true");
  expect(within(screen.getByRole("group", { name: words.actions })).getByText("New shipment")).toBeInTheDocument();
  expect(screen.queryByText("Shipment boxes")).toBeNull();
  type("boxes");
  expect(screen.getByRole("option", { name: /Shipment boxes/ })).toBeInTheDocument();
});

test("finds a shipment by number and opens it with the keyboard", async () => {
  mockList.mockResolvedValue({ items: [{ id: "s-1", tracking_number: "NJD26000107", recipient_label: "Lina", status: "in_transit" }], total: 1 });
  show(search(["shipments.read"]));
  type("NJD26");
  const hit = await screen.findByRole("option", { name: /NJD26000107/ });
  expect(hit).toHaveTextContent(kit.status.in_transit);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith("/resources/shipments?id=s-1");
});

test("a failed lookup is said plainly, and nobody without shipments triggers one", async () => {
  mockList.mockRejectedValue(new Error("boom"));
  const { unmount } = show(search(["shipments.read"]));
  type("NJD26");
  expect(await screen.findByText(words.failed)).toBeInTheDocument();
  unmount();
  mockList.mockClear();
  show(search(["cod.read"]));
  type("NJD26");
  await waitFor(() => expect(screen.getByText(words.none)).toBeInTheDocument());
  expect(mockList).not.toHaveBeenCalled();
});

test.each([
  ["/", false, "home"],
  ["/tracking", false, "form"],
  ["/resources/shipments", false, "list"],
  ["/resources/shipments", true, "record"],
  ["/marketplace/requests/new", false, "form"],
  ["/marketplace/requests/7", false, "record"],
])("the outline of %s (record named: %s) is a %s", (path, hasId, shape) => {
  expect(loadingShape(path, hasId)).toBe(shape);
});

test("a page that is loading already says its name", () => {
  mockPath = "/labels";
  show(<PageLoading />);
  expect(screen.getByRole("status")).toHaveTextContent("Labels");
});
