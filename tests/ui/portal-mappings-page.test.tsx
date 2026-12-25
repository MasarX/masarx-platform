jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

import { screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import {
  mappingName,
  PortalMappingsPage,
} from "../../apps/portal/app/integrations/mappings/mappings-page";
import { renderPortal } from "./portal-test-utils";

const listResource = jest.fn();
const params = { artifact: "webhook_inbound", resource: "shipments" };
const link = (name: string) => screen.getByRole("link", { name });

describe("PortalMappingsPage", () => {
  beforeEach(() => {
    listResource.mockResolvedValue({ items: [], total: 0 });
    (createUiClient as jest.Mock).mockReturnValue({ listResource });
  });

  test("lists saved connections and carries the starting point to a new one", async () => {
    await renderPortal(<PortalMappingsPage searchParams={params} />, {
      capabilities: ["mappings.read", "mappings.write"],
    });

    expect(screen.getByTestId("portal-mappings-ready")).toBeInTheDocument();
    expect(link("Setup")).toHaveAttribute(
      "href",
      "/portal/onboarding/readiness",
    );
    expect(link("New connection")).toHaveAttribute(
      "href",
      "/portal/integrations/mappings/new?artifact=webhook_inbound&resource=shipments",
    );
    expect(link("Past connections")).toHaveAttribute(
      "href",
      "/portal/resources/mapping_operation_reports",
    );
    await waitFor(() =>
      expect(listResource.mock.calls[0]?.[0]).toBe("mapping_config_directory"),
    );
    expect(await screen.findByText("No connections yet.")).toBeInTheDocument();
  });

  test("says so in Arabic when the account may not see the list, and asks the server nothing", async () => {
    listResource.mockClear();
    await renderPortal(<PortalMappingsPage searchParams={{}} />, {
      locale: "ar",
    });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "ربط الحقول",
    );
    expect(
      screen.getByText(/لا يتيح لك دورك عرض عمليات الربط المحفوظة/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "ربط جديد" }),
    ).not.toBeInTheDocument();
    expect(listResource).not.toHaveBeenCalled();
  });

  test("names a connection without showing ids", () => {
    const id = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
    expect(
      mappingName({
        mapping_key: `tabular_import::shipments::daily-sheet::${id}`,
      }),
    ).toBe("Daily sheet");
    expect(
      mappingName({
        mapping_key: `integration_plugin:${id}:source`,
        mapping_config: { label: "Orders" },
      }),
    ).toBe("Orders");
    expect(
      mappingName({ mapping_key: `integration_plugin:${id}:source` }),
    ).toBe("");
  });
});
