import * as React from "react";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderPortal } from "./portal-test-utils";

const collectLabels = jest.fn();

jest.mock("../../apps/portal/app/labels/_parts/label-files", () => ({
  collectLabels: (...args: unknown[]) => collectLabels(...args),
}));

jest.mock("../../apps/portal/app/labels/_parts/shipment-names", () => ({
  useLoadedShipment: () => () => null,
  useShipment: () => null,
}));

jest.mock("../../apps/portal/app/_kit/client", () => {
  const actual = jest.requireActual("../../apps/portal/app/_kit/client");
  return {
    ...actual,
    Workbench: ({ panel }: { panel: (row: Record<string, unknown>) => React.ReactNode }) => (
      <div>{panel({ id: "label-1", shipment_id: "ship-1", barcode: "MX-1" })}</div>
    ),
  };
});

import { LabelList } from "../../apps/portal/app/labels/_parts/label-list";

test("Portal LabelList print tab severs window.opener before navigating to the label blob", async () => {
  const popup = {
    opener: window,
    closed: false,
    document: { title: "" },
    location: { href: "" },
    close: jest.fn(),
  };
  const openSpy = jest.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = jest.fn(() => "blob:https://portal.example/label-1");
  URL.revokeObjectURL = jest.fn();
  collectLabels.mockResolvedValueOnce({
    file: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
    count: 1,
    failed: 0,
  });

  try {
    const view = await renderPortal(<LabelList show="ready" />, {
      capabilities: ["labels.read", "labels.download"],
    });
    const printButton = view.getByRole("button", { name: /print/i });
    fireEvent.click(printButton);

    await waitFor(() => expect(popup.location.href).toBe("blob:https://portal.example/label-1"));
    expect(openSpy).toHaveBeenCalledWith("", "_blank");
    expect(popup.opener).toBeNull();
  } finally {
    openSpy.mockRestore();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});
