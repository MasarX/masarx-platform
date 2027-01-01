import { test, expect } from "@playwright/test";
import { loadDemoContext, pickConsoleUser } from "./utils/demo-accounts";
import { getConsoleBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { ensureSignedIn } from "./utils/session";
import { fetchUserContext } from "./utils/role-matrix";
import { fetchResourceSampleId } from "./utils/core-resource";
import { createAuthedSupabaseClient, signOutSupabaseClient } from "./utils/supabase";
import { assertNavigationPerformance } from "./utils/performance";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

function enforceDemoContext(scopeLabel: string, users: Array<{ email: string }>) {
  if (!demoContext.available) {
    if (strict) {
      throw new Error(`Demo accounts missing for ${scopeLabel}: ${demoContext.reason}`);
    }
    return;
  }
  if (users.length === 0 && strict) {
    throw new Error(`No demo users available for ${scopeLabel}.`);
  }
}

test.describe("console security flows", () => {
  test.skip(!demoContext.available && !strict, demoContext.reason ?? "Demo accounts missing.");

  const consoleUsers = demoContext.users.filter((user) =>
    ["platform", "tenant"].includes(user.scope_type ?? "")
  );

  test.beforeAll(() => enforceDemoContext("console", consoleUsers));

  test("console audit logs and token rotation detail flows", async ({ page }) => {
    const user = pickConsoleUser(demoContext);
    test.skip(!user, "No console demo user available.");
    const consoleBasePath = getConsoleBasePath();

    await ensureSignedIn({
      page,
      basePath: consoleBasePath,
      authTestId: "console-auth-required",
      email: user.email,
      password: demoContext.password ?? "",
      scopeType: user.scope_type ?? null,
    });

    const context = await fetchUserContext({
      app: "console",
      email: user.email,
      password: demoContext.password ?? "",
    });
    const resources = Array.isArray(context.readRegistry?.resources)
      ? context.readRegistry?.resources
      : [];
    const auditResource = resources.find((entry) => entry?.key === "audit_table_changes") ?? null;
    const tokenResource = resources.find((entry) => entry?.key === "token_rotation_requests") ?? null;

    expect(auditResource?.read_scope_types).toContain(user.scope_type);
    const auditPath = `${consoleBasePath}/security/audit-logs`;
    await page.goto(auditPath, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("console-audit-logs-ready")).toBeVisible();
    await assertNavigationPerformance(page);
    const lang = await page.locator("html").getAttribute("lang");
    await expect(page.locator("html")).toHaveAttribute("dir", /^ar(-|$)/i.test(lang ?? "") ? "rtl" : "ltr");

    const client = await createAuthedSupabaseClient({ email: user.email, password: demoContext.password ?? "" });
    try {
      const api = client.schema("api");
      const { data, error } = await api.rpc("ui_list_audit_changes_v1", { p_limit: 1 });
      expect(error).toBeNull();
      const sample = data?.items?.[0];
      expect(sample?.id).toBeTruthy();
      const filters = {
        id: "root", type: "group", op: "and", rules: [
          { id: "table", type: "rule", key: "table_name", op: "eq", value: sample.table_name },
          { id: "ops", type: "group", op: "or", rules: [
            { id: "op", type: "rule", key: "op", op: "eq", value: sample.op },
          ] },
        ],
      };
      const query = new URLSearchParams({ id: sample.id, filters: JSON.stringify(filters) });
      await page.goto(`${auditPath}?${query}`, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("console-audit-logs-ready")).toBeVisible();
      await expect(page.getByTestId("console-audit-logs-detail")).toContainText(sample.table_name);
      await assertNavigationPerformance(page);
    } finally {
      await signOutSupabaseClient(client);
    }

    await page.goto(`${consoleBasePath}/security/token-rotation`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await expect(
      page.locator(
        '[data-testid="console-token-rotation-ready"], [data-testid="console-token-rotation-error"], [data-testid="console-auth-required"]'
      )
    ).toBeVisible();
    await assertNavigationPerformance(page);

    if (tokenResource) {
      const tokenSample = await fetchResourceSampleId({
        resourceKey: "token_rotation_requests",
        idColumn: tokenResource.id_column ?? null,
        email: user.email,
        password: demoContext.password ?? "",
      });
      if (tokenSample.id) {
      await page.goto(
        `${consoleBasePath}/security/token-rotation?id=${encodeURIComponent(tokenSample.id)}`,
        { waitUntil: "domcontentloaded", timeout: 60_000 }
      );
      await expect(
          page.locator(
          '[data-testid="console-token-rotation-ready"], [data-testid="console-token-rotation-error"], [data-testid="console-auth-required"]'
        )
      ).toBeVisible();
      await assertNavigationPerformance(page);
      await expect(
        page.locator('[data-testid="console-token-rotation-detail"]')
      ).toBeVisible();
      }
    }
  });
});
