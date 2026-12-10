import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { seedBrowserAuthSession } from "./utils/browser-auth";
import { expectConsoleRouteState } from "./utils/console-route-state";
import { assertLoopbackFixtureTarget, provisionGeneratedIdentity } from "./utils/generated-identity";

// Signed-in accessibility baseline for the legacy Console pages still in use: Console V2 does not yet
// replace the access overview and access-policy pages (#1727 rows 44-46, tracked in #1742). The other
// legacy pages that a11y.spec.ts reaches only signed out are retired to Console V2, whose axe cases
// cover them (#2180). The hosted signed-in job runs this file against a built Console and a
// disposable backend, with a generated tenant ops_admin that holds access_policy.read and .request.
const FIXTURE = "Console signed-in accessibility";

const pages = [
  { name: "access overview", route: "/access", prefix: "console-access" },
  { name: "access policy", route: "/access-policy", prefix: "console-access-policy" },
  { name: "access policy request", route: "/access-policy/request", prefix: "console-access-policy-request" },
] as const;

async function signInGeneratedOperator(page: Page, appOrigin: string) {
  assertLoopbackFixtureTarget(appOrigin, ["http:"], `${FIXTURE} tests require a loopback application origin.`);
  const { email, password } = await provisionGeneratedIdentity("ops_admin", {
    label: "console-signed-in-a11y",
    emailPrefix: "console-a11y-ci",
    names: { organization: "Console Accessibility Test" },
  });
  await seedBrowserAuthSession({ page, surfaceOrigin: appOrigin, email, password, label: "console" });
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

    const path = `${getConsoleBasePath()}${route}`;
    await page.goto(path);
    await expectConsoleRouteState(page, path, {
      expected: `${prefix}-ready`,
      otherStates: new RegExp(`^${prefix}-(error|blocked)$`),
    });
    await runA11y(page);
  });
}
