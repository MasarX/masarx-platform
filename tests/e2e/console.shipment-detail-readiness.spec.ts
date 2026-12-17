import { expect, test } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { fetchResourceSampleRow } from "./utils/core-resource";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { fetchLookupValueStrings } from "./utils/lookup";
import { gotoEnsuringSignedIn } from "./utils/session";

test("Console renders the selected shipment and its supporting detail sections", async ({ page }) => {
  // The operator's own organization holds the one shipment the detail view opens.
  const user = await provisionGeneratedIdentity("ops_admin", {
    label: "shipment-detail-readiness",
    seed: async (pool, { organizationId, clientId }) => {
      const { createShipment } = await import("../integration/helpers/tenant-utils.js");
      return { shipment: await createShipment(pool, { organizationId, clientId }) };
    },
  });
  const [sample, statuses] = await Promise.all([
    fetchResourceSampleRow({ resourceKey: "shipments", email: user.email, password: user.password }),
    fetchLookupValueStrings("shipment_status"),
  ]);
  const id = sample.item?.id;
  if (typeof id !== "string" || !id) throw new Error("The Console test account requires a visible shipment.");
  expect(statuses).toContain(sample.item?.status);
  await gotoEnsuringSignedIn({
    page,
    url: `${getConsoleBasePath()}/resources/shipments?${new URLSearchParams({ id, detail_open: "1" })}`,
    authTestId: "console-auth-required",
    email: user.email,
    password: user.password,
  });
  await expect(page.getByTestId("console-resource-ready")).toBeVisible();
  await expect(page.getByTestId("console-resource-shipment-timeline")).toBeVisible();
  await expect(page.getByTestId("console-resource-shipment-pod-assets")).toBeVisible();
  await assertNoAppErrorReload(page);
});
