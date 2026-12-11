import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { getConsoleBaseUrl, getPortalBaseUrl } from "./utils/base-urls";
import { expectNoAxeViolations } from "./utils/axe-evidence";

const consoleBaseUrl = getConsoleBaseUrl();
const portalBaseUrl = getPortalBaseUrl();

async function expectReady(page: import("@playwright/test").Page, selector: string, expected?: string) {
  const state = page.locator(selector).filter({ visible: true });
  await test.step("Accessibility readiness", async () => {
    try {
      await expect(state).toHaveCount(1);
      if (expected) {
        await expect(state).toHaveAttribute("data-testid", expected);
      } else {
        await expect(state).toBeVisible();
      }
    } finally {
      // A matching marker is a test declaration. Page text and the current URL can contain fixture data.
      const markers = await state.evaluateAll((elements) =>
        elements.map(element => element.getAttribute("data-testid"))
      ).catch(() => null);
      await test.info().attach("accessibility-state", {
        body: JSON.stringify(markers),
        contentType: "application/json",
      });
    }
  });
}

// This file never signs in, and the Console root layout requires a session
// (createRootLayout in apps/shared/app-layout.tsx), so a configured Console
// ends every route on the sign-in gate rather than the page body.
const CONSOLE_SIGNED_OUT_STATE = "console-auth-required";
const CONSOLE_GATE_STATES = [
  CONSOLE_SIGNED_OUT_STATE,
  "console-context-unavailable",
  "console-missing-env",
];

// Waits until exactly one of the route's final states is visible, then
// requires it to be the expected one, so an unexpected state fails by name.
async function expectFinalState(
  page: import("@playwright/test").Page,
  states: string[],
  expected: string
) {
  const selector = states.map((state) => `[data-testid="${state}"]`).join(", ");
  await expectReady(page, selector, expected);
}

test("console dashboard meets a11y baseline", async ({ page }) => {
  await page.goto(consoleBaseUrl);
  await expectReady(
    page,
    '[data-testid="console-dashboard-ready"], [data-testid="console-dashboard-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console access policy meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/access-policy`);
  await expectReady(
    page,
    '[data-testid="console-access-policy-ready"], [data-testid="console-access-policy-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console access overview meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/access`);
  await expectReady(
    page,
    '[data-testid="console-access-ready"], [data-testid="console-access-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console access policy request meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/access-policy/request`);
  await expectReady(
    page,
    '[data-testid="console-access-policy-request-form"], [data-testid="console-access-policy-request-blocked"], [data-testid="console-access-policy-request-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console commands meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/commands`);
  await expectReady(
    page,
    '[data-testid="console-commands-ready"], [data-testid="console-commands-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console workflow queue meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/workflows/queue`);
  await expectReady(
    page,
    '[data-testid="console-manual-review-queue-ready"], [data-testid="console-manual-review-queue-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console workflow tasks meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/workflows/tasks`);
  await expectReady(
    page,
    '[data-testid="console-manual-review-tasks-ready"], [data-testid="console-manual-review-tasks-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console settings request meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/settings/request`);
  await expectReady(
    page,
    '[data-testid="console-settings-request-form"], [data-testid="console-settings-request-blocked"], [data-testid="console-settings-request-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console provider auth meets a11y baseline", async ({ page }) => {
  // Legacy Console route; Console V2's /integrations/credentials has its own
  // axe case in apps/console-v2/tests/e2e/console.a11y-parity.e2e.spec.ts.
  await page.goto(`${consoleBaseUrl}/integrations/provider-auth`);
  await expectFinalState(
    page,
    [
      "console-provider-auth-ready",
      "console-provider-auth-blocked",
      "console-provider-auth-error",
      ...CONSOLE_GATE_STATES,
    ],
    CONSOLE_SIGNED_OUT_STATE
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("console domain events meets a11y baseline", async ({ page }) => {
  await page.goto(`${consoleBaseUrl}/observability/domain-events`);
  await expectFinalState(
    page,
    [
      "console-domain-events-ready",
      "console-domain-events-blocked",
      "console-domain-events-error",
      ...CONSOLE_GATE_STATES,
    ],
    CONSOLE_SIGNED_OUT_STATE
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal dashboard meets a11y baseline", async ({ page }) => {
  await page.goto(portalBaseUrl);
  await expectReady(
    page,
    '[data-testid="portal-dashboard-ready"], [data-testid="portal-dashboard-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal access policy request meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/access-policy/request`);
  await expectReady(
    page,
    '[data-testid="portal-access-policy-request-form"], [data-testid="portal-access-policy-request-blocked"], [data-testid="portal-access-policy-request-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal access policy meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/access-policy`);
  await expectReady(
    page,
    '[data-testid="portal-access-policy-ready"], [data-testid="portal-access-policy-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal access overview meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/access`);
  await expectReady(
    page,
    '[data-testid="portal-access-ready"], [data-testid="portal-access-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal tracking meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/tracking`);
  await expectReady(
    page,
    '[data-testid="portal-tracking-form"], [data-testid="portal-tracking-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal commands meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/commands`);
  await expectReady(
    page,
    '[data-testid="portal-commands-ready"], [data-testid="portal-commands-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal settings request meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/settings/request`);
  await expectReady(
    page,
    '[data-testid="portal-settings-request-form"], [data-testid="portal-settings-request-blocked"], [data-testid="portal-settings-request-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal help meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/help`);
  await expectReady(
    page,
    '[data-testid="portal-help-ready"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal workflow queue meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/workflows/queue`);
  await expectReady(
    page,
    '[data-testid="portal-manual-review-queue-ready"], [data-testid="portal-manual-review-queue-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});

test("portal workflow tasks meets a11y baseline", async ({ page }) => {
  await page.goto(`${portalBaseUrl}/workflows/tasks`);
  await expectReady(
    page,
    '[data-testid="portal-manual-review-tasks-ready"], [data-testid="portal-manual-review-tasks-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]'
  );
  await expectNoAxeViolations(new AxeBuilder({ page }));
});
