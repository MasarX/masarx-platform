import { readFileSync, writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { expect, test, type Page } from '@playwright/test';
import { gotoSurface, gotoSurfaceBySidebar, requireLiveConsoleReadinessMode, waitForLiveResourceList, waitForLiveRpc } from './fixtures';

type Account = { id: string; email: string; password: string };
type Point = {
  shipment: { id: string; tracking_number: string; status: string; destination_address_id: string };
  geocodeId: string;
  lat: number;
  lng: number;
  x: number;
  y: number;
};

function fixture(): {
  dispatch: { operator: Account };
  exception: { id: string; subject: string; viewer: Account; notes: string };
  tracking: { own: Point[]; control: Point; otherOperator: Account };
} {
  requireLiveConsoleReadinessMode();
  const path = process.env.E2E_CONSOLE_AUTH_MANIFEST;
  if (!path) throw new Error('Console operations require the generated readiness manifest');
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function signedClient({ id, email, password }: Account) {
  const client = createClient(process.env.VITE_SUPABASE_URL!, process.env.VITE_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: 'api' },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }) },
  });
  const signed = await client.auth.signInWithPassword({ email, password });
  expect(signed.error).toBeNull();
  expect(signed.data.user?.id).toBe(id);
  return client;
}

test('@live-readiness · Resolve a delivery exception and reopen its completion event', async ({ page }) => {
  const { dispatch: { operator }, exception: { id, subject, viewer, notes } } = fixture();
  const rpc = 'ui_execute_dispatch_exception_resolution_v1';
  const params = { resolution_action: 'reattempt', resolution_notes: notes };
  // Exercise the refusal while the task is still actionable.
  const denied = await signedClient(viewer);
  const attempt = await denied.rpc(rpc, {
    p_action_key: 'dispatch_exception_review.complete', p_resource_key: 'dispatch_exception_review',
    p_selection_ids: [id], p_selection_id: id, p_selection_count: 1, p_params: params,
  });
  expect(attempt.error).toMatchObject({ code: '42501', message: expect.stringMatching(/Capability denied: tasks\./) });

  await gotoSurfaceBySidebar(page, /Exceptions/i, '/operate/exceptions', '/', operator);
  // Discard any queue cached by the dashboard, then check the read before the screen.
  await page.reload({ waitUntil: 'commit' });
  const queue = await page.waitForResponse((response) => {
    if (!response.url().endsWith('/rest/v1/rpc/ui_list_resource_v1') || response.request().method() !== 'POST') return false;
    const { p_resource, p_filters } = response.request().postDataJSON();
    return p_resource === 'tasks' && p_filters?.task_type_key === 'dispatch_exception_review';
  }, { timeout: 30_000 });
  expect(queue.status(), 'exception queue read').toBe(200);
  expect((await queue.json()).items).toContainEqual(expect.objectContaining({
    id, status: 'open', subject, allowed_actions: ['reattempt'], evidence_required: true,
  }));
  const row = page.getByRole('row').filter({ hasText: subject });
  await expect(row).toBeVisible();
  await row.click();
  const drawer = page.getByRole('dialog');
  await drawer.getByTitle('reattempt', { exact: true }).click();
  await drawer.getByLabel(/Notes/).fill(notes);
  const [response] = await Promise.all([
    waitForLiveRpc(page, rpc),
    drawer.getByRole('button', { name: /^Apply / }).click(),
  ]);
  expect(response.request().postDataJSON()).toMatchObject({ p_selection_id: id, p_params: params });
  expect(await response.json()).toMatchObject({ status: 'completed', items: [{ task_id: id }] });
  await expect(page.getByRole('region', { name: 'Exception resolution status' })).toContainText(subject);

  await page.reload({ waitUntil: 'commit' });
  await row.click();
  await expect(drawer.getByText('Resolved', { exact: true })).toBeVisible();
  const [events] = await Promise.all([
    waitForLiveResourceList(page, 'task_events'),
    drawer.getByRole('tab', { name: 'Events' }).click(),
  ]);
  const completions = (await events.json()).items.filter((event: { task_id: string; to_status: string }) =>
    event.task_id === id && event.to_status === 'completed',
  );
  expect(completions).toHaveLength(1);
  expect(completions[0]).toMatchObject({
    id: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
    task_id: id, actor_user_id: operator.id, event_type: 'status_changed', to_status: 'completed',
  });
  // The Events projection omits resolution details. Pass only its ID to the disposable fixture.
  writeFileSync(process.env.E2E_CONSOLE_AUTH_MANIFEST + '.event-id', completions[0].id, { mode: 0o600, flag: 'wx' });
});

async function openMap(page: Page, operator: Account, points: Point[]) {
  // The live menu comes from the database and has no tracking map entry, so open the address directly.
  await gotoSurface(page, '/operate/tracking-map', operator);
  // Discard any list already cached by the dashboard. Observe both reads on a fresh map.
  await page.reload({ waitUntil: 'commit' });
  const [shipments, geocodes] = await Promise.all([
    waitForLiveResourceList(page, 'shipments'), waitForLiveResourceList(page, 'geocodes'),
  ]);
  const rows = (await shipments.json()).items;
  const locations = (await geocodes.json()).items;
  const sidebar = page.locator('.tracking-map-sidebar');
  await expect(sidebar).toBeVisible();
  for (const { shipment, geocodeId, lat, lng } of points) {
    expect(rows).toContainEqual(expect.objectContaining(shipment));
    const location = locations.find((item: { id: string }) => item.id === geocodeId);
    expect(location).toMatchObject({ address_id: shipment.destination_address_id });
    expect(Number(location.lat)).toBeCloseTo(lat, 6);
    expect(Number(location.lng)).toBeCloseTo(lng, 6);
    await expect(sidebar.getByText(shipment.tracking_number, { exact: true })).toBeVisible();
  }
  return { rows, locations };
}

async function expectPositions(page: Page, points: Point[]) {
  const plot = page.locator('.tracking-map__plot > svg');
  await expect(plot).toBeVisible();
  // The map draws individual geocodes in SVG units and recomputes the viewBox on resize.
  await expect.poll(() => plot.evaluate((element) => {
    const { width, height } = (element as SVGSVGElement).viewBox.baseVal;
    return [...element.querySelectorAll('circle[fill="var(--accent)"]')].map((dot) => ({
      x: Number(dot.getAttribute('cx')) / width,
      y: Number(dot.getAttribute('cy')) / height,
    })).sort((a, b) => a.x - b.x);
  })).toEqual(points.map(({ x, y }) => ({ x: expect.closeTo(x, 5), y: expect.closeTo(y, 5) })));
}

test('@live-readiness · Tracking map shows saved shipment states and destination positions', async ({ page }, testInfo) => {
  const { dispatch: { operator }, tracking: { own } } = fixture();
  expect(own).toHaveLength(2);
  await openMap(page, operator, own);
  for (const [device, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await expectPositions(page, own);
      await page.screenshot({
        path: testInfo.outputPath(`tracking-map-${device}-${colorScheme}.png`),
        animations: 'disabled', mask: [page.locator('header')],
      });
    }
  }
});

test('@live-readiness · A second operator sees only their own tenant on the tracking map', async ({ page }) => {
  const { tracking: { own, control, otherOperator } } = fixture();
  const { rows, locations } = await openMap(page, otherOperator, [control]);
  await expectPositions(page, [control]);
  expect(rows).toHaveLength(1);
  expect(locations).toHaveLength(1);
  const other = await signedClient(otherOperator);
  // Omit the map's organization filter to check the server boundary independently.
  for (const resource of ['shipments', 'geocodes']) {
    const result = await other.rpc('ui_list_resource_v1', { p_resource: resource, p_filters: {} });
    expect(result.error).toBeNull();
    expect(result.data.items.map((item: { id: string }) => item.id)).toEqual([
      resource === 'shipments' ? control.shipment.id : control.geocodeId,
    ]);
  }
  for (const { shipment } of own) {
    await expect(page.getByText(shipment.tracking_number, { exact: true })).toHaveCount(0);
  }
});
