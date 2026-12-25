import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { signInWithPassword } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import {
  captureFullPageIfEnabled,
  focusWithTab,
  resolveEvidencePath,
} from "./utils/evidence";

const demoContext = loadDemoContext();

test.describe("portal workflow studio screenshots", () => {
  test("captures workflow templates and studio pages", async ({ page }) => {
    test.setTimeout(300_000);
    const evidenceGroup = "ui-workflow-studio";
    const evidencePath = (...segments: string[]) =>
      resolveEvidencePath(evidenceGroup, ...segments);
    const basePath = getPortalBasePath();
    await page.goto(basePath || "/", { waitUntil: "domcontentloaded" });

    const missingEnv = page.locator('[data-testid="portal-missing-env"]');
    if (await missingEnv.isVisible()) {
      await captureFullPageIfEnabled(page, evidencePath, "portal-missing-env.png");
      return;
    }

    const authGate = page.locator('[data-testid="portal-auth-required"]');
    const user = demoContext.users.find((entry) => entry.scope_type === "client");
    if (user && demoContext.password && (await authGate.isVisible())) {
      await signInWithPassword(page, user.email, demoContext.password);
    }

    await page.goto(`${basePath}/workflows/templates`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator(
        '[data-testid="portal-workflow-templates-ready"], [data-testid="portal-workflow-templates-error"], [data-testid="portal-auth-required"]'
      )
    ).toBeVisible();

    await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-templates.png");

    const templatesReady = page.locator('[data-testid="portal-workflow-templates-ready"]');
    if (await templatesReady.isVisible()) {
      await page.getByRole("button", { name: "Columns", exact: true }).click({ timeout: 20_000 });
      await expect(page.getByRole("menu").getByText("Last changed", { exact: true })).toBeVisible();
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-templates-properties.png");
    }

    await page.goto(`${basePath}/workflows/overlaps`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator("#main-content").getByTestId("portal-workflow-overlaps-ready")
    ).toBeVisible();

    await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-overlaps.png");

    await page.goto(`${basePath}/workflows/templates/new`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator(
        '[data-testid="portal-workflow-template-create-name"], [data-testid="portal-auth-required"]'
      )
    ).toBeVisible();

    await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-create.png");

    await page.goto(`${basePath}/workflows/templates`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator(
        '[data-testid="portal-workflow-templates-ready"], [data-testid="portal-workflow-templates-error"], [data-testid="portal-auth-required"]'
      )
    ).toBeVisible();
    if (!(await templatesReady.isVisible())) return;

    // A row opens in a side panel and puts its id in the address.
    await page.locator("table tbody tr button[aria-expanded]").first().click();
    await page.waitForURL((url) => Boolean(url.searchParams.get("open")));
    const templateId = new URL(page.url()).searchParams.get("open")!;
    await page.goto(`${basePath}/workflows/templates/${encodeURIComponent(templateId)}`, {
      waitUntil: "domcontentloaded",
    });

    await expect(
      page.locator(
        '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"], [data-testid="portal-auth-required"]'
      )
    ).toBeVisible();

    await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio.png");

    if (!(await page.getByTestId("portal-workflow-template-studio-ready").isVisible())) return;

    const triggersTab = page.getByTestId("portal-workflow-template-studio-tab-starts");
    await expect(triggersTab).toBeVisible();
    if (await triggersTab.isVisible()) {
      await triggersTab.click({ timeout: 20_000 });
      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-triggers-ready"], [data-testid="portal-workflow-template-studio-triggers-error"]'
        )
      ).toBeVisible();
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-triggers.png");

      const scheduleCreateButton = page.locator(
        '[data-testid="portal-workflow-template-studio-triggers-schedules-new"]'
      );
      if (await scheduleCreateButton.isVisible()) {
        if (await scheduleCreateButton.isEnabled()) {
          await scheduleCreateButton.click({ timeout: 20_000 });
          await expect(
            page.locator(
              '[data-testid="portal-workflow-template-studio-triggers-schedules-editor-modal"]'
            )
          ).toBeVisible();
          await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-schedule-trigger-modal.png");
          await page.keyboard.press("Escape");
          await expect(
            page.locator(
              '[data-testid="portal-workflow-template-studio-triggers-schedules-editor-modal"]'
            )
          ).toBeHidden();
        }
      }

      const workflowRunTriggersPanel = page.locator(
        '[data-testid="portal-workflow-template-studio-triggers-workflow-runs"]'
      );
      if (await workflowRunTriggersPanel.isVisible()) {
        await workflowRunTriggersPanel.scrollIntoViewIfNeeded();
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-workflow-run-triggers.png");

        const createOutgoing = page.locator(
          '[data-testid="portal-workflow-template-studio-triggers-workflow-runs-outgoing-new"]'
        );
        const createIncoming = page.locator(
          '[data-testid="portal-workflow-template-studio-triggers-workflow-runs-incoming-new"]'
        );

        if ((await createOutgoing.isVisible()) && (await createOutgoing.isEnabled())) {
          await createOutgoing.click({ timeout: 20_000 });
        } else if (
          (await createIncoming.isVisible()) &&
          (await createIncoming.isEnabled())
        ) {
          await createIncoming.click({ timeout: 20_000 });
        }

        const workflowRunEditor = page.locator(
          '[data-testid="portal-workflow-template-studio-triggers-workflow-runs-editor"]'
        );
        if (await workflowRunEditor.isVisible()) {
          await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-workflow-run-trigger-modal.png");
          await page.keyboard.press("Escape");
          await expect(workflowRunEditor).toBeHidden({ timeout: 20_000 });
        }
      }
    }

    const testRunButton = page.locator(
      '[data-testid="portal-workflow-template-studio-actions-test-run"]'
    );
    if (await testRunButton.isVisible()) {
      if (await testRunButton.isEnabled()) {
        await testRunButton.click({ timeout: 20_000 });
        await expect(
          page.locator(
            '[data-testid="portal-workflow-template-studio-actions-test-run-modal"]'
          )
        ).toBeVisible();
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-test-run-modal.png");

        const submitRun = page.locator(
          '[data-testid="portal-workflow-template-studio-actions-test-run-submit"]'
        );
        const templateUrl = page.url();
        if (await submitRun.isVisible()) {
          if (await submitRun.isEnabled()) {
            await submitRun.click({ timeout: 20_000 });
            try {
              await page.waitForURL(/\/workflows\/runs\//, { timeout: 60_000 });
            } catch {
              await page.keyboard.press("Escape");
            }

            await page.goto(templateUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
            await expect(
              page.locator(
                '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"], [data-testid="portal-auth-required"]'
              )
            ).toBeVisible({ timeout: 60_000 });
          } else {
            await page.keyboard.press("Escape");
          }
        } else {
          await page.keyboard.press("Escape");
        }
      }
    }

    const flowTab = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-tab-flow"]'
    );
<<<<<<< HEAD
    await flowTab.click({ timeout: 20_000 });
    const paletteSearch = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-flow-palette-search"]'
    );
    if (await paletteSearch.isVisible()) {
      await paletteSearch.scrollIntoViewIfNeeded();
      await expect(paletteSearch).toBeVisible({ timeout: 20_000 });

      const paletteList = page.locator(
        '[data-testid="portal-workflow-template-studio-steps-flow-palette-list"]'
      );
      await expect(paletteList).toBeVisible({ timeout: 20_000 });

      const paletteReady = paletteList
        .locator(
          '[data-testid^="portal-workflow-template-studio-steps-flow-palette-item-"]'
        )
        .first()
        .or(paletteList.getByText("No matching operations."))
        .or(paletteList.getByText("Operation library unavailable."));

      await expect(paletteReady).toBeVisible({ timeout: 20_000 });
=======
    if (await flowTab.isVisible()) {
      await flowTab.click({ timeout: 20_000 });
    }
    const flow = page.getByTestId("portal-workflow-template-studio-steps-flow");
    if (await flow.isVisible()) {
>>>>>>> origin/claude/portal-polish-admin
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-steps-flow.png");
      const flowStepCard = page.locator('[data-testid^="portal-workflow-template-studio-steps-flow-step-card-"]').first();
      if (await flowStepCard.isVisible()) {
        if (await focusWithTab(page, flowStepCard, 40)) {
          await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-steps-flow-step-focused.png");
        }
        await flowStepCard.click({ timeout: 20_000 });
        const panel = page.getByTestId("portal-workflow-template-studio-steps-list-panel");
        await expect(panel).toBeVisible({ timeout: 20_000 });
        await panel.getByTestId("portal-workflow-template-studio-steps-list-rules").evaluate((element) => {
          if (element instanceof HTMLDetailsElement) element.open = true;
        });
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor-flow.png");
      }
      const runSelect = page.getByTestId("portal-workflow-template-studio-steps-list-run");
      if (await runSelect.isVisible()) {
        await runSelect.selectOption({ index: 1 });
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-steps-flow-run-preview.png");
      }
      await page.getByTestId("portal-workflow-template-studio-steps-flow-starts").click({ timeout: 20_000 });
      await expect(page.getByTestId("portal-workflow-template-studio-triggers-ready")).toBeVisible({ timeout: 20_000 });
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-triggers.png");
    }

    await page.getByTestId("portal-workflow-template-studio-tab-steps").click({ timeout: 20_000 });
    const stepsList = page.getByTestId("portal-workflow-template-studio-steps-list");
    await expect(stepsList).toBeVisible({ timeout: 20_000 });
    await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-steps-builder.png");

    const secondStep = stepsList.locator("ol > li > button").nth(1);
    if (await secondStep.isVisible()) {
      await secondStep.click({ timeout: 20_000 });
      await expect(secondStep).toHaveAttribute("aria-pressed", "true");
      const stepPanel = stepsList.getByRole("region", { name: "Step", exact: true });
      await expect(stepPanel.getByRole("combobox")).toHaveCount(2);
      await stepPanel.locator("details > summary").click({ timeout: 20_000 });
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor.png");
    }

    // Only someone who may change this template gets the button.
    const addStepButton = page.getByTestId("portal-workflow-template-studio-steps-list-add");
    if (await addStepButton.isVisible()) {
      await addStepButton.click({ timeout: 20_000 });
      const addStepDialog = page.getByTestId("portal-workflow-template-studio-steps-list-add-dialog");
      await expect(addStepDialog).toBeVisible();
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-add-step-modal.png");
      await page.keyboard.press("Escape");
      await expect(addStepDialog).toBeHidden();
    }
  });
});
