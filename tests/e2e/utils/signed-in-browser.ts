import { expect, type Locator, type Page } from "@playwright/test";

export async function fillPasswordForm(
  page: Page,
  authGate: string,
  origin: string,
  { email, password }: { email: string; password: string },
  timeout: number,
) {
  const form = page
    .getByTestId(authGate + "-sign-in")
    .and(page.locator('[data-hydrated="true"]'))
    .locator("form");
  await form.waitFor({ state: "visible", timeout });
  if (new URL(page.url()).origin !== origin) throw new Error();
  const method = form.locator('input[type="radio"][name="method"][value="password"]');
  if (await method.count()) await method.check({ timeout });
  await Promise.all([
    form.locator('input[name="email"]').waitFor({ state: "visible", timeout }),
    form.locator('input[name="password"]').waitFor({ state: "visible", timeout }),
  ]);

  // Playwright's fill step logs the supplied value. Use the native setter so React sees one input event per field.
  const filled = await form.evaluate((element, { email, password }) => {
    const emailInput = element.querySelector<HTMLInputElement>('input[name="email"]');
    const passwordInput = element.querySelector<HTMLInputElement>('input[name="password"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!emailInput || !passwordInput || !setValue) return false;
    setValue.call(emailInput, email);
    emailInput.dispatchEvent(new Event("input", { bubbles: true }));
    setValue.call(passwordInput, password);
    passwordInput.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, { email, password }, { timeout });
  if (!filled) throw new Error();

  return form;
}

export async function assertSenderScope(page: Page, scopeId: string) {
  const accountMenu = page.getByTestId("portal-app-shell-account-menu");
  const trigger = page.getByTestId("ui-context-strip-details-trigger");
  const details = page.getByTestId("ui-context-strip-details");

  await page.getByTestId("portal-app-shell-account-open").click();
  await trigger.click();
  await expect(details).toHaveAttribute("open", "");
  await expect(page.getByTestId("ui-context-strip-detail-scopeType")).toHaveText("sender");
  expect(await page.getByTestId("ui-context-strip-detail-scopeId").textContent()).toBe(scopeId);
  await trigger.click();
  await expect(details).not.toHaveAttribute("open");
  await page.keyboard.press("Escape");
  await expect(accountMenu).toHaveCount(0);
}

export function portalShipmentList(ready: Locator, reference: string | null) {
  const list = ready.locator(`[data-testid="portal-resource-table"][data-state="${reference ? "ready" : "empty"}"]`);
  // One row per shipment: a table row on a wide screen, a link to the shipment on a phone.
  const rows = list.locator('tbody tr, a[href*="id="]');
  const content = reference
    ? rows.getByText(reference, { exact: true })
    : list.getByText("No shipments yet.", { exact: true });

  return { rows, content };
}
