import { test, expect } from "@playwright/test";
import { createE2EDatabasePool } from "./utils/db";
import { provisionGeneratedIdentity } from "./utils/generated-identity";
import { getConsoleBasePath } from "./utils/base-paths";
import { ensureSignedIn } from "./utils/session";
import { fetchWorkflowBindings } from "./utils/workflow-discovery";
import {
  captureRuntimeErrors,
  expectNoRuntimeErrors,
} from "./utils/runtime-errors";
import { assertNoAppErrorReload } from "./utils/error-guards";

/**
 * Wave 6A: Workflow Bindings Inventory
 *
 * Discovers all active workflow bindings through the same canonical
 * bindings RPC used by the shared page, then asserts the Console UI
 * surfaces every binding. Zero hardcoded values -- all data is dynamic.
 */

const consoleBasePath = getConsoleBasePath();

async function fetchWorkflowBindingInventoryRows() {
  const { pool } = await createE2EDatabasePool("workflow-bindings-inventory");
  try {
    const result = await pool.query(
      `SELECT binding_key, label
         FROM public.workflow_business_action_inventory_v1
        ORDER BY binding_key`,
    );
    return result.rows.map((row) => ({
      bindingKey: String(row.binding_key ?? "").trim(),
      label:
        typeof row.label === "string" && row.label.trim()
          ? row.label.trim()
          : null,
    }));
  } finally {
    await pool.end();
  }
}

test.describe("workflow bindings inventory", () => {
  test("DB bindings are surfaced in the console bindings workspace", async ({
    page,
  }) => {
    test.slow();

    // Bindings come from the global registry, so a new tenant operator sees all of them.
    const user = await provisionGeneratedIdentity("ops_admin", { label: "workflow-bindings-inventory" });

    // --- Discovery: fetch bindings from DB ---
    const dbBindings = await fetchWorkflowBindings({
      email: user.email,
      password: user.password,
    });
    const inventoryRows = await fetchWorkflowBindingInventoryRows();

    expect(dbBindings.length, "A seeded binding is required for the inventory comparison").toBeGreaterThan(0);

    const capture = captureRuntimeErrors(page, { allowOpaqueLocal503: true });
    try {
      // --- Sign in ---
      await ensureSignedIn({
        page,
        basePath: consoleBasePath,
        authTestId: "console-auth-required",
        email: user.email,
        password: user.password,
        scopeType: user.scope_type,
      });

      // --- Navigate to bindings workspace ---
      await page.goto(`${consoleBasePath}/workflows/bindings`, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });

      // Wait for either the bindings table or an error marker
      const bindingsTable = page.locator(
        '[data-testid="console-workflow-bindings-bindings-table"]',
      );
      const inventoryTable = page.locator(
        '[data-testid="console-workflow-bindings-inventory"]',
      );
      const errorMarker = page.locator(
        '[data-testid="console-workflow-bindings-error"]',
      );

      // Activate the bindings tab if not already visible
      if (!(await bindingsTable.isVisible().catch(() => false))) {
        const bindingsTab = page.getByText("Bindings", { exact: true }).last();
        if (await bindingsTab.isVisible().catch(() => false)) {
          await bindingsTab.click();
        }
      }

      await expect(
        bindingsTable.or(errorMarker).first(),
      ).toBeVisible({ timeout: 30_000 });

      if (await errorMarker.isVisible().catch(() => false)) {
        const errorText =
          (await errorMarker.textContent().catch(() => null))?.trim() ??
          "Unknown workflow bindings error.";
        throw new Error(
          `Workflow bindings workspace rendered an error state: ${errorText}`,
        );
      }

      // --- Assert each binding's business_action appears in the UI ---
      const uniqueActions = [
        ...new Set(dbBindings.map((b) => b.businessAction).filter(Boolean)),
      ];
      const tableBody = bindingsTable.locator("tbody").first();

      for (const action of uniqueActions) {
        const cellWithAction = tableBody.getByText(action, { exact: false });
        await expect(
          cellWithAction.first(),
          `Binding business action "${action}" should appear in the bindings table`,
        ).toBeAttached();
      }

      // --- Assert binding count matches DB count ---
      const uiRows = tableBody.locator("tr");
      await expect(uiRows, "UI binding row count should match DB binding count").toHaveCount(dbBindings.length);

      // --- Activate and assert inventory tab ---
      if (!(await inventoryTable.isVisible().catch(() => false))) {
        const inventoryTab = page
          .getByText("Business action inventory", { exact: true })
          .first();
        if (await inventoryTab.isVisible().catch(() => false)) {
          await inventoryTab.click();
        }
      }
      await expect(inventoryTable).toBeVisible();
      {
        const inventoryCards = inventoryTable.locator(":scope > div");
        await expect(inventoryCards, "Inventory card count should match DB inventory count").toHaveCount(inventoryRows.length);

        for (const item of inventoryRows) {
          await expect(
            inventoryTable.getByText(item.bindingKey, { exact: false }).first(),
            `Inventory should surface business action key "${item.bindingKey}"`,
          ).toBeAttached();
          if (item.label) {
            await expect(
              inventoryTable.getByText(item.label, { exact: false }).first(),
              `Inventory should surface business action label "${item.label}"`,
            ).toBeAttached();
          }
        }

        await expect(
          inventoryCards.first(),
          "Inventory should surface at least one business action card",
        ).toBeAttached();
      }

      await assertNoAppErrorReload(page);
    } finally {
      capture.dispose();
    }

    await expectNoRuntimeErrors(capture, {
      label: "workflow-bindings-inventory",
    });
  });
});
