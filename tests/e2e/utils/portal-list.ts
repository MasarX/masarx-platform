import { expect, type Page } from "@playwright/test";

/** A Portal list shows its frame first and reads its rows in the browser. Waits until that read has ended, one way or another. */
export async function waitForPortalList(page: Page, testId: string) {
  const list = page.locator(`[data-testid="${testId}"][data-state]`);
  if ((await list.count()) > 0) await expect(list).not.toHaveAttribute("data-state", "loading", { timeout: 30_000 });
}
