import { expect, type Page } from '@playwright/test';

import ar from '../../packages/config/messages/ar.json';
import en from '../../packages/config/messages/en.json';

const messages = { en: en.ui, ar: ar.ui };

/** A sender signs in to the Portal and creates a shipment. Returns its tracking number. */
export async function createShipment(page: Page, { baseURL, language, sender, reference, address }: {
  baseURL: string;
  language: 'en' | 'ar';
  sender: { email: string; password: string };
  reference: string;
  address: { line1: string; city: string };
}): Promise<string> {
  const { auth: { signIn }, navigation, shipmentPresentation, shipmentCreate: form } = messages[language];

  await page.goto(baseURL);
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  // The form drops anything typed before its scripts have loaded.
  await expect(page.locator('[data-hydrated="true"]')).toBeVisible();
  await page.getByLabel(signIn.emailLabel, { exact: true }).fill(sender.email);
  await page.getByLabel(signIn.passwordLabel, { exact: true }).fill(sender.password);
  const [reply] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/auth/v1/token'),
    page.getByRole('button', { name: signIn.submit, exact: true }).click(),
  ]);
  expect(reply.status(), 'Portal sign-in').toBe(200);

  // The list and the "create" link are both reached the way a sender reaches them.
  await page.getByRole('link', { name: navigation.items['portal-shipments'], exact: true }).first().click();
  await page.getByRole('main').getByRole('link', { name: shipmentPresentation.create, exact: true }).first().click();
  const offering = page.getByRole('combobox', { name: form.serviceOffering });
  // The first option is the "choose an offering" prompt.
  await expect(offering.getByRole('option').nth(1)).toBeAttached();
  await offering.selectOption({ index: 1 });
  await page.getByLabel(form.fieldServiceType).fill(form.serviceTypePlaceholder);
  await page.getByLabel(form.fieldClientReference).fill(reference);
  await page.getByLabel(form.destinationLine1).fill(address.line1);
  await page.getByLabel(form.destinationCity).fill(address.city);

  await page.getByRole('button', { name: form.createShipment, exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/resources/shipments' && url.searchParams.has('id'));


  const created = page.getByRole('main').getByRole('listitem').filter({ hasText: reference });
  const trackingNumber = await created.getByRole('link').first().innerText();
  expect(trackingNumber).toMatch(/^[0-9A-Z]{6,}$/);
  await expect(page.getByRole('heading', { name: trackingNumber })).toBeVisible();
  return trackingNumber;
}
