import { expect, type Page } from '@playwright/test';

import createAr from '../../apps/portal/messages/areas/ar/shipment-create.json';
import listAr from '../../apps/portal/messages/areas/ar/shipments.json';
import createEn from '../../apps/portal/messages/areas/en/shipment-create.json';
import listEn from '../../apps/portal/messages/areas/en/shipments.json';
import ar from '../../packages/config/messages/ar.json';
import en from '../../packages/config/messages/en.json';

const messages = {
  en: { ...en.ui, list: listEn, form: createEn },
  ar: { ...ar.ui, list: listAr, form: createAr },
};

export async function signInToPortal(page: Page, baseURL: string, language: 'en' | 'ar',
  sender: { email: string; password: string }) {
  const { auth: { signIn } } = messages[language];

  await page.goto(baseURL);
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  await page.getByLabel(signIn.emailLabel, { exact: true }).fill(sender.email);
  await page.getByLabel(signIn.passwordLabel, { exact: true }).fill(sender.password);
  const [reply] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/auth/v1/token'),
    page.getByRole('button', { name: signIn.submit, exact: true }).click(),
  ]);
  expect(reply.status(), 'Portal sign-in').toBe(200);
}

/** A sender signs in to the Portal and creates a shipment for a recipient. Returns its tracking number. */
export async function createShipment(page: Page, { baseURL, language, sender, reference, recipient, address }: {
  baseURL: string;
  language: 'en' | 'ar';
  sender: { email: string; password: string };
  reference: string;
  recipient: { name: string; phone: string };
  address: { line1: string; city: string };
}): Promise<string> {
  const { navigation, list, form } = messages[language];
  await signInToPortal(page, baseURL, language, sender);

  // The list and the "create" link are both reached the way a sender reaches them.
  await page.getByRole('link', { name: navigation.items['portal-shipments'], exact: true }).first().click();
  await page.getByRole('main').getByRole('link', { name: list.new, exact: true }).first().click();
  const field = (label: string) => page.getByRole('textbox', { name: label });
  await field(form.fields.name).fill(recipient.name);
  await field(form.fields.phone).fill(recipient.phone);
  await field(form.fields.city).fill(address.city);
  await field(form.fields.line1).fill(address.line1);
  // A few services show as cards, more as a list whose first option is the prompt.
  const serviceList = page.getByRole('combobox', { name: form.fields.service });
  const firstCard = page.getByRole('radio').first();
  await expect(serviceList.or(firstCard)).toBeVisible();
  if (await firstCard.isVisible()) await firstCard.check();
  else await serviceList.selectOption({ index: 1 });
  await field(form.fields.reference).fill(reference);

  await page.getByRole('button', { name: form.submit, exact: true }).click();
  await expect(page.getByRole('heading', { name: form.done.title, exact: true })).toBeVisible();
  const trackingNumber = await page.getByTestId('portal-shipment-manual-create-created-tracking').innerText();
  expect(trackingNumber).toMatch(/^[0-9A-Z]{6,}$/);
  await page.getByRole('link', { name: form.done.open, exact: true }).click();
  // The shipment's own page is headed by the recipient, with the tracking number under the name.
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: recipient.name, exact: true })).toBeVisible();
  await expect(main.getByText(trackingNumber, { exact: true }).first()).toBeVisible();
  return trackingNumber;
}
