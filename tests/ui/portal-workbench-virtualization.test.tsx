jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
  confirmBrowserExport: jest.fn(),
}));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { confirmBrowserExport, createUiClient } from "@masarx/api";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { Workbench, type Row } from "../../apps/portal/app/_kit/workbench";
import { messages } from "../../apps/portal/i18n/ar";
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

describe("Portal Workbench", () => {
  beforeEach(() => {
    mockedCreateUiClient.mockReturnValue({
      savedViews: jest.fn().mockResolvedValue({ views: [] }),
    });
  });

  it("blocks unconfirmed exports in Arabic and downloads only the selected rows on approval", async () => {
    const confirm = jest.mocked(confirmBrowserExport).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    const create = jest.fn((_blob: Blob | MediaSource) => "blob:csv");
    URL.createObjectURL = create;
    URL.revokeObjectURL = jest.fn();
    try {
      renderWithIntl(
        <PortalContextProvider value={portal}>
          <Workbench
            id="shipments"
            label="Shipments"
            source={{ rows: [{ id: "MX-1" }, { id: "MX-2" }] }}
            columns={[{ key: "id", label: "Tracking" }]}
            rowId={(row) => String(row.id)}
            title={(row) => String(row.id)}
            bulk={[]}
          />
        </PortalContextProvider>,
        { locale: "ar", messages },
      );
      fireEvent.click(await screen.findByRole("button", { name: "تصدير" }));
      expect(await screen.findByText("لم يكتمل التصدير. حاول مرة أخرى.")).toBeVisible();
      expect(create).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("checkbox", { name: "تحديد MX-1" }));
      const selection = screen.getByTestId("portal-list-shipments-selection-bar");
      fireEvent.click(within(selection).getByRole("button", { name: "تصدير" }));
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(confirm.mock.calls).toEqual([["table_visible_csv"], ["table_selected_csv"]]);
      const csv = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(create.mock.calls[0]![0] as Blob);
      });
      expect(csv).toContain("MX-1");
      expect(csv).not.toContain("MX-2");
    } finally {
      click.mockRestore();
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
    }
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
