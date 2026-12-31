import { expect, type Locator, type Page } from "@playwright/test";
import kitAr from "../../../apps/portal/messages/areas/ar/kit.json";
import kitEn from "../../../apps/portal/messages/areas/en/kit.json";

/** A Portal list shows its frame first and reads its rows in the browser. Waits until that read has ended, one way or another. */
export async function waitForPortalList(page: Page, testId: string) {
  const list = page.locator(`[data-testid="${testId}"][data-state]`);
  if ((await list.count()) > 0)
    await expect(list).not.toHaveAttribute("data-state", "loading", {
      timeout: 30_000,
    });
}

/** The list's own words in the language the page declares. */
export async function portalListWords(page: Page) {
  const locale = await page.locator("html").getAttribute("lang");
  if (locale !== "en" && locale !== "ar")
    throw new Error(`Unsupported Portal locale: ${locale}`);
  return (locale === "ar" ? kitAr : kitEn).list;
}

/** What a list menu offers: ticks where several can be on, one choice where only one can. */
export const portalMenuChoices = (menu: Locator) =>
  menu.getByRole("menuitemcheckbox").or(menu.getByRole("menuitemradio"));

/** Opens one of the list's menus (filter, sort, group, columns, row height) and returns it. */
export async function openPortalListMenu(
  page: Page,
  testId: string,
  name: string,
): Promise<Locator> {
  await waitForPortalList(page, testId);
  await page
    .getByTestId(testId)
    .getByRole("button", { name: new RegExp(`^${name}( ?\\d+)?$`) })
    .click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(portalMenuChoices(menu).first()).toBeVisible();
  return menu;
}

export async function closePortalListMenu(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

/** Sorts the list by a sortable column choice (1-indexed after Default order), away from the default order. */
export async function sortPortalList(
  page: Page,
  testId: string,
  choiceIndex = 1,
) {
  const words = await portalListWords(page);
  const menu = await openPortalListMenu(page, testId, words.sort);
  const choice = portalMenuChoices(menu).nth(choiceIndex);
  await choice.click();
  await expect(choice).toHaveAttribute("aria-checked", "true");
  await closePortalListMenu(page);
}

/**
 * Opens the form that names a view; a view can be saved once the list differs from its default
 * and does not already match an existing saved view on the account.
 */
export async function openPortalSaveView(page: Page, testId: string) {
  const words = await portalListWords(page);
  const menu = await openPortalListMenu(page, testId, words.sort);
  const choices = portalMenuChoices(menu);
  const choiceCount = await choices.count();
  const firstChoice = choices.nth(1);
  await firstChoice.click();
  await expect(firstChoice).toHaveAttribute("aria-checked", "true");
  await closePortalListMenu(page);

  const list = page.getByTestId(testId);
  const saveButton = list.getByRole("button", {
    name: words.saveView,
    exact: true,
  });
  for (
    let choiceIndex = 2;
    !(await saveButton.isVisible()) && choiceIndex < choiceCount;
    choiceIndex += 1
  ) {
    await sortPortalList(page, testId, choiceIndex);
  }
  await expect(saveButton).toBeVisible();
  await saveButton.click();
  const name = list.getByRole("textbox", { name: words.viewName, exact: true });
  await expect(name).toBeFocused();
  return name;
}

/**
 * Removes an active saved view in a Portal list, supporting both server-backed views
 * (`SavedViewMenu` with options trigger + menu delete) and the offline browser fallback
 * (`removeView` button). When `canShare` is provided for a server-backed view, asserts
 * that the share option matches the user's `settings.request` permission.
 */
export async function removePortalSavedView(
  page: Page,
  testId: string,
  viewName: string,
  options?: { canShare?: boolean },
) {
  const words = await portalListWords(page);
  const list = page.getByTestId(testId);
  const optionsButton = list.getByRole("button", {
    name: words.viewOptions.replace("{name}", viewName),
    exact: true,
  });
  const removeButton = list.getByRole("button", {
    name: words.removeView.replace("{name}", viewName),
    exact: true,
  });
  await expect(optionsButton.or(removeButton)).toBeVisible();
  if (await optionsButton.isVisible()) {
    await optionsButton.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    if (options?.canShare !== undefined) {
      const shareItem = menu.getByRole("menuitem", {
        name: words.shareView,
        exact: true,
      });
      if (options.canShare) {
        await expect(shareItem).toBeVisible();
      } else {
        await expect(shareItem).toHaveCount(0);
      }
    }
    await menu
      .getByRole("menuitem", { name: words.deleteView, exact: true })
      .click();
    return "server" as const;
  }
  await removeButton.click();
  return "local" as const;
}
