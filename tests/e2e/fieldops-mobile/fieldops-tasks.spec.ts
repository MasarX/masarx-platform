import { expect, test } from "@playwright/test";
import { STRINGS, expectOnlyScreen, openShell, tab } from "./helpers/app";

test("FieldOps shows task rows or the task view's empty state", async ({ page }) => {
  await openShell(page);
  await tab(page, "Tasks").click();
  const row = page.getByTestId("mobile-v2-task-row").first();
  const empty = page.getByText(STRINGS.tasksScreen.noMatchTitle, { exact: true });
  await expect(row.or(empty).first()).toBeVisible();
  await expectOnlyScreen(page, "Tasks", "after selecting Tasks");
});
