import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { Pool } from "pg";
import { getConsoleBasePath } from "./utils/base-paths";
import { seedBrowserAuthSession } from "./utils/browser-auth";
import { getDatabaseUrl, getSupabaseUrl } from "./utils/env";
import { assertLoopbackFixtureTarget, provisionGeneratedOpsAdmin } from "./utils/generated-operator";
import { assertE2EMutationsAllowed } from "./utils/mutations";

// Signed-in accessibility baseline for the legacy Console pages still in use: Console V2 does not yet
// replace the access overview and access-policy pages (#1727 rows 44-46, tracked in #1742). The other
// legacy pages that a11y.spec.ts reaches only signed out are retired to Console V2, whose axe cases
// cover them (#2180). The hosted signed-in job runs this file against a built Console and a
// disposable backend, with a generated tenant ops_admin that holds access_policy.read and .request.
const FIXTURE = "Console signed-in accessibility";
const GATE_STATES = ["console-auth-required", "console-context-unavailable", "console-missing-env"];

const pages = [
  { name: "access overview", route: "/access", prefix: "console-access" },
  { name: "access policy", route: "/access-policy", prefix: "console-access-policy" },
  { name: "access policy request", route: "/access-policy/request", prefix: "console-access-policy-request" },
] as const;

async function signInGeneratedOperator(page: Page, appOrigin: string) {
  const databaseUrl = getDatabaseUrl();
  const supabaseUrl = getSupabaseUrl();
  assertE2EMutationsAllowed({ label: "console-signed-in-a11y" });
  if (process.env.E2E_ALLOW_MUTATIONS !== "1") {
    throw new Error(`${FIXTURE} fixtures require E2E_ALLOW_MUTATIONS=1.`);
  }
  assertLoopbackFixtureTarget(databaseUrl, ["postgres:", "postgresql:"], FIXTURE);
  assertLoopbackFixtureTarget(supabaseUrl, ["http:"], FIXTURE);
  assertLoopbackFixtureTarget(appOrigin, ["http:"], FIXTURE);

  const pool = new Pool({
    connectionString: databaseUrl, application_name: "e2e:console-signed-in-a11y",
    connectionTimeoutMillis: 5_000, query_timeout: 5_000,
  });
  try {
    const { email, password } = await provisionGeneratedOpsAdmin(pool, supabaseUrl, {
      fixture: FIXTURE, operator: "Console operator", emailPrefix: "console-a11y-ci",
      organizationName: "Console Accessibility Test",
    });
    await seedBrowserAuthSession({ page, surfaceOrigin: appOrigin, email, password, label: "console" });
  } finally {
    await pool.end();
  }
}

// Waits until exactly one final state is visible, then requires the page's ready state,
// so a sign-in gate, error or capability block fails by name.
async function expectReadyState(page: Page, prefix: string) {
  const ready = `${prefix}-ready`;
  const states = [ready, `${prefix}-error`, `${prefix}-blocked`, ...GATE_STATES];
  const landed = page.locator(states.map((state) => `[data-testid="${state}"]`).join(", ")).filter({ visible: true });
  await expect(landed).toHaveCount(1);
  await expect(landed).toHaveAttribute("data-testid", ready);
}

async function runA11y(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
}

for (const { name, route, prefix } of pages) {
  test(`signed-in console ${name} meets a11y baseline`, async ({ page }, testInfo) => {
    const appOrigin = testInfo.project.use.baseURL;
    if (!appOrigin) throw new Error(`${FIXTURE} tests require an application origin.`);
    await signInGeneratedOperator(page, appOrigin);

    await page.goto(`${getConsoleBasePath()}${route}`);
    await expectReadyState(page, prefix);
    await runA11y(page);
  });
}
