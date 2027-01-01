import { expect, test, type Page } from "@playwright/test";
import { expectSignedIn } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { gotoEnsuringSignedIn } from "./utils/session";
import { createAuthedSupabaseClient } from "./utils/supabase";

async function openAudit(page: Page, role: "client_admin" | "sender_user") {
  const user = await provisionGeneratedIdentity(role, { label: "audit" });
  await gotoEnsuringSignedIn({
    page,
    url: `${getPortalBasePath()}/audit`,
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
  for (const rpc of [
    "ui_portal_client_audit_v1",
    "ui_export_portal_client_audit_v1",
  ]) {
    const { data, error } = await client.rpc(rpc);
    expect(error?.code, rpc).toBe("42501");
    expect(data, rpc).toBeNull();
  }
});
