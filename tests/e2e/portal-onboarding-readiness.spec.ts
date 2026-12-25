import { expect, test } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { fetchOnboardingReadiness } from "./utils/onboarding-readiness";
import { ensureSignedIn } from "./utils/session";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

test.describe("portal onboarding readiness", () => {
  test.skip(
    !demoContext.available && !strict,
    demoContext.reason ?? "Demo accounts missing.",
  );

  test("readiness page renders the client-safe subset", async ({
    page,
  }, testInfo) => {
    test.slow();
    if (!demoContext.available) {
      throw new Error(demoContext.reason ?? "Demo accounts missing for strict E2E.");
    }

    const reviewer =
      demoContext.users.find((user) => user.scope_type === "client") ??
      demoContext.users.find((user) => user.scope_type === "sender") ??
      null;
    if (!reviewer) {
      throw new Error("No client or sender demo user available.");
    }

    const expected = await fetchOnboardingReadiness({
      email: reviewer.email,
      password: demoContext.password ?? "",
    });
    const readiness = expected.readiness;
    const settingsDefaults = readiness.settings_defaults ?? null;
    const workflowBindings = readiness.workflow_bindings ?? null;
    const integrationPlugins = readiness.integration_plugins ?? null;
    const pluginItems = Array.isArray(integrationPlugins?.items)
      ? integrationPlugins.items
      : [];
    const blockingFindings = Array.isArray(readiness.blocking_findings)
      ? readiness.blocking_findings
      : [];

    const basePath = getPortalBasePath();

    await ensureSignedIn({
      page,
      basePath,
      authTestId: "portal-auth-required",
      email: reviewer.email,
      password: demoContext.password ?? "",
      scopeType: reviewer.scope_type ?? null,
    });

    await page.goto(`${basePath}/onboarding/readiness`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expect(
      page.locator('[data-testid="portal-onboarding-readiness-ready"]').first(),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="portal-onboarding-readiness-scope"]').first(),
    ).toBeVisible();
    const uuid =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    await expect(
      page.locator('[data-testid="portal-onboarding-readiness-scope"]').first(),
    ).not.toContainText(uuid);

    const renderedReadAt = await page
      .locator('[data-testid="portal-onboarding-readiness-read-at"] time')
      .first()
      .getAttribute("datetime");
    const renderedReadAtMs = new Date(renderedReadAt ?? "").getTime();
    expect(Number.isNaN(renderedReadAtMs)).toBe(false);
    const expectedReadAtMs = readiness.generated_at
      ? new Date(readiness.generated_at).getTime()
      : Number.NaN;
    if (!Number.isNaN(expectedReadAtMs)) {
      expect(renderedReadAtMs).toBeGreaterThanOrEqual(expectedReadAtMs);
      expect(renderedReadAtMs - expectedReadAtMs).toBeLessThanOrEqual(60_000);
    }

    const overall = page
      .locator('[data-testid="portal-onboarding-readiness-overall"]')
      .first();
    if (readiness.healthy) {
      await expect(overall).toContainText("Everything is ready");
      await expect(overall).toContainText("100%");
    } else {
      await expect(overall).not.toContainText("Everything is ready");
      await expect(overall).not.toContainText("100%");
    }

    const cards = page
      .locator('[data-testid="portal-onboarding-readiness-cards"]')
      .first();
    for (const [name, part, done] of [
      ["Settings", settingsDefaults, settingsDefaults?.present_count],
      ["Workflows", workflowBindings, workflowBindings?.present_count],
      ["Connections", integrationPlugins, integrationPlugins?.healthy_count],
    ] as const) {
      const row = cards.getByRole("listitem").filter({ hasText: name }).first();
      await expect(row).toBeVisible();
      const total = Number(part?.required_count ?? 0);
      if (total > 0)
        await expect(row).toContainText(
          `${Math.min(Number(done ?? 0), total)}/${total}`,
        );
    }

    // Which connections and findings are behind the counts is for operators only.
    for (const item of pluginItems.slice(0, 2)) {
      const pluginLabel = item.plugin_name || item.plugin_key || "";
      if (pluginLabel) await expect(cards).not.toContainText(pluginLabel);
    }
    const findingsSummary = page.locator(
      '[data-testid="portal-onboarding-readiness-findings-summary"]',
    );
    if (blockingFindings.length === 0) {
      await expect(findingsSummary).toHaveCount(0);
    } else {
      await expect(findingsSummary).toContainText(
        `${blockingFindings.length} problem`,
      );
      for (const finding of blockingFindings.slice(0, 2)) {
        if (finding.message)
          await expect(findingsSummary).not.toContainText(finding.message);
      }
    }

    await expect(
      page.locator('[data-testid="portal-onboarding-readiness-plugins-table"]')
    ).toHaveCount(0);
    await expect(
      page.locator('[data-testid="portal-onboarding-readiness-findings"]')
    ).toHaveCount(0);

    await page.screenshot({
      path: testInfo.outputPath("portal-onboarding-readiness.png"),
      fullPage: true,
    });
  });
});
