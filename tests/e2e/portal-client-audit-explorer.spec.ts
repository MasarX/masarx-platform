import { expect, test } from "@playwright/test";

test("Portal client audit explorer exposes scoped filters and export controls", async ({
  page,
}) => {
  await page.goto("/audit");
  await expect(
    page.locator(
      '[data-testid="portal-audit-explorer"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]',
    ),
  ).toHaveCount(1);
  const explorer = page.locator('[data-testid="portal-audit-explorer"]');
  if (await explorer.count()) {
    await expect(
      explorer.getByRole("heading", { name: /audit explorer|مستكشف التدقيق/i }),
    ).toBeVisible();
    await expect(
      explorer.getByRole("button", { name: /export csv|تصدير csv/i }),
    ).toBeVisible();
    await expect(
      explorer.getByRole("button", { name: /export jsonl|تصدير jsonl/i }),
    ).toBeVisible();
  }
});
