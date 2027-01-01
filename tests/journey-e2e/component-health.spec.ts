import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import ar from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/ar/component-health';
import en from '../../apps/console-v2/src/lib/seed-raw/i18n/areas/en/component-health';
import portalAr from '../../apps/portal/messages/areas/ar/status.json';
import portalEn from '../../apps/portal/messages/areas/en/status.json';
import { apps } from './apps';
import { signInToConsole } from './console';

const language = process.env.JOURNEY_LOCALE as 'en' | 'ar';
const copy = { en, ar }[language].componentHealth;
const status = language === 'ar' ? portalAr : portalEn;

test(`an operator controls what anonymous visitors see on /status (${language})`, async ({ page, browser }) => {
  const { publisher } = JSON.parse(readFileSync(process.env.JOURNEY_FIXTURE_FILE!, 'utf8'))[language];
  const path = '/platform/component-health';
  await signInToConsole(page, apps.console, path, language, publisher);
  await page.goto(apps.console + path);
  const surface = page.getByTestId('component-health-page');
  const dialog = page.getByRole('dialog');
  const key = `status-${randomUUID()}`;
  const row = surface.getByTestId(`component-health-row-${key}`);
  const click = (name: string) => row.getByRole('button', { name, exact: true }).click();
  const titles = async (enTitle: string, arTitle: string) => {
    await dialog.getByLabel(copy.titleLabel, { exact: true }).fill(enTitle);
    await dialog.getByLabel(copy.titleArabicLabel, { exact: true }).fill(arTitle);
  };
  const save = async () => {
    await dialog.getByRole('button', { name: copy.save, exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  const publish = async (value: 'down' | 'degraded') => {
    await click(copy.publish);
    await dialog.getByRole('combobox').selectOption(value);
    await save();
    await expect(row.getByText(copy.statuses[value], { exact: true })).toBeVisible();
  };

  await surface.getByRole('button', { name: copy.create, exact: true }).click();
  await dialog.getByLabel(copy.key, { exact: true }).fill(key);
  await titles('Internal relay', 'المرحل الداخلي');
  await save();
  await expect(row.getByText(copy.privateLabel)).toBeVisible();
  await publish('down');
  await click(copy.addIncident);
  await titles('Delayed alerts', 'تأخر التنبيهات');
  await save();
  await click(copy.addMaintenance);
  await titles('Relay upgrade', 'ترقية المرحل');
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  await dialog.getByLabel(copy.start).fill(day + 'T12:00');
  await dialog.getByLabel(copy.end).fill(day + 'T14:25');
  await save();
  await page.reload();
  await expect(row.getByText(copy.active, { exact: true })).toBeVisible();
  await expect(row.getByText(copy.scheduled, { exact: true })).toBeVisible();

  const visitor = await browser.newPage();
  const publicPage = visitor.getByTestId('public-status-page');
  const visit = async () => {
    await visitor.goto(apps.portal + '/status');
    await expect(publicPage.getByRole('heading', { name: status.title, exact: true })).toBeVisible();
    await expect(visitor.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  };
  const incident = language === 'ar' ? 'تأخر التنبيهات' : 'Delayed alerts';
  const maintenance = language === 'ar' ? 'ترقية المرحل' : 'Relay upgrade';
  const name = language === 'ar' ? 'تنبيهات الشحن' : 'Shipment alerts';
  try {
    await visit();
    await expect(publicPage.getByRole('article').first()).toBeVisible();
    expect(await visitor.content()).not.toMatch(/Internal relay|المرحل الداخلي|Delayed alerts|تأخر التنبيهات|Relay upgrade|ترقية المرحل/);
    expect(await visitor.content()).not.toContain(key);
    await expect(publicPage.getByTestId('public-status-overall')).not.toHaveText(status.statuses.down);
    await expect(page.locator('button.status-seg').getByText(copy.statuses.down)).toHaveCount(0);

    await publish('degraded');
    await click(copy.edit);
    await titles('Shipment alerts', 'تنبيهات الشحن');
    await dialog.getByLabel(copy.visibility).check();
    await save();
    await expect(row.getByText(copy.publicLabel, { exact: true })).toBeVisible();
    await expect(page.locator('button.status-seg').getByText(copy.statuses.degraded)).toHaveCount(1);
    await visit();
    await expect(publicPage.getByRole('article').filter({ hasText: name })).toContainText(status.statuses.degraded);
    await expect(publicPage.getByText(incident, { exact: true })).toBeVisible();
    const times = publicPage.getByRole('article').filter({ hasText: maintenance }).locator('time');
    await expect(times).toHaveCount(2);
    const [start, end] = await times.evaluateAll(nodes => nodes.map(node => Date.parse(node.getAttribute('datetime')!)));
    expect(end - start).toBe(145 * 60_000);

    await click(copy.resolve);
    await expect(row.getByText(copy.resolved, { exact: true })).toBeVisible();
    await click(copy.cancelMaintenance);
    await expect(row.getByText(copy.cancelled, { exact: true })).toBeVisible();
    await visit();
    await expect(publicPage.getByText(name, { exact: true })).toBeVisible();
    await expect(publicPage.getByText(incident, { exact: true })).toHaveCount(0);
    await expect(publicPage.getByText(maintenance, { exact: true })).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});
