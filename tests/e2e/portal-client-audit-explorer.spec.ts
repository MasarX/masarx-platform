import { expect, test, type Page } from "@playwright/test";
import { expectSignedIn } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import {
  openGeneratedFixtureDatabase,
  provisionGeneratedIdentity,
} from "./utils/generated-identity";
import { gotoEnsuringSignedIn } from "./utils/session";
import { createAuthedSupabaseClient } from "./utils/supabase";

async function openAudit(
  page: Page,
  role: "client_admin" | "sender_user",
  query = "",
) {
  const user = await provisionGeneratedIdentity(role, { label: "audit" });
  await gotoEnsuringSignedIn({
    page,
    url: `${getPortalBasePath()}/audit${query}`,
    authTestId: "portal-auth-required",
    ...user,
  });
  await expectSignedIn(page, user.email, user.scope_type);
  return { user, explorer: page.getByTestId("portal-audit-explorer") };
}

const nightly = { tag: "@nightly-phases" };
const formats = [/export csv|تصدير csv/i, /export jsonl|تصدير jsonl/i];

test("Client admin audit filters", nightly, async ({ page }) => {
  const { explorer } = await openAudit(page, "client_admin");
  const name = /audit explorer|مستكشف التدقيق/i;
  await expect(explorer.getByRole("heading", { name })).toBeVisible();
  const search = explorer.locator('input[name="q"]');
  await search.fill(" shipment ");
  await explorer.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("q")?.trim() === "shipment",
  );
  await expect(search).toHaveValue("shipment");
  for (const name of formats) {
    const button = explorer.getByRole("button", { name });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
  }
});

test("Sender audit denial", nightly, async ({ page }) => {
  const { user, explorer } = await openAudit(page, "sender_user");
  await expect(explorer.getByRole("alert")).toBeVisible();
  for (const name of formats)
    await expect(explorer.getByRole("button", { name })).toBeDisabled();
  const client = await createAuthedSupabaseClient(user);
  for (const [rpc, params] of [
    ["ui_portal_client_audit_v1", {}],
    ["ui_export_portal_client_audit_v1", {}],
    ["ui_create_portal_audit_export_v1", { p_filters: {}, p_format: "csv" }],
    ["ui_get_portal_audit_export_v1", { p_id: user.userId }],
  ] as const) {
    const { data, error } = await client.rpc(rpc, params);
    expect(error?.code, rpc).toBe("42501");
    expect(data, rpc).toBeNull();
  }
});

test(
  "client export queues applied filters and refuses an expired download",
  nightly,
  async ({ page }) => {
    const fixture = openGeneratedFixtureDatabase({
      label: "portal-audit-export",
    });
    try {
      const { user, explorer } = await openAudit(
        page,
        "client_admin",
        "?q=shipment",
      );
      // Expire only this synthetic job before forwarding the real retrieval request.
      await page.route("**/api/audit/export?id=*", async (route) => {
        const id = new URL(route.request().url()).searchParams.get("id");
        const result = await fixture.pool.query(
          "UPDATE public.audit_export_jobs SET expires_at = now() WHERE id = $1 AND requested_by = $2 AND client_id = $3 AND organization_id = $4 RETURNING filters_snapshot, format",
          [id, user.userId, user.clientId, user.organizationId],
        );
        expect(result.rows).toEqual([
          { filters_snapshot: { q: "shipment" }, format: "jsonl" },
        ]);
        await route.continue();
      });
      const button = explorer.getByRole("button", {
        name: /export jsonl|تصدير jsonl/i,
      });
      await button.click();
      await expect(explorer.getByRole("status")).toHaveText(
        /queued|قائمة الانتظار/i,
      );
      await expect(explorer.getByRole("alert")).toHaveText(
        /expired|انتهت صلاحية/i,
      );
      await expect(button).toBeEnabled();
    } finally {
      await fixture.pool.end();
    }
  },
);
