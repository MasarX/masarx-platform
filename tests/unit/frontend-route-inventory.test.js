const fs = require("fs");
const path = require("path");

const repoRoot = path.resolve(__dirname, "../..");
const inventoryPath = path.join(repoRoot, "docs/frontend/ROUTE_INVENTORY.md");

describe("frontend route inventory doc", () => {
  test("includes the portal mapping hub route and observed journey counts", () => {
    const body = fs.readFileSync(inventoryPath, "utf8");

    expect(body).toContain("| Portal  | 37          |");
    expect(body).toContain("| **Total** | **76**    |");
    expect(body).toContain("| `/catalog/service-offerings` | `ServiceCatalogPage`");
    expect(body).toContain("| `/integrations/mappings` | `PortalMappingsPage` | `ui_list_resource_v1` (`mapping_config_directory`) | Y | Y | Y | Y |");
    expect(body).toContain("| Signed-in route load (console) | `console-signed-in-coverage.spec.ts`, `console-pickup-batch2.spec.ts` | 4/4 (`/`, `/operations/routes`, `/operations/pickups/waves`, `/operations/pickups/requests`) |");
    expect(body).toContain("| Signed-in route load (portal) | `portal-signed-in-coverage.spec.ts` | 1/1 (`/resources/shipments` as `sender_user`, populated and loaded empty) |");
  });
});
