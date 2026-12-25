import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { expectSignedIn, signInWithPassword } from "./utils/auth";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { fetchUserContext } from "./utils/role-matrix";
import {
  collectAccessibleResourceKeys,
} from "./utils/action-matrix";
import { runWithRuntimeErrors } from "./utils/runtime-errors";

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

test.describe("portal action stats matrix", () => {
  test.skip(!demoContext.available && !strict, demoContext.reason ?? "Demo accounts missing.");

  const portalUsers = demoContext.users.filter((user) =>
    ["client", "sender"].includes(user.scope_type ?? "")
  );

  test.beforeAll(() => enforceDemoContext("portal", portalUsers));

  for (const user of portalUsers) {
    test(`portal action stats align for ${user.email}`, async ({ page }) => {
      test.setTimeout(600_000);
      await runWithRuntimeErrors(
        page,
        { label: `portal action matrix ${user.email}` },
        async () => {
          const portalBasePath = getPortalBasePath();
          const context = await fetchUserContext({
            app: "portal",
            email: user.email,
            password: demoContext.password ?? "",
          });

          const sections = Array.isArray(context.navigation.sections)
            ? context.navigation.sections
            : [];
          const navResourceKeys = collectAccessibleResourceKeys({
            sections,
            readRegistry: context.readRegistry,
            capabilities: context.me?.capabilities ?? null,
            scopeType: context.me?.access_scope?.scope_type ?? null,
            scopeId: context.me?.access_scope?.scope_id ?? null,
            organizationId:
              (context.me as { org?: { id?: string | null } | null } | null)?.org?.id ?? null,
          });
          const enforceReadyForResources = navResourceKeys.length > 0;
          let resourceKeys = navResourceKeys;
          if (resourceKeys.length === 0) {
            const fallback = Array.isArray(context.readRegistry?.resources)
              ? context.readRegistry?.resources
                  .map((entry) => entry?.key?.trim() ?? "")
                  .filter(Boolean)
              : [];
            if (fallback.length === 0) {
              throw new Error(`No resources available for ${user.email}.`);
            }
            resourceKeys = Array.from(new Set(fallback));
          }

          await page.goto(portalBasePath || "/");
          const authGate = page.locator('[data-testid="portal-auth-required"]');
          const contextUnavailable = page.locator(
            '[data-testid="portal-context-unavailable"]'
          );
          if (await contextUnavailable.isVisible()) {
            throw new Error(`Portal UI context unavailable for ${user.email}`);
          }
          if (await authGate.isVisible()) {
            await signInWithPassword(page, user.email, demoContext.password || "");
          }
          if (await contextUnavailable.isVisible()) {
            throw new Error(`Portal UI context unavailable for ${user.email}`);
          }
          await expectSignedIn(page, user.email, user.scope_type);

          for (const resourceKey of resourceKeys) {
            await test.step(resourceKey, async () => {
              await page.goto(`${portalBasePath}/resources/${resourceKey}`, {
                waitUntil: "domcontentloaded",
                timeout: 60_000,
              });
              // Labels open on a page of their own.
              const name = resourceKey === "labels" ? "portal-labels" : "portal-resource";
              const ready = page.getByTestId(`${name}-ready`);
              const state = page
                .locator(
                  '[data-testid="portal-labels-ready"], [data-testid="portal-resource-ready"], [data-testid="portal-resource-error"], [data-testid="portal-resource-blocked"], [data-testid="portal-auth-required"], [data-testid="portal-context-unavailable"], [data-testid="portal-not-found"]'
                )
                .first();
              await expect(
                page.locator(
                  '[data-testid="portal-labels-ready"], [data-testid="portal-resource-ready"], [data-testid="portal-resource-error"], [data-testid="portal-resource-blocked"], [data-testid="portal-auth-required"], [data-testid="portal-context-unavailable"], [data-testid="portal-not-found"]'
                )
              ).toBeVisible();
              if (!(await ready.isVisible())) {
                if (enforceReadyForResources) {
                  const stateId = await state.getAttribute("data-testid");
                  throw new Error(
                    `Expected portal resource ${resourceKey} to be ready for ${user.email}, got ${stateId ?? "unknown"}`
                  );
                }
                return;
              }

              // The page frame shows before the rows; wait for the read itself to finish without an error.
              await expect(page.getByTestId(`${name}-table`)).toHaveAttribute("data-state", /^(ready|empty)$/);
              // The list never counts actions at people; what they may do shows on a record and on ticked rows.
              await expect(page.locator('[data-testid^="portal-resource-actions-"]')).toHaveCount(0);
            });
          }
        }
      );
    });
  }
});
