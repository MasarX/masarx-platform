import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { AppShell } from "../../packages/ui/src/app-shell";
import { ResourceDetailPanel } from "../../packages/ui/src/resource-detail-panel";
import { ResourceTable } from "../../packages/ui/src/resource-table";
import { renderWithIntl } from "./test-utils";

jest.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

test("app shell meets basic accessibility expectations", async () => {
  const { container } = render(
    <AppShell appName="Console">
      <div>Dashboard</div>
    </AppShell>
  );

  const results = await axe(container);
  expect(results).toHaveNoViolations();
});

test("resource table meets basic accessibility expectations", async () => {
  const { container } = renderWithIntl(
    <ResourceTable
      columns={[
        { key: "id", label: "ID" },
        { key: "name", label: "Name" },
      ]}
      items={[
        { id: "1", name: "Alpha" },
        { id: "2", name: "Bravo" },
      ]}
      idKey="id"
    />
  );

  const results = await axe(container);
  expect(results).toHaveNoViolations();
});

test("resource table view controls with count badges and properties panel meet a11y expectations", async () => {
  const { container } = renderWithIntl(
    <ResourceTable
      columns={[
        { key: "id", label: "ID" },
        { key: "name", label: "Name" },
        { key: "status", label: "Status" },
      ]}
      items={[{ id: "1", name: "Alpha", status: "Ready" }]}
      idKey="id"
      viewState={{
        resourceKey: "shipments",
        activeViewId: "v1",
        views: [
          { id: "v1", label: "Default", columns: { order: ["id", "name", "status"], hidden: ["status"] } },
          { id: "v2", label: "All", columns: { order: ["id", "name", "status"], hidden: [] } },
        ],
      }}
    />
  );

  fireEvent.click(screen.getByRole("button", { name: "Properties 2/3" }));
  expect(screen.getByRole("button", { name: "Views 2" })).toBeInTheDocument();

  const results = await axe(container);
  expect(results).toHaveNoViolations();
});

test("resource detail panel inside main landmark meets a11y expectations", async () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query) =>
    ({
      matches: true,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) satisfies MediaQueryList;
  try {
    const { container } = render(
      <main>
        <ResourceDetailPanel open title="Shipment detail">
          <div>Detail body</div>
        </ResourceDetailPanel>
      </main>
    );

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
