import { expect, test } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { assertNoAppErrorReload } from "./utils/error-guards";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { fetchLookupValueStrings } from "./utils/lookup";
import { gotoEnsuringSignedIn } from "./utils/session";

test("Console renders settlement statuses from the lookup", async ({ page }) => {
  // The operator's own organization holds one open settlement batch for the list to render.
  const user = await provisionGeneratedIdentity("ops_admin", {
    label: "settlement-status",
    seed: async (pool, { organizationId }) => {
      await pool.query(
        `INSERT INTO public.settlement_batches (organization_id, kind, scope_type, subject_type, subject_id, status)
         VALUES ($1::uuid, 'billing', 'marketplace_contract', 'marketplace_contract', gen_random_uuid(), 'open')`,
        [organizationId],
      );
      return {};
    },
  });
  const statuses = await fetchLookupValueStrings("settlement_status");
  const normalize = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, "_");
  const validStatuses = new Set(statuses.map(normalize));
  expect(validStatuses.size).toBeGreaterThan(0);
  await gotoEnsuringSignedIn({
    page,
    url: `${getConsoleBasePath()}/marketplace/settlements`,
    authTestId: "console-auth-required",
    email: user.email,
    password: user.password,
  });
  const ready = page.getByTestId("console-marketplace-settlements-ready");
  await expect(ready).toBeVisible();
  const cells = ready.locator('td[data-column-key="status"]');
  await expect(cells.first()).toBeVisible();
  await expect(cells.first()).toHaveText(/^open$/i);
  for (const label of await cells.allTextContents()) {
    expect(validStatuses).toContain(normalize(label));
  }
  await assertNoAppErrorReload(page);
});
