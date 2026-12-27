jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

import { screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { Workbench, type Row } from "../../apps/portal/app/_kit/workbench";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiClient = createUiClient as unknown as jest.Mock;

const portal = {
  basePath: "/portal",
  timeZone: "UTC",
  userId: "user-1",
  organization: { id: "org-1", name: "Synthetic" },
  scopeType: "client",
  scopeId: "client-1",
  capabilities: [],
};

describe("Portal Workbench virtualization", () => {
  beforeEach(() => {
    mockedCreateUiClient.mockReturnValue({
      savedViews: jest.fn().mockResolvedValue({ views: [] }),
    });
  });

  it("keeps a synthetic 10k-row list bounded to the viewport", async () => {
    const rows: Row[] = Array.from({ length: 10_000 }, (_, index) => ({
      id: `shipment-${index}`,
      tracking_number: `MX-${index}`,
      status: index % 2 ? "pending" : "delivered",
    }));

    renderWithIntl(
      <PortalContextProvider value={portal}>
        <Workbench
          id="virtualization-regression"
          label="Shipments"
          source={{ rows }}
          columns={[
            { key: "tracking_number", label: "Tracking" },
            { key: "status", label: "Status" },
          ]}
          rowId={(row) => String(row.id)}
          title={(row) => String(row.tracking_number)}
        />
      </PortalContextProvider>,
    );

    await waitFor(() => {
      const renderedRows = screen.getAllByRole("row");
      expect(renderedRows.length).toBeGreaterThan(1);
      expect(renderedRows.length).toBeLessThan(100);
    });
    expect(screen.getByText("MX-0")).toBeVisible();
    expect(screen.queryByText("MX-9999")).not.toBeInTheDocument();
  });
});
