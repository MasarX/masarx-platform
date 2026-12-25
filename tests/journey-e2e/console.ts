import { expect, type Page } from '@playwright/test';

import { ar as arBase } from '../../apps/console-v2/src/lib/seed-raw/i18n/ar';
import arDispatch from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/ar/dispatch';
import arShipments from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/ar/shipments';
import enDispatch from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/en/dispatch';
import enShipments from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/en/shipments';
import { en as enBase } from '../../apps/console-v2/src/lib/seed-raw/i18n/en';

const copy = {
  en: { ...enBase, ...enDispatch, ...enShipments },
  ar: { ...arBase, ...arDispatch, ...arShipments },
};

/** Turns a label such as "Driver assigned - {run} - {driver}" into a pattern with the given values filled in. */
function pattern(label: string, values: Record<string, string> = {}) {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(label.split(/(\{\w+\})/).map((part) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    return name ? (values[name] === undefined ? '.+' : escape(values[name])) : escape(part);
  }).join(''));
}

/** An operator sets the delivery day, plans the route and assigns it to a driver. */
export async function dispatchShipment(page: Page, { baseURL, language, operator, trackingNumber, driverName, day }: {
  baseURL: string;
  language: 'en' | 'ar';
  operator: { email: string; password: string };
  trackingNumber: string;
  driverName: string;
  day: string;
}) {
  const { common, guard, login, shipments, routePlans, dispatch } = copy[language];
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const open = (path: string) => page.goto(new URL(path, baseURL).href);
  const drawer = page.getByRole('dialog');

  await page.addInitScript((value) => localStorage.setItem('console-v2.locale', value), language);
  await open('/operate/shipments');
  await page.getByRole('region', { name: guard.signInTitle }).getByRole('button', { name: guard.signIn, exact: true }).click();
  await page.getByLabel(login.email, { exact: true }).fill(operator.email);
  await page.getByLabel(login.password, { exact: true }).fill(operator.password);
  await button(login.submit).click();
  await expect(page.getByRole('banner').first()).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');

  await open('/operate/shipments');
  await page.getByRole('row').filter({ hasText: trackingNumber }).click();
  await button(shipments.footer.reschedule).click();
  await drawer.last().getByLabel(shipments.reschedule.date).fill(day);
  await drawer.last().getByRole('button', { name: shipments.reschedule.applyReschedule, exact: true }).click();
  await expect(page.getByText(pattern(shipments.reschedule.rescheduleAppliedTrackingnumber, { trackingNumber })).first())
    .toBeVisible();

  await open('/operate/route-plans');
  await button(routePlans.actions.newPlan).first().click();
  await drawer.last().getByLabel(routePlans.form.planDate).fill(day);
  await drawer.last().getByRole('checkbox', { name: pattern(routePlans.form.selectCandidate, { label: trackingNumber }) }).check();
  await drawer.last().getByRole('button', { name: common.create, exact: true }).click();
  await expect(page.getByText(pattern(routePlans.toast.planCreated)).first()).toBeVisible();

  await open('/operate/route-plans');
  // The fixture tenant is new, so its only plan is the one just created.
  await page.getByRole('row').nth(1).click();
  const { solve, freeze, publish, apply } = routePlans.actions;
  for (const step of [solve, freeze, publish, apply]) {
    await drawer.first().getByRole('button', { name: step, exact: true }).click();
  }
  await expect(page.getByText(pattern(routePlans.toast.appliedDash.one)).first()).toBeVisible();

  await open('/operate/dispatch');
  await button(dispatch.runs.assignDriver).click();
  await drawer.last().getByText(driverName).first().click();
  await expect(page.getByText(pattern(dispatch.toast.driverAssigned, { driver: driverName })).first()).toBeVisible();
}
