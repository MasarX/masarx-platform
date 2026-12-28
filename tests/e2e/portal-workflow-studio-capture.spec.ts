import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { signInWithPassword } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import {
  captureFullPageIfEnabled,
  focusWithTab,
  resolveEvidencePath,
} from "./utils/evidence";
import { waitForPortalList } from "./utils/portal-list";
import { waitForWorkflowTestRunOutcome } from "./utils/workflow-studio";

const demoContext = loadDemoContext();

test.describe("portal workflow studio screenshots", () => {
  test("captures workflow templates and studio pages", async ({ page }) => {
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

    const templatesPropertiesButton = page.getByRole("button", {
      name: "Properties",
    });
    if (await templatesPropertiesButton.isVisible()) {
      await templatesPropertiesButton.click({ timeout: 20_000 });
      await expect(page.getByTestId("table-columns-search")).toBeVisible();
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

    const templatesReady = page.locator('[data-testid="portal-workflow-templates-ready"]');
    await expect(
      page.locator(
        '[data-testid="portal-workflow-templates-ready"], [data-testid="portal-workflow-templates-error"], [data-testid="portal-auth-required"]'
      )
    ).toBeVisible();
    if (!(await templatesReady.isVisible())) return;

    // A row opens in a side panel and puts its id in the address.
    await waitForPortalList(page, "portal-workflow-templates-table");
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

    const triggersTab = page.getByRole("tab", { name: /Triggers/i });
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
        const testRunModal = page.locator(
          '[data-testid="portal-workflow-template-studio-actions-test-run-modal"]'
        );
        await expect(testRunModal).toBeVisible();
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-test-run-modal.png");

        const submitRun = page.locator(
          '[data-testid="portal-workflow-template-studio-actions-test-run-submit"]'
        );
        const templateUrl = page.url();
        if (await submitRun.isVisible()) {
          if (await submitRun.isEnabled()) {
            await submitRun.click({ timeout: 20_000 });
            const outcome = await waitForWorkflowTestRunOutcome({
              page,
              modal: testRunModal,
              timeoutMs: 15_000,
            });
            if (outcome === "navigated") {
              await page.goto(templateUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
              await expect(
                page.locator(
                  '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"], [data-testid="portal-auth-required"]'
                )
              ).toBeVisible({ timeout: 60_000 });
            } else {
              await page.keyboard.press("Escape");
              await expect(testRunModal).toBeHidden({ timeout: 20_000 });
            }
          } else {
            await page.keyboard.press("Escape");
            await expect(testRunModal).toBeHidden({ timeout: 20_000 });
          }
        } else {
          await page.keyboard.press("Escape");
          await expect(testRunModal).toBeHidden({ timeout: 20_000 });
        }
      }
    }

    const studioTab = page.getByRole("tab", { name: /Studio/i });
    if (await studioTab.isVisible()) {
      await studioTab.click({ timeout: 20_000 });
      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"]'
        )
      ).toBeVisible({ timeout: 20_000 });
    } else if (page.url().includes("#")) {
      await page.goto(page.url().split("#")[0], {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-ready"], [data-testid="portal-workflow-template-studio-error"]'
        )
      ).toBeVisible({ timeout: 20_000 });
    }

    const flowTab = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-tab-flow"]'
    );
    if (await flowTab.isVisible()) {
      await flowTab.click({ timeout: 20_000 });
    }
    const flow = page.getByTestId("portal-workflow-template-studio-steps-flow");
    if (await flow.isVisible()) {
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

    const builderTab = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-tab-builder"]'
    );
    if (await builderTab.isVisible()) {
      await builderTab.click({ timeout: 20_000 });
    }

    const builderAddStepButton = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-builder-add"]'
    );
    if (await builderAddStepButton.isVisible()) {
      await builderAddStepButton.scrollIntoViewIfNeeded();
      await expect(builderAddStepButton).toBeVisible({ timeout: 20_000 });
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-steps-builder.png");
    }

    const firstStepCard = page
      .locator(
        '[data-testid^="portal-workflow-template-studio-steps-builder-step-card-"]'
      )
      .first();
    if (await firstStepCard.isVisible()) {
      await firstStepCard.click({ timeout: 20_000 });
      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-drawer"]'
        )
      ).toBeVisible();
      await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor.png");

      const routingPanel = page.locator(
        '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-routing"]'
      );
      if (await routingPanel.isVisible()) {
        await routingPanel.evaluate((el) => {
          if (el instanceof HTMLDetailsElement) el.open = true;
        });
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor-routing.png");

        const routingCondition = page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-routing-condition"]'
        );
        if (await routingCondition.isVisible()) {
          await expect(routingCondition).toBeVisible({ timeout: 20_000 });
          if (await routingCondition.isEditable()) {
            await routingCondition.fill("{ invalid-json");
            await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor-routing-invalid.png");
          }
        }

        // Keep later sections within the drawer viewport.
        await routingPanel.evaluate((el) => {
          if (el instanceof HTMLDetailsElement) el.open = false;
        });
      }

      const metadataPanel = page.locator(
        '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-metadata"]'
      );
      if (await metadataPanel.isVisible()) {
        await metadataPanel.evaluate((el) => {
          if (el instanceof HTMLDetailsElement) el.open = true;
        });
        const schemaLoading = page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-metadata-schema-loading"]'
        );
        await expect(schemaLoading).toBeHidden({ timeout: 60_000 });
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor-metadata.png");

        const jsonModeButton = page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-metadata-mode-json"]'
        );
        if (await jsonModeButton.isVisible()) {
          await jsonModeButton.click({ timeout: 20_000 });
        }

        const metadataText = page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-metadata-text"]'
        );
        await expect(metadataText).toBeVisible({ timeout: 20_000 });
        if (await metadataText.isEditable()) {
          await metadataText.fill("{ invalid-json");
          await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-step-editor-metadata-invalid.png");
        }
      }

      await page.keyboard.press("Escape");
      await expect(
        page.locator(
          '[data-testid="portal-workflow-template-studio-steps-builder-step-editor-drawer"]'
        )
      ).toBeHidden();
    }

    const addStepButton = page.locator(
      '[data-testid="portal-workflow-template-studio-steps-builder-add"]'
    );
    if (await addStepButton.isVisible()) {
      if (await addStepButton.isEnabled()) {
        await addStepButton.click({ timeout: 20_000 });
        await expect(
          page.locator(
            '[data-testid="portal-workflow-template-studio-steps-builder-add-modal"]'
          )
        ).toBeVisible();
        await captureFullPageIfEnabled(page, evidencePath, "portal-workflow-template-studio-add-step-modal.png");
        await page.keyboard.press("Escape");
        await expect(
          page.locator(
            '[data-testid="portal-workflow-template-studio-steps-builder-add-modal"]'
          )
        ).toBeHidden();
      }
    }
  });
});
