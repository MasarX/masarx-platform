import { expect, test, type Page, type Response, type TestInfo } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const { connection, fixtureDirectory, reason } = require('../../scripts/ci-hosted/fieldops-fixture.cjs');
const hosted = '@disposable-backend';

type Driver = {
  id: string;
  email: string;
  password: string;
  routeStopId: string;
  trackingNumber: string;
  parcels: { id: string; barcode: string }[];
};
type ParcelStatus = { code: string; status: string };

const tasksTab = (page: Page) => page.getByRole('tab', { name: 'Tasks', exact: true });
const routeTab = (page: Page) => page.getByRole('tab', { name: 'Route', exact: true });
const routeStop = (page: Page, driver: Driver) =>
  page.getByRole('button', { name: `Stop 1, ${driver.trackingNumber}`, exact: true });
const scanSheet = (page: Page) => page.getByTestId('mobile-v2-stop-scan-done');
const artifactDir = () => join(process.env.RUNNER_TEMP!, 'fieldops-journey-evidence');

function fixture(): [Driver, Driver] {
  const { drivers } = JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
  return drivers;
}

function rpc(api: string, name: string) {
  return (response: Response) => response.url() === `${api}/rest/v1/rpc/${name}`
    && response.request().method() === 'POST';
}

async function signIn(page: Page, baseURL: string, driver: Driver) {
  const { SUPABASE_URL: api } = connection();
  await page.context().route('**/*', async (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === baseURL || origin === api) await route.continue();
    else await route.abort();
  });
  await page.goto('/');
  await page.getByTestId('mobile-signin-email').fill(driver.email);
  await page.getByTestId('mobile-signin-password').fill(driver.password);
  const [auth, tasks] = await Promise.all([
    page.waitForResponse(response => response.url() === `${api}/auth/v1/token?grant_type=password`
      && response.request().method() === 'POST'),
    page.waitForResponse(rpc(api, 'resolve_fieldops_tasks_v1')),
    page.getByTestId('mobile-signin-submit').click(),
  ]);
  expect(auth.ok(), 'password sign-in succeeded').toBe(true);
  expect(tasks.ok(), 'authenticated tasks read succeeded').toBe(true);
  await expect(tasksTab(page)).toBeVisible();
  return tasks.json();
}

async function openStop(page: Page, driver: Driver, open: () => Promise<void>): Promise<ParcelStatus[]> {
  const { SUPABASE_URL: api } = connection();
  const [response] = await Promise.all([
    page.waitForResponse(result => rpc(api, 'resolve_fieldops_stop_detail_v1')(result)
      && result.request().postDataJSON().p_stop_id === driver.routeStopId),
    open(),
  ]);
  expect(response.ok(), 'assigned stop resolved').toBe(true);
  const detail = await response.json();
  expect(detail.id).toBe(driver.routeStopId);
  expect(detail.trackingCode).toBe(driver.trackingNumber);
  expect(detail.parcels.map((parcel: ParcelStatus) => parcel.code).sort())
    .toEqual(driver.parcels.map(parcel => parcel.barcode).sort());
  return detail.parcels.map(({ code, status }: ParcelStatus) => ({ code, status }));
}

async function visibleParcels(page: Page, parcels: ParcelStatus[]) {
  for (const { code, status } of parcels) {
    await expect(page.getByRole('button', { name: `Parcel ${code} ${status}`, exact: true })).toBeVisible();
  }
}

async function phase(info: TestInfo, name: string, action: () => Promise<void>) {
  try {
    await test.step(name, action);
  } catch (error) {
    console.error(`FIELDOPS_CASE ${info.project.name} ${name} FAIL`);
    throw error;
  }
  mkdirSync(artifactDir(), { recursive: true });
  const commit = process.env.GITHUB_SHA || '';
  const prHead = process.env.FIELDOPS_PR_HEAD || commit;
  expect(commit).toMatch(/^[a-f0-9]{40}$/);
  expect(prHead).toMatch(/^[a-f0-9]{40}$/);
  writeFileSync(join(artifactDir(), `${info.project.name}-${name}.json`),
    JSON.stringify({ commit, prHead, project: info.project.name, role: 'driver', case: name, result: 'PASS' }) + '\n');
  console.log(`FIELDOPS_CASE ${info.project.name} ${name} PASS`);
}

async function assertRoute(page: Page, driver: Driver, other: Driver, tasks: { task_id: string }[]) {
  const ids = tasks.map(row => row.task_id).filter(id => id.startsWith('stop:'));
  expect(ids).toEqual([`stop:${driver.routeStopId}`]);
  await routeTab(page).click();
  await expect(routeStop(page, driver)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Stop \d+, / })).toHaveCount(1);
  await expect(routeStop(page, other)).toHaveCount(0);
}

test('password sign-in shows each driver only their assigned stop', { tag: hosted }, async ({ browser, page, baseURL }, info) => {
  const [driver, other] = fixture();
  let tasks: { task_id: string }[] = [];
  await phase(info, 'sign-in', async () => {
    tasks = await signIn(page, baseURL!, driver);
  });
  await phase(info, 'route-isolation', async () => {
    await assertRoute(page, driver, other, tasks);
    const { viewport, hasTouch, colorScheme } = info.project.use;
    const otherContext = await browser.newContext({ baseURL, viewport, hasTouch, colorScheme, serviceWorkers: 'block' });
    try {
      const otherPage = await otherContext.newPage();
      const otherTasks = await signIn(otherPage, baseURL!, other);
      await assertRoute(otherPage, other, driver, otherTasks);
    } finally {
      await otherContext.close();
    }
  });
  await phase(info, 'stop-readback', async () => {
    const parcels = await openStop(page, driver, () => routeStop(page, driver).click());
    await visibleParcels(page, parcels);
  });
});

test('Today shows driver A only their assigned stop', { tag: [hosted, '@today'] }, async ({ page, baseURL }, info) => {
  const [driver, other] = fixture();
  await signIn(page, baseURL!, driver);
  await phase(info, 'today-navigation', async () => {
    await page.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByRole('button', { name: 'Today', exact: true }).click();
  });
  await phase(info, 'today-isolation', async () => {
    const card = page.getByRole('button', { name: 'Continue to stop 1' });
    await expect(card.getByText(driver.trackingNumber, { exact: true })).toBeVisible();
    await expect(page.getByText(other.trackingNumber, { exact: true })).toHaveCount(0);
  });
});

test('capture the signed-in driver shell', { tag: hosted }, async ({ page, baseURL }, info) => {
  const [driver] = fixture();
  await phase(info, 'design-capture', async () => {
    await signIn(page, baseURL!, driver);
    const dark = info.project.name.endsWith('-dark');
    await page.getByRole('tab', { name: 'More', exact: true }).click();
    await page.getByRole('button', { name: dark ? 'Theme dark' : 'Theme light' }).click();
    await tasksTab(page).click();
    await expect(page.getByRole('tablist')).toHaveCSS('background-color', dark ? 'rgb(21, 21, 26)' : 'rgb(255, 255, 255)');
    await expect(page.getByText(driver.trackingNumber, { exact: true }).first()).toBeVisible();
    mkdirSync(artifactDir(), { recursive: true });
    await page.screenshot({ path: join(artifactDir(), `${info.project.name}.png`), animations: 'disabled' });
  });
});

async function ledger(driver: Driver, other: Driver) {
  const db = new Client({
    connectionString: connection().DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT id, route_stop_id, actor_user_id, barcode,
              metadata->>'scan_input_mode' AS mode, metadata->>'scan_reason_code' AS reason
         FROM public.scan_events
        WHERE scan_type = 'stop_parcel' AND (route_stop_id IN ($1, $2) OR actor_user_id = $3)
        ORDER BY id`,
      [driver.routeStopId, other.routeStopId, driver.id],
    );
    return rows;
  } finally {
    await db.end();
  }
}

async function submitScan(page: Page, barcode: string, mode: 'scanner' | 'manual_entry') {
  const { SUPABASE_URL: api } = connection();
  await page.getByText('Parcels', { exact: true }).locator('..').getByRole('button').click();
  await expect(scanSheet(page)).toBeVisible();
  if (mode === 'manual_entry') {
    await page.getByRole('button', { name: 'Type code', exact: true }).click();
    await page.getByTestId('mobile-v2-stop-scan-manual-code').fill(barcode);
    await page.getByTestId(`mobile-v2-stop-scan-reason-${reason}`).click();
  }
  const [response] = await Promise.all([
    page.waitForResponse(rpc(api, 'record_scan_event_v1')),
    mode === 'manual_entry' ? page.getByTestId('mobile-v2-stop-scan-manual-submit').click()
      : page.getByTestId('mobile-v2-stop-scan-scanner-input').fill(barcode)
        .then(() => page.getByTestId('mobile-v2-stop-scan-scanner-input').press('Enter')),
  ]);
  const { p_scan } = response.request().postDataJSON();
  expect(p_scan.scan_type).toBe('stop_parcel');
  expect(p_scan.barcode).toBe(barcode);
  expect(p_scan.metadata.scan_input_mode).toBe(mode);
  if (mode === 'manual_entry') expect(p_scan.metadata.scan_reason_code).toBe(reason);
  return response;
}

async function reloadStop(page: Page, driver: Driver) {
  await page.reload();
  await routeTab(page).click();
  return openStop(page, driver, () => routeStop(page, driver).click());
}

for (const [name, mode, index] of [
  ['manual-scan', 'manual_entry', 0],
  ['handheld-scan', 'scanner', 1],
] as const) {
  test(`${name} persists after reload`, { tag: [hosted, '@scan'] }, async ({ page, baseURL }, info) => {
    const [driver, other] = fixture();
    const barcode = driver.parcels[index].barcode;
    await phase(info, name, async () => {
      await signIn(page, baseURL!, driver);
      await routeTab(page).click();
      const before = await openStop(page, driver, () => routeStop(page, driver).click());
      expect(before).toContainEqual({ code: barcode, status: 'pending' });
      const result = await submitScan(page, barcode, mode);
      expect(result.ok()).toBe(true);
      await expect(page.getByTestId('mobile-v2-stop-scan-status')).toContainText(barcode);
      await scanSheet(page).click();
      const after = await reloadStop(page, driver);
      expect(after).toEqual(before.map(parcel => parcel.code === barcode ? { ...parcel, status: 'scanned' } : parcel));
      await visibleParcels(page, after);
      const rows = (await ledger(driver, other)).filter(row => row.barcode === barcode);
      expect(rows).toEqual([expect.objectContaining({
        actor_user_id: driver.id, route_stop_id: driver.routeStopId,
        mode, reason: mode === 'manual_entry' ? reason : null,
      })]);
    });
  });
}

test('a denied parcel leaves the UI and persisted state unchanged', { tag: [hosted, '@scan'] }, async ({ page, baseURL }, info) => {
  const [driver, other] = fixture();
  await phase(info, 'denied-scan', async () => {
    await signIn(page, baseURL!, driver);
    await routeTab(page).click();
    const before = await openStop(page, driver, () => routeStop(page, driver).click());
    const priorLedger = await ledger(driver, other);
    const response = await submitScan(page, other.parcels[0].barcode, 'scanner');
    expect(response.ok()).toBe(false);
    expect((await response.json()).code).toBe('23514');
    await expect(page.getByTestId('mobile-v2-stop-scan-status')).toHaveText(
      'The scan was not recorded. Check the parcel label and try again.',
    );
    await scanSheet(page).click();
    await visibleParcels(page, before);
    const after = await reloadStop(page, driver);
    expect(after).toEqual(before);
    await visibleParcels(page, after);
    expect(await ledger(driver, other)).toEqual(priorLedger);
  });
});
