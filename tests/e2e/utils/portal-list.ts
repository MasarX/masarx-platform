import { expect, type Locator, type Page } from "@playwright/test";
import kitAr from "../../../apps/portal/messages/areas/ar/kit.json";
import kitEn from "../../../apps/portal/messages/areas/en/kit.json";

/** A Portal list shows its frame first and reads its rows in the browser. Waits until that read has ended, one way or another. */
export async function waitForPortalList(page: Page, testId: string) {
  const list = page.locator(`[data-testid="${testId}"][data-state]`);
  if ((await list.count()) > 0) await expect(list).not.toHaveAttribute("data-state", "loading", { timeout: 30_000 });
}

/** The list's own words in the language the page declares. */
export async function portalListWords(page: Page) {
  const locale = await page.locator("html").getAttribute("lang");
  if (locale !== "en" && locale !== "ar") throw new Error(`Unsupported Portal locale: ${locale}`);
  return (locale === "ar" ? kitAr : kitEn).list;
}

/** What a list menu offers: ticks where several can be on, one choice where only one can. */
export const portalMenuChoices = (menu: Locator) => menu.getByRole("menuitemcheckbox").or(menu.getByRole("menuitemradio"));

/** Opens one of the list's menus (filter, sort, group, columns, row height) and returns it. */
export async function openPortalListMenu(page: Page, testId: string, name: string): Promise<Locator> {
  await waitForPortalList(page, testId);
  await page.getByTestId(testId).getByRole("button", { name: new RegExp(`^${name}( ?\\d+)?$`) }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(portalMenuChoices(menu).first()).toBeVisible();
  return menu;
}

export async function closePortalListMenu(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

/** Sorts the list by its first sortable column, away from the default order. */
export async function sortPortalList(page: Page, testId: string) {
  const words = await portalListWords(page);
  const menu = await openPortalListMenu(page, testId, words.sort);
  const choice = portalMenuChoices(menu).nth(1);
  await choice.click();
  await expect(choice).toHaveAttribute("aria-checked", "true");
  await closePortalListMenu(page);
}

/** Opens the form that names a view; a view can be saved once the list differs from its default. */
export async function openPortalSaveView(page: Page, testId: string) {
  const words = await portalListWords(page);
  await sortPortalList(page, testId);
  const list = page.getByTestId(testId);
  await list.getByRole("button", { name: words.saveView, exact: true }).click();
  const name = list.getByRole("textbox", { name: words.viewName, exact: true });
  await expect(name).toBeFocused();
  return name;
}
