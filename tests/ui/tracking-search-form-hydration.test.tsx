import * as React from "react";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ResourceTableClient } from "../../packages/ui/src/resource-table-client";
import { ServiceCatalogForm } from "../../packages/ui/src/service-catalog-form";
import { TrackingSearchForm } from "../../packages/ui/src/tracking-search-form";
import { renderWithIntl } from "./test-utils";

const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockRefresh = jest.fn();
const mockToast = jest.fn();
const mockCreateServiceLevel = jest.fn();
const mockCreateServiceOffering = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/tracking",
}));

jest.mock("@masarx/api", () => {
  const actual = jest.requireActual("@masarx/api");
  return {
    ...actual,
    createUiClient: () => ({
      createServiceLevel: mockCreateServiceLevel,
      createServiceOffering: mockCreateServiceOffering,
    }),
  };
});

jest.mock("../../packages/ui/src/use-toast", () => {
  const actual = jest.requireActual("../../packages/ui/src/use-toast");
  return {
    ...actual,
    useToast: () => ({ toast: mockToast }),
  };
});

jest.mock("../../packages/ui/src/resource-table", () => ({
  ResourceTable: () => <div data-testid="mock-resource-table" />,
}));

jest.mock("../../packages/ui/src/resource-bulk-actions", () => ({
  ResourceBulkActions: () => null,
}));

jest.mock("../../packages/ui/src/hooks/use-resource-query", () => ({
  useResourceQuery: () => ({
    data: {
      items: [
        { id: "1", name: "Alpha" },
        { id: "2", name: "Beta" },
      ],
      total: 100,
      total_is_estimate: false,
      limit: 25,
      offset: 0,
    },
    isFetching: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
  }),
  resourceQueryKey: () => ["resource", "orders"],
  useResourceListInvalidate: () => jest.fn(),
}));

async function hydrateFromSsr(
  element: React.ReactElement,
  mutateBeforeHydrate: (container: HTMLElement) => void
) {
  const container = document.createElement("div");
  container.innerHTML = renderToString(element);
  document.body.append(container);
  mutateBeforeHydrate(container);

  let root: Root | undefined;
  await act(async () => {
    root = hydrateRoot(container, element);
  });

  return {
    container,
    cleanup: async () => {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
  mockPush.mockReset();
  mockReplace.mockReset();
  mockRefresh.mockReset();
  mockToast.mockReset();
  mockCreateServiceLevel.mockReset();
  mockCreateServiceOffering.mockReset();
  mockCreateServiceLevel.mockResolvedValue({ ok: true, service_level_id: "level-2" });
  mockCreateServiceOffering.mockResolvedValue({ ok: true, service_offering_id: "offering-1" });
});

describe("TrackingSearchForm hydration and interactions", () => {
  it("preserves and submits input typed before React hydration without showing emptySearch alert", async () => {
    const user = userEvent.setup();
    const ui = (
      <TrackingSearchForm
        actionHref="/portal/tracking"
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    const { cleanup } = await hydrateFromSsr(ui, (container) => {
      const ssrInput = container.querySelector<HTMLInputElement>(
        '[data-testid="portal-tracking-input"]'
      );
      if (!ssrInput) throw new Error("Expected SSR tracking input");
      ssrInput.value = "  TRK-PRE-HYDRATE-001  ";
    });

    try {
      const input = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
      expect(input.value).toBe("  TRK-PRE-HYDRATE-001  ");

      await user.click(screen.getByTestId("portal-tracking-submit"));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(input).not.toHaveAttribute("aria-invalid", "true");
      expect(mockPush).toHaveBeenCalledWith(
        "/portal/tracking?tracking_number=TRK-PRE-HYDRATE-001"
      );
    } finally {
      await cleanup();
    }
  });

  it("preserves pre-hydration edits when SSR rendered an existing defaultValue", async () => {
    const user = userEvent.setup();
    const ui = (
      <TrackingSearchForm
        actionHref="/portal/tracking"
        defaultValue="TRK-INITIAL"
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    const { cleanup } = await hydrateFromSsr(ui, (container) => {
      const ssrInput = container.querySelector<HTMLInputElement>(
        '[data-testid="portal-tracking-input"]'
      );
      if (!ssrInput) throw new Error("Expected SSR tracking input");
      ssrInput.value = "TRK-UPDATED-PRE-HYDRATE";
    });

    try {
      const input = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
      expect(input.value).toBe("TRK-UPDATED-PRE-HYDRATE");

      await user.click(screen.getByTestId("portal-tracking-submit"));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockPush).toHaveBeenCalledWith(
        "/portal/tracking?tracking_number=TRK-UPDATED-PRE-HYDRATE"
      );
    } finally {
      await cleanup();
    }
  });

  it("validates empty submit with accessible alert and clears error on post-hydration typing", async () => {
    const user = userEvent.setup();
    renderWithIntl(
      <TrackingSearchForm
        actionHref="/portal/tracking"
        paramKey="tracking_number"
        emptySearchMessage="Enter a tracking number before searching."
        testIdPrefix="portal-tracking"
      />
    );

    const input = screen.getByTestId("portal-tracking-input");
    const submit = screen.getByTestId("portal-tracking-submit");

    await user.click(submit);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Enter a tracking number before searching.");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-describedby", alert.id);
    expect(mockPush).not.toHaveBeenCalled();

    await user.type(input, "TRK-POST-HYDRATE");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input).not.toHaveAttribute("aria-invalid", "true");

    await user.click(submit);
    expect(mockPush).toHaveBeenCalledWith(
      "/portal/tracking?tracking_number=TRK-POST-HYDRATE"
    );
  });

  it("clears input value and navigates back to actionHref when Clear is clicked", async () => {
    const user = userEvent.setup();
    renderWithIntl(
      <TrackingSearchForm
        actionHref="/portal/tracking"
        defaultValue="TRK-100"
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    const input = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
    expect(input.value).toBe("TRK-100");

    await user.click(screen.getByTestId("portal-tracking-clear"));

    expect(input.value).toBe("");
    expect(mockPush).toHaveBeenCalledWith("/portal/tracking");
  });

  it("syncs input value when defaultValue changes across client-side navigations", async () => {
    const user = userEvent.setup();
    const { rerender } = renderWithIntl(
      <TrackingSearchForm
        actionHref="/portal/tracking"
        defaultValue="TRK-A"
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    const input = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
    expect(input.value).toBe("TRK-A");

    await user.clear(input);
    await user.click(screen.getByTestId("portal-tracking-submit"));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    rerender(
      <TrackingSearchForm
        actionHref="/portal/tracking"
        defaultValue="TRK-B"
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    expect(input.value).toBe("TRK-B");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    rerender(
      <TrackingSearchForm
        actionHref="/portal/tracking"
        defaultValue={undefined}
        paramKey="tracking_number"
        testIdPrefix="portal-tracking"
      />
    );

    expect(input.value).toBe("");
  });
});

describe("Same-class SSR forms preserve pre-hydration input", () => {
  it("submits pre-hydration go-to-page input in ResourceTableClient pagination", async () => {
    const user = userEvent.setup();
    const replaceStateSpy = jest
      .spyOn(window.history, "replaceState")
      .mockImplementation(() => {});

    const ui = (
      <ResourceTableClient
        columns={[
          { key: "id", label: "ID" },
          { key: "name", label: "Name" },
        ]}
        items={[
          { id: "1", name: "Alpha" },
          { id: "2", name: "Beta" },
        ]}
        serverFetch={{
          resourceKey: "orders",
          baseHref: "/console/resources/orders",
          initialList: {
            items: [
              { id: "1", name: "Alpha" },
              { id: "2", name: "Beta" },
            ],
            total: 100,
            total_is_estimate: false,
          },
          initialLimit: 25,
          initialOffset: 0,
          initialSort: null,
          initialFilters: null,
          initialTotalIsEstimate: false,
          searchParams: {},
        }}
        testIdPrefix="orders"
      />
    );

    const { container, cleanup } = await hydrateFromSsr(ui, (ssrContainer) => {
      const pageInput = ssrContainer.querySelector<HTMLInputElement>('input[name="page"]');
      if (!pageInput) throw new Error("Expected SSR pagination go-to-page input");
      pageInput.value = "3";
    });

    try {
      const pageInput = container.querySelector<HTMLInputElement>('input[name="page"]');
      expect(pageInput?.value).toBe("3");

      const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!submitButton) throw new Error("Expected pagination go submit button");
      await user.click(submitButton);

      await waitFor(() => {
        expect(replaceStateSpy).toHaveBeenCalled();
        const lastUrl = String(replaceStateSpy.mock.calls.at(-1)?.[2] ?? "");
        expect(lastUrl).toContain("page=3");
        expect(lastUrl).toContain("offset=50");
      });
    } finally {
      replaceStateSpy.mockRestore();
      await cleanup();
    }
  });

  it("submits pre-hydration service level input in ServiceCatalogForm", async () => {
    const user = userEvent.setup();
    const ui = (
      <ServiceCatalogForm
        organizationId="org-1"
        capabilities={["agreements.write"]}
        capabilityWrite="agreements.write"
        levels={[{ id: "level-1", key: "standard", name: "Standard", isActive: true }]}
        offerings={[]}
        branches={[{ id: "branch-1", name: "Riyadh" }]}
        zones={[{ id: "zone-1", name: "North", branchId: "branch-1" }]}
      />
    );

    const { cleanup } = await hydrateFromSsr(ui, (ssrContainer) => {
      const levelNameInput = ssrContainer.querySelector<HTMLInputElement>(
        '[data-testid="service-catalog-level-name"]'
      );
      if (!levelNameInput) throw new Error("Expected SSR service level name input");
      levelNameInput.value = "Express";
    });

    try {
      const input = screen.getByTestId("service-catalog-level-name") as HTMLInputElement;
      expect(input.value).toBe("Express");

      await user.click(screen.getByTestId("service-catalog-level-submit"));

      await waitFor(() => {
        expect(mockCreateServiceLevel).toHaveBeenCalledWith({
          organizationId: "org-1",
          key: "express",
          name: "Express",
          description: null,
        });
      });
      expect(mockRefresh).toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("submits pre-hydration service offering inputs in ServiceCatalogForm", async () => {
    const user = userEvent.setup();
    const ui = (
      <ServiceCatalogForm
        organizationId="org-1"
        capabilities={["agreements.write"]}
        capabilityWrite="agreements.write"
        levels={[{ id: "level-1", key: "standard", name: "Standard", isActive: true }]}
        offerings={[]}
        branches={[{ id: "branch-1", name: "Riyadh" }]}
        zones={[{ id: "zone-1", name: "North", branchId: "branch-1" }]}
      />
    );

    const { cleanup } = await hydrateFromSsr(ui, (ssrContainer) => {
      const levelSelect = ssrContainer.querySelector<HTMLSelectElement>(
        '[data-testid="service-catalog-offering-level"]'
      );
      const branchSelect = ssrContainer.querySelector<HTMLSelectElement>(
        '[data-testid="service-catalog-offering-branch"]'
      );
      const nameInput = ssrContainer.querySelector<HTMLInputElement>(
        '[data-testid="service-catalog-offering-name"]'
      );
      if (!levelSelect || !branchSelect || !nameInput) {
        throw new Error("Expected SSR service offering controls");
      }
      levelSelect.value = "level-1";
      branchSelect.value = "branch-1";
      nameInput.value = "Riyadh Standard";
    });

    try {
      await user.click(screen.getByTestId("service-catalog-offering-submit"));

      await waitFor(() => {
        expect(mockCreateServiceOffering).toHaveBeenCalledWith({
          organizationId: "org-1",
          serviceLevelId: "level-1",
          branchId: "branch-1",
          zoneId: null,
          priority: 0,
          metadata: { display: { name: "Riyadh Standard" } },
        });
      });
      expect(mockRefresh).toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });
});
