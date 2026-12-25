import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { expectSignedIn, signInWithPassword } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { runWithRuntimeErrors } from "./utils/runtime-errors";
import {
  fetchUserContext,
  flattenNavigationSections,
  normalizeNavHref,
} from "./utils/role-matrix";
import { createWorkflowTemplateDraftViaUi } from "./utils/workflow-studio";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

async function resolvePortalWorkflowStudioTarget(basePath: string) {
  const prioritized = [
    ...demoContext.users.filter((user) => user.user_type === "client_admin"),
    ...demoContext.users.filter((user) => user.scope_type === "client"),
    ...demoContext.users.filter((user) => user.scope_type === "tenant"),
    ...demoContext.users.filter((user) => user.scope_type === "platform"),
  ].filter(
    (user, index, list) =>
      list.findIndex((entry) => entry.email === user.email) === index
  );

  for (const user of prioritized) {
    const context = await fetchUserContext({
      app: "portal",
      email: user.email,
      password: demoContext.password ?? "",
    });
    const templatesItem = flattenNavigationSections(
      Array.isArray(context.navigation.sections) ? context.navigation.sections : []
    ).find(({ item }) => {
      const href = String(item.href ?? "").trim().toLowerCase();
      if (!href || item.disabled_reason) return false;
      return href.includes("/workflows/templates");
    });
    if (!templatesItem?.item?.href) continue;
    return {
      user,
      templatesRoute: normalizeNavHref(templatesItem.item.href, basePath),
    };
  }

  return null;
}

test.describe("portal workflow studio smoke", () => {
  test.skip(!demoContext.available && !strict, demoContext.reason ?? "Demo accounts missing.");

  test.beforeAll(() => {
    if (!demoContext.available && strict) {
      throw new Error(demoContext.reason ?? "Demo accounts missing.");
    }
  });

  test("loads workflow studio and operation library", async ({ page }) => {
    test.slow();
    if (!demoContext.available) {
      test.skip(true, demoContext.reason ?? "Demo accounts missing.");
    }

    const basePath = getPortalBasePath();
    const target = await resolvePortalWorkflowStudioTarget(basePath);
    if (!target) {
      if (strict) throw new Error("No portal demo user available for workflow studio smoke.");
      test.skip(true, "No portal demo user available for workflow studio smoke.");
    }
    const { user, templatesRoute } = target;

    await runWithRuntimeErrors(page, { label: "portal-workflow-studio" }, async () => {
      await page.goto(basePath || "/", { waitUntil: "domcontentloaded" });

      const authGate = page.locator('[data-testid="portal-auth-required"]');
      if (await authGate.isVisible()) {
        await signInWithPassword(page, user.email, demoContext.password || "");
      }
      await expectSignedIn(page, user.email, user.scope_type);

      await page.goto(templatesRoute, {
        waitUntil: "domcontentloaded",
        timeout: 120_000,
      });

      await expect(
        page.locator(
          '[data-testid="portal-workflow-templates-ready"], [data-testid="portal-workflow-templates-error"], [data-testid="portal-auth-required"], [data-testid="portal-not-found"], [data-testid="portal-resource-blocked"]'
        )
      ).toBeVisible();

      const templatesReady = page.locator(
        '[data-testid="portal-workflow-templates-ready"]'
      );
      if (!(await templatesReady.isVisible())) {
        await expect(
          page.locator(
            '[data-testid="portal-workflow-templates-error"], [data-testid="portal-not-found"], [data-testid="portal-resource-blocked"]'
          ).first()
        ).toBeVisible();
        return;
      }

      const templatesPropertiesButton = page.getByRole("button", {
        name: /Properties/i,
      });
      if (await templatesPropertiesButton.isVisible()) {
        await templatesPropertiesButton.click({ timeout: 20_000 });
        const columnsSearch = page.getByTestId("table-columns-search");
        await expect(columnsSearch).toBeVisible({ timeout: 20_000 });

        await templatesPropertiesButton.click({ timeout: 20_000 });
        if (await columnsSearch.isVisible()) {
          await page.keyboard.press("Escape");
        }
      }

      const { templateId } = await createWorkflowTemplateDraftViaUi({
        page,
        basePath,
        testIdPrefix: "portal",
      });
      expect(templateId, "workflow template id should exist").toBeTruthy();

      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"]'
        )
      ).toBeVisible();

      await expect(
        page.locator('[data-testid="portal-workflow-template-studio-ready"]')
      ).toBeVisible();

      await expect(
        page.locator('[data-testid="portal-workflow-template-studio-steps-ready"]')
      ).toBeVisible({ timeout: 20_000 });

      const flowTab = page.locator(
        '[data-testid="portal-workflow-template-studio-steps-tab-flow"]'
      );
      if (await flowTab.isVisible()) {
        await flowTab.click({ timeout: 20_000 });
      }

      const flow = page.getByTestId("portal-workflow-template-studio-steps-flow");
      const list = page.getByTestId("portal-workflow-template-studio-steps-list");
      await expect(list).toBeVisible({ timeout: 20_000 });

      // A new workflow is empty, so the first step comes from the same button as every other.
      const cards = page.locator('[data-testid^="portal-workflow-template-studio-steps-flow-step-card-"]');
      const before = await cards.count();
      await page.getByTestId("portal-workflow-template-studio-steps-list-add").click({ timeout: 20_000 });
      const library = page.getByTestId("portal-workflow-template-studio-steps-list-add-dialog");
      await expect(library.getByRole("listitem").first()).toBeVisible({ timeout: 20_000 });
      await library.getByRole("listitem").first().getByRole("button").click({ timeout: 20_000 });
      await expect(library).toBeHidden({ timeout: 30_000 });
      await expect(flow).toBeVisible({ timeout: 20_000 });
      await expect(cards).toHaveCount(before + 1, { timeout: 20_000 });

      // A change to a step is still there after a reload.
      await cards.first().click({ timeout: 20_000 });
      const panel = page.getByTestId("portal-workflow-template-studio-steps-list-panel");
      const enabled = panel.getByRole("checkbox").first();
      await expect(enabled).toBeChecked({ timeout: 20_000 });
      await enabled.setChecked(false);
      await panel.getByTestId("portal-workflow-template-studio-steps-list-save").click({ timeout: 20_000 });
      await expect(panel.getByTestId("portal-workflow-template-studio-steps-list-save")).toBeDisabled({ timeout: 20_000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(cards.first()).toBeVisible({ timeout: 60_000 });
      await cards.first().click({ timeout: 20_000 });
      await expect(panel.getByRole("checkbox").first()).not.toBeChecked({ timeout: 20_000 });

      // The top of the flow opens what starts the workflow.
      await page.getByTestId("portal-workflow-template-studio-steps-flow-starts").click({ timeout: 20_000 });
      await expect(page.getByTestId("portal-workflow-template-studio-triggers-ready")).toBeVisible({ timeout: 20_000 });
      await page.getByTestId("portal-workflow-template-studio-triggers-schedules-new").click({ timeout: 20_000 });
      const editor = page.getByTestId("portal-workflow-template-studio-triggers-schedules-editor-modal");
      await expect(editor).toBeVisible({ timeout: 20_000 });
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden({ timeout: 20_000 });
    });
  });
});
