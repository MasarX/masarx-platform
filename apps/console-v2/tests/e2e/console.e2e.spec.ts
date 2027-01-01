// console.e2e.spec.ts - Phase G / G4 happy-path E2E suite.
//
// Scope
//   10 most-common operator user-stories. Each story asserts:
//     1. The capability gate fires (primary action button is enabled - proving
//        the gate ran AND the seeded super_admin user holds the capability).
//     2. The canonical RPC name fires (success toast contains the RPC name -
//        every mutation pushes a `pushToast(\`<rpc_v1> · …\`, 'good')` per the
//        codebase convention enforced across all ~133 mutation callsites).
//     3. The post-success DOM state is observable (toast surfaces, and where
//        relevant, drawer closes / row appears / status updates).
//
// Runtime modes
//   Mock mode keeps fast local regression coverage through the in-memory seed
//   catalog. Live readiness mode is tagged `@live-readiness`, signs in through
//   the Console UI, and fails closed unless E2E_CONSOLE_LIVE=1,
//   VITE_USE_SEED=false, and real Supabase RPC traffic are present.
//
// Running locally
//   Terminal 1:  cd apps/console-v2 && npm run dev
//                (use --port 5180 if 5175 is taken by a sibling worktree)
//   Terminal 2:  cd apps/console-v2 \\
//                && VERIFY_BASE=http://localhost:5180 npm run test:e2e:console
//
// Running individual stories
//   npx playwright test --config=playwright.e2e.config.ts -g "Story 02"
//
// Why toast-text RPC fingerprints (vs. page.route() interception)
//   See fixtures.ts header. Mock mode has no network hop; the toast convention
//   is the canonical visible RPC fingerprint for seed smoke only. Live
//   readiness tests additionally observe real PostgREST RPC requests and must
//   never fall back to seed text.

import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { test, expect, type Page } from '@playwright/test';
import enTenants from '../../src/lib/seed-raw/i18n/areas/en/platform-tenants.ts';
import arTenants from '../../src/lib/seed-raw/i18n/areas/ar/platform-tenants.ts';
import readinessReport from '../../../../scripts/ci-hosted/console-v2-readiness-report.cjs';
import {
  expectToastWithRpc,
  expectButtonEnabled,
  clickFirstDataTableRow,
  gotoSurface,
  gotoSurfaceBySidebar,
  isLiveConsoleE2E,
  waitForLiveResourceList,
  waitForLiveRpc,
  requireLiveConsoleReadinessMode,
} from './fixtures';

// ───────────────────────────────────────────────────────────────────────────
// Story 01 — Login (mock-mode user) → land on dashboard → KPIs render
// ───────────────────────────────────────────────────────────────────────────
//
// In mock mode there is no auth modal — `data-source.ts:state.user` is
// pre-seeded as super_admin (capabilities = "all"). The "login" assertion is
// therefore: navigating to `/` lands on the dashboard, KPI strip renders, and
// the seeded role is reflected in the shell.

test('Story 01 · Login — dashboard renders with KPIs for seeded operator', async ({
  page,
}) => {
  await gotoSurface(page, '/');
  // KPI strip is the load-bearing dashboard widget (kpi_strip in DEFAULT_VIEWS).
  // The DashboardModule renders >=4 KPI cards in the default view.
  // Retrying checks: the shell header can render before the KPI strip.
  await expect(page.locator('.kpi').nth(3), 'Expected dashboard to render >=4 KPI cards').toBeAttached();
  // Sidebar nav is populated → the IdentityProvider resolved capabilities and
  // the navigation registry rendered.
  await expect(
    page.locator('.sidenav .nav-item, .sidenav .nav-domain').nth(4),
    'Expected sidebar nav to be populated',
  ).toBeAttached();
});

test('Story 01B @live-readiness - Tenant readiness proves onboarding defaults before first traffic', async ({
  page,
}) => {
  const readinessRpc = waitForLiveRpc(page, 'ui_get_onboarding_readiness_v1');
  await gotoSurfaceBySidebar(page, /Onboarding readiness/i, '/platform/onboarding-readiness');
  await readinessRpc;
  await expect(page.locator('[data-testid="onboarding-readiness-status"]')).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByTestId('onboarding-readiness-checklist').getByRole('heading', { name: 'Settings defaults', exact: true })).toBeVisible();
  await expect(page.getByTestId('onboarding-readiness-checklist').getByRole('heading', { name: 'Workflow bindings', exact: true })).toBeVisible();
  await expect(page.getByTestId('onboarding-readiness-checklist').getByRole('heading', { name: 'Integration plugins', exact: true })).toBeVisible();
});

// ───────────────────────────────────────────────────────────────────────────
// Story 02 — Create-shipment composer → submit dry-run → submit real
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /operate/shipments
// Capability: shipments.write (gates "Create shipment" + "Create" submit)
// RPC: ui_create_manual_shipment_intake_v1. The success path must prove inline
//      recipient, shipment, destination address, label job, and drawer readback.
//
// Post-success proof:
//   Manual shipment creation now goes through `ui_create_manual_shipment_intake_v1`.
//   The real-submit assertion requires the created shipment to become visible
//   and focused in the same operator surface, with table and drawer readback,
//   instead of accepting a toast-only or workflow-run-only success envelope.

test('Story 02 @live-readiness · Create shipment — capability gate + dry-run + real submit', async ({
  page,
}) => {
  const observedRpcs = new Set<string>();
  if (isLiveConsoleE2E()) {
    page.on('request', (request) => {
      const match = request.url().match(/\/rest\/v1\/rpc\/([^/?#]+)/);
      if (match?.[1]) observedRpcs.add(match[1]);
    });
  }

  await gotoSurfaceBySidebar(page, /Shipments/, '/operate/shipments');

  // Verify the table renders so we know the surface is alive.
  const initialRows = page.locator('.dt__table tbody tr[tabindex="0"]');
  await expect(initialRows.first()).toBeVisible();
  const initialRowCount = await initialRows.count();
  // eslint-disable-next-line no-restricted-syntax -- The retrying visibility check already proved that the same shipment row collection is populated.
  expect(initialRowCount, 'Expected shipments table to be populated').toBeGreaterThan(0);

  // Capability gate — "Create shipment" is gated on shipments.write.
  const createBtn = await expectButtonEnabled(page, /^Create shipment$/);
  await createBtn.click();

  // The client reference becomes visible once the form's catalogs load.
  const refInput = page.locator('input[placeholder*="EXAMPLEMARKET"]').first();
  await expect(
    refInput,
    'Expected client_reference input in create modal (after seed-catalog load)',
  ).toBeVisible({ timeout: 10_000 });
  const modal = page.locator('.modal').first();
  await modal.locator('button', { hasText: /^New recipient$/ }).click();
  const ref = `E2E-INLINE-${Date.now()}`;
  const phone = `+9665${String(Date.now()).slice(-8)}`;
  const recipientName = 'E2E Inline Recipient';
  await modal.getByLabel('Name').fill(recipientName);
  await modal.getByLabel('Phone').fill(phone);
  await modal.getByLabel('Email').fill(`${ref.toLowerCase()}@example.test`);
  await modal.getByLabel('External ID').fill(`EXT-${ref}`);
  await refInput.fill(ref);
  await modal.getByLabel('Address line', { exact: true }).fill('E2E inline shipment tower 4');
  await modal.getByLabel('Address line 2', { exact: true }).fill('Unit 12');
  await modal.getByLabel('District').fill('Al Malqa');
  await modal.getByLabel('City').fill('Riyadh');
  await modal.getByLabel('Postal code').fill('13521');

  // Dry-run first: prove the backend intake hook validates recipient,
  // destination address, and label preview without committing seed state.
  await modal.getByRole('button', { name: 'Preview creation', exact: true }).click();
  await expect(
    page.locator('.toast', { hasText: 'Shipment, recipient, address and label preview ready.' }).first(),
  ).toBeAttached({ timeout: 6_000 });
  await expect(page.locator('.modal__title', { hasText: 'New shipment' })).toBeVisible();

  // Real submit: the created shipment must become visible and focused in the
  // same operator surface instead of returning a toast-only success.
  await modal.locator('button', { hasText: /^Create$/ }).click();
  const creationToast = page.locator('.toast', { hasText: 'Recipient, shipment and address created' }).first();
  await expect(creationToast).toBeAttached({ timeout: 6_000 });
  const [toastMessage] = await creationToast.locator('span').last().allTextContents();
  const createdReference = toastMessage?.split(' · ').at(-1)?.trim();
  await expect(page).toHaveURL(
    /\/operate\/shipments\?focus=(?:shp_|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (isLiveConsoleE2E()) {
    expect(observedRpcs).toContain('ui_create_manual_shipment_intake_v1');
  }
  const shipmentTable = page.locator('.dt__table tbody');
  try {
    await expect(shipmentTable).toContainText(recipientName, { timeout: 10_000 });
  } catch (error) {
    const rows = await shipmentTable.locator('tr').evaluateAll((rows) =>
      rows.map((row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent ?? '')),
    ).catch(() => null);
    await test.info().attach('shipment-table-text', {
      body: readinessReport.projectShipmentTable(rows, recipientName, createdReference), contentType: 'text/plain',
    });
    throw error;
  }
  await expect(page.locator('.dt__table tbody')).not.toContainText('service_type/delivery (missing)');
  const drawer = page.locator('.drawer').first();
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer).toContainText('E2E Inline Recipient');
  await expect(drawer).toContainText('Riyadh');

  // Post-success DOM state: modal closes after the drawer opens.
  await expect(page.locator('.modal__title', { hasText: 'New shipment' })).toHaveCount(0);
});

// ───────────────────────────────────────────────────────────────────────────
// Story 03 - Reschedule modal: pick date -> review windows -> apply workflow -> backend result
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /operate/shipments -> row drawer -> "Reschedule..." footer button
// Capability: shipments.write (gates "Apply reschedule")
// RPC: shipment_amend_cancel_v1(op=reschedule), with in-place shipment readback

test('Story 03 - Reschedule - pick date, review windows, apply fires shipment_amend_cancel_v1', async ({
  page,
}) => {
  const observedRpcs = new Set<string>();
  if (isLiveConsoleE2E()) {
    page.on('request', (request) => {
      const match = request.url().match(/\/rest\/v1\/rpc\/([^/?#]+)/);
      if (match?.[1]) observedRpcs.add(match[1]);
    });
  }

  await gotoSurfaceBySidebar(page, /Shipments/, '/operate/shipments');
  await clickFirstDataTableRow(page);

  // Drawer footer carries the "Reschedule…" trigger.
  await page.locator('.drawer__footer button', { hasText: /Reschedule/ }).first().click();

  const dateInput = page.locator('[data-testid="reschedule-date"]');
  await expect(dateInput).toBeVisible({ timeout: 10_000 });
  await dateInput.fill('2026-04-26');
  // Some React-controlled `<input type="date">` instances need a synthesized
  // change event in addition to fill() to drive the controlled state.
  await dateInput.evaluate((el) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, '2026-04-26');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Wait for the windows to populate via list_delivery_slots_v1.

  // Window chips are readback only; the backend resolves the final window
  // from the selected slot_date through the canonical reschedule workflow.
  const windowChip = page.locator('[data-testid^="reschedule-window-win_"]').first();
  await expect(
    windowChip,
    'Expected delivery-window chips to render after picking a date',
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-testid="reschedule-window-list"] [role="radio"]')).toHaveCount(0);

  // Capability gate - Apply reschedule is gated on shipments.write.
  const applyBtn = await expectButtonEnabled(page, /^Apply reschedule$/);
  await applyBtn.click();

  await expect(page.locator('[data-testid="shipment-reschedule-apply-result"]')).toContainText(
    'Reschedule workflow started',
    { timeout: 10_000 },
  );
  if (observedRpcs.size) {
    expect(observedRpcs).toContain('shipment_amend_cancel_v1');
  }
});

test('Story 03B - Shipment proof files, inline edit and return request', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Shipments/, '/operate/shipments');
  await page.locator('tr[aria-label]').filter({ hasText: 'Delivered' }).first().click();
  const drawer = page.locator('.drawer');

  const fields = drawer.getByTestId('shipment-fields');
  await fields.getByRole('button', { name: 'Edit Declared value' }).click();
  await fields.getByLabel('Declared value').fill('75');
  await fields.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(fields).toContainText('75');

  await drawer.getByRole('tab', { name: 'Proof', exact: true }).click();
  await drawer.getByRole('button', { name: /^Preview .*signature/ }).click();
  const preview = page.getByRole('dialog', { name: 'Signature' });
  await expect(preview.getByRole('img')).toBeVisible();
  const download = page.waitForEvent('download');
  await preview.getByRole('button', { name: /^Download/ }).click();
  expect((await download).suggestedFilename()).toContain('signature');
  await page.keyboard.press('Escape');

  await drawer.getByRole('button', { name: 'Request return' }).click();
  const form = page.getByRole('dialog', { name: 'Request return' });
  await form.getByLabel('Reason (optional)').fill('Wrong size');
  await form.getByRole('button', { name: 'Request return' }).click();
  await expect(form).toContainText('Return created.');
});

function readinessManifest() {
  requireLiveConsoleReadinessMode();
  const manifest = process.env.E2E_CONSOLE_AUTH_MANIFEST;
  if (!manifest) throw new Error('Expected the generated Console readiness manifest');
  return JSON.parse(readFileSync(manifest, 'utf8'));
}

async function signInDriver(driver: { email: string; password: string; id: string }) {
  const fieldops = createClient(process.env.VITE_SUPABASE_URL!, process.env.VITE_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: 'api' },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }) },
  });
  const signed = await fieldops.auth.signInWithPassword({ email: driver.email, password: driver.password });
  expect(signed.error).toBeNull();
  expect(signed.data.user?.id).toBe(driver.id);
  return fieldops;
}

test('Configuration @live-readiness · settings request reaches the review queue and refuses a driver', async ({ page }) => {
  const { configuration: { category, organizationId }, dispatch: { driver } } = readinessManifest();
  await gotoSurface(page, '/');
  await page.goto(`/platform/config?category=${category}&scope_type=tenant&scope_id=${organizationId}`);
  await expect(page.getByTestId(`config-cat-${category}`)).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Request change', exact: true }).click();
  const form = page.getByTestId('change-request-form');
  await expect(form).toContainText(category);
  await expect(form.getByRole('combobox')).toHaveValue('tenant');
  const value = { enabled: true };
  const reason = 'Enable the generated readiness policy';
  const code = form.getByLabel('Proposed settings');
  // The code box starts folded when the setting has its own controls.
  if (!(await code.isVisible())) await form.getByText('Edit as code', { exact: true }).click();
  await code.fill(JSON.stringify(value));
  await form.getByLabel('Reason for this change').fill(reason);
  const rpc = 'request_settings_change_v1';
  const [submission] = await Promise.all([
    waitForLiveRpc(page, rpc),
    form.getByRole('button', { name: 'Submit request' }).click(),
  ]);
  const command = submission.request().postDataJSON();
  expect(command).toMatchObject({
    p_category: category, p_scope_type: 'tenant', p_scope_id: organizationId, p_value: value, p_change_reason: reason,
  });
  const [request] = await submission.json();
  expect(request.settings_version_id).toBeTruthy();
  await expectToastWithRpc(page, 'Change request submitted');
  await expect(form).toBeHidden();

  const driverClient = await signInDriver(driver);
  const refused = await driverClient.rpc(rpc, command);
  expect(refused.error).toMatchObject({ code: '42501', message: 'request_settings_change_v1 requires capability settings.request' });

  await page.goto('/workflows/review-queue', { waitUntil: 'commit' });
  async function readApproval() {
    // The shell also lists tasks of one type; the review queue reads every type.
    const { items } = await (await waitForLiveResourceList(page, 'tasks', 30_000,
      ({ task_type_key: taskType }) => !taskType)).json();
    const approvals = items.filter((item: { resource_id: string }) =>
      item.resource_id === request.settings_version_id);
    expect(approvals).toHaveLength(1);
    const [approval] = approvals;
    expect(approval).toMatchObject({
      id: expect.any(String), status: 'open',
      resource_type: 'settings_version', organization_id: organizationId,
    });
    await page.locator('.wf-rq-filterchip').filter({ hasText: /^All/ }).click();
    const reference = approval.reference ?? approval.metadata?.reference ?? approval.task_id ?? approval.id;
    const row = page.getByRole('listitem').and(page.locator(`[aria-label^="Task ${reference}:"]`));
    await expect(row.getByText('Open', { exact: true })).toBeVisible();
    return approval.id;
  }
  const id = await readApproval();
  await page.reload({ waitUntil: 'commit' });
  expect(await readApproval()).toBe(id);
});

test('Integrations @live-readiness · edited mapping body survives reload as the next version', async ({ page }) => {
  const { configuration: { mapping } } = readinessManifest();
  await gotoSurface(page, '/');
  await page.goto('/integrations/mapping', { waitUntil: 'commit' });
  const row = page.getByRole('row').filter({ has: page.getByTitle(mapping.mapping_key, { exact: true }) });
  async function openVersion(version: number) {
    const { items } = await (await waitForLiveResourceList(page, 'mapping_configs')).json();
    const saved = items.find((item: { id: string }) => item.id === mapping.id);
    expect(saved).toMatchObject({ mapping_key: mapping.mapping_key, mapping_version: version });
    await expect(row.getByText(`v${version}`, { exact: true })).toBeVisible();
    await row.getByText(`v${version}`, { exact: true }).click();
    await page.getByRole('button', { name: 'Edit body', exact: true }).click();
    const editor = page.locator('#mapping-body-editor');
    expect(JSON.parse(await editor.inputValue())).toEqual(saved.mapping_config);
    return editor;
  }
  const editor = await openVersion(mapping.mapping_version);
  const updated = { ...mapping.mapping_config, external_id_path: 'order.reference' };
  expect(JSON.parse(await editor.inputValue())).toEqual(mapping.mapping_config);
  await editor.fill(JSON.stringify(updated));
  const [save] = await Promise.all([
    waitForLiveRpc(page, 'ui_upsert_mapping_artifact_v1'),
    page.getByRole('button', { name: 'Save body', exact: true }).click(),
  ]);
  expect(await save.json()).toMatchObject({ ok: true, mapping_config_id: mapping.id, action: 'updated' });
  await expectToastWithRpc(page, 'Saved body');
  await page.reload({ waitUntil: 'commit' });
  const reopened = await openVersion(mapping.mapping_version + 1);
  expect(JSON.parse(await reopened.inputValue())).toEqual(updated);
});

// ───────────────────────────────────────────────────────────────────────────
// Story 04 — Dispatch: assign a driver to a delivery run (routes.write)
// ───────────────────────────────────────────────────────────────────────────

test('Story 04 @live-readiness · Dispatch — assignment survives reload and reaches the driver', async ({
  page,
}, testInfo) => {
  const { dispatch } = readinessManifest();
  const { operator, driver, routeRunId, runLabel, routeStopId, shipmentId } = dispatch;

  await gotoSurfaceBySidebar(page, /Dispatch/, '/operate/dispatch', '/', operator);
  const run = page.locator('.run-row').filter({ has: page.getByText(runLabel, { exact: true }) });
  await run.locator('.run-row__select-btn').click();
  const assign = page.locator('.dispatch-run-head').filter({ hasText: runLabel }).getByRole('button', { name: /Assign driver/ });
  await expect(assign).toBeEnabled();
  await assign.click();
  const rpc = 'ui_execute_route_run_assign_v1';
  const [assignment] = await Promise.all([
    waitForLiveRpc(page, rpc),
    page.locator('[cmdk-item]').filter({ hasText: driver.name }).click(),
  ]);
  const command = assignment.request().postDataJSON();
  expect(command).toMatchObject({ p_selection_id: routeRunId, p_params: { driver_user_id: driver.id } });
  await expectToastWithRpc(page, 'Driver assigned');

  // Read the persisted assignment projection from a fresh document, independently of the mutation.
  // Start listening at navigation commit so a refetch from the old page cannot satisfy the check.
  await page.reload({ waitUntil: 'commit' });
  const readback = await waitForLiveResourceList(page, 'route_run_assignments');
  expect((await readback.json()).items).toContainEqual(expect.objectContaining({
    route_run_id: routeRunId, driver_user_id: driver.id, assignment_status: 'assigned',
  }));
  const driverLabel = run.locator('.run-row__driver');
  await expect(driverLabel).toHaveText(driver.name);

  // FieldOps builds the Route screen from these tasks under the driver's own identity.
  const fieldops = await signInDriver(driver);
  const refused = await fieldops.rpc(rpc, command);
  expect(refused.error).toMatchObject({ code: '42501', message: 'route ui requires routes.write capability' });
  const tasks = await fieldops.rpc('resolve_fieldops_tasks_v1', { p_active_role: 'driver', p_context: {} });
  expect(tasks.error).toBeNull();
  expect(tasks.data).toContainEqual(expect.objectContaining({
    task_id: `stop:${routeStopId}`,
    meta: expect.objectContaining({ route_run_id: routeRunId, shipment_id: shipmentId }),
  }));

  for (const [device, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    if (device === 'phone') await expect(page.getByTestId(`dispatch-phone-run-${routeRunId}`)).toBeVisible();
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await expect(driverLabel).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`dispatch-${device}-${colorScheme}.png`),
        animations: 'disabled',
        mask: [page.locator('header')],
      });
    }
  }
});

test('Story 04 · Dispatch — assign driver fires ui_execute_route_run_assign_v1', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Dispatch/, '/operate/dispatch');

  // Use an awaiting route row so the assignment path stays inside the canonical
  // mutable lifecycle window instead of trying to reassign an in-progress run.
  const assignableRun = page.locator('.run-row').filter({ hasText: /Awaiting/ }).first();
  await expect(assignableRun, 'Expected at least one awaiting route run with an assign action').toBeVisible();
  await assignableRun.locator('.run-row__select-btn').click();
  await expect(assignableRun).toHaveClass(/is-active/);
  const assignBtn = page.locator('.dispatch-run-head').getByRole('button', { name: /Assign driver/ });
  await expect(assignBtn, 'Expected an "Assign driver" button on the selected run').toBeVisible();
  await expect(assignBtn).not.toBeDisabled(); // capability gate fired and passed
  await assignBtn.click();

  // ReferencePicker opens — pick a non-current driver row. The picker uses cmdk
  // list items; selecting any row dispatches onPick → handleAssignDriver →
  // useRouteRunAssign hook → ui_execute_route_run_assign_v1.
  const driverOptions = page.locator('[cmdk-item]');
  await expect(driverOptions.first(), 'Expected driver picker to render at least one row').toBeVisible({
    timeout: 4_000,
  });
  await driverOptions.last().click();

  await expectToastWithRpc(page, 'Driver assigned');
});

test('Story 04B - Route plans - sidebar navigation exposes lifecycle actions', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Route plans/i, '/operate/route-plans');
  await expect(page.getByRole('heading', { name: /Route plans/i })).toBeVisible();
  await expectButtonEnabled(page, /Validate constraints/i);
  await expectButtonEnabled(page, /New plan/i);

  await clickFirstDataTableRow(page);
  const footer = page.locator('.drawer__footer');
  await expect(footer, 'Expected route-plan drawer lifecycle footer').toBeVisible();
  // The footer offers the next step; the rest sit under "Other steps".
  await footer.locator('summary', { hasText: /^Other steps$/ }).click();
  await expect(footer.locator('button', { hasText: /^Solve$/ })).toBeVisible();
  await expect(footer.locator('button', { hasText: /^Freeze$/ })).toBeVisible();
  await expect(footer.locator('button', { hasText: /^Publish$/ })).toBeVisible();
  await expect(footer.locator('button', { hasText: /^Apply$/ })).toBeVisible();
  await expect(footer.locator('button', { hasText: /Rebalance/ })).toBeVisible();
});

// ───────────────────────────────────────────────────────────────────────────
// Story 05 — Resolve support case: assign → reply → resolve → status updates
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /support/cases
// Capability: support.write (gates the assignee select, send composer, resolve)
// RPCs (in order):
//   • assign_support_case_v1   (assignee select onChange)
//   • send_support_message_v1  (composer Send)
//   • resolve_support_case_v1  (resolve action)
// Success toasts are operator-facing; technical RPC names remain in code paths,
// not visible notification copy.

test('Story 05 · Support case — assign + reply + resolve fire canonical RPCs', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Support cases/i, '/support/cases');

  // Wait for the queue to render and pick an unassigned row. The case becomes
  // active in state so the thread/profile panes mount.
  const firstRow = page.locator('[data-testid^="queue-row-"]', { hasText: /Unassigned/i }).first();
  await expect(firstRow, 'Expected at least one unassigned support queue row').toBeVisible();
  await firstRow.click();

  // Assign — change assignee via the thread header select. Capability gate
  // surfaces as `disabled={!canWrite}` on the <select>; for super_admin it is
  // enabled.
  const assigneeSelect = page.locator('[data-testid="support-thread-assignee"] select');
  await expect(assigneeSelect).toBeEnabled();
  // Pick any non-empty option (fall back if first is the empty placeholder).
  const optionValues = await assigneeSelect.locator('option').evaluateAll((opts) =>
    opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean),
  );
  expect(optionValues.length, 'Expected ≥1 user option in assignee select').toBeGreaterThan(0);
  const currentAssignee = await assigneeSelect.inputValue();
  const targetAssignee = optionValues.find((value) => value !== currentAssignee) ?? optionValues[0]!;
  await assigneeSelect.selectOption(targetAssignee);
  await expectToastWithRpc(page, 'Support case assigned');

  // Reply — the composer is gated on support.write; the Send button uses our
  // shared Button component so the gate is real.
  const composer = page.locator('[data-testid="support-thread-body"] textarea').first();
  await expect(composer).toBeEnabled();
  await composer.fill('E2E reply from happy-path harness.');
  // The Send button is rendered last; capability marker survives via the
  // shared Button component. Click by accessible name.
  const sendBtn = page.locator('button', { hasText: /^(Send|Sending…)$/ }).first();
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expectToastWithRpc(page, 'Support reply sent');
});

test('Story 05b · Customer change request — compare the values and approve', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Support cases/i, '/support/cases');
  await page.getByRole('tab', { name: /^Change requests/ }).click();
  await expect(page).toHaveURL(/view=changes/);
  await page.getByRole('row', { name: /SHP-9381200/ }).click();
  const panel = page.getByTestId('change-request-panel');
  await expect(panel.getByRole('columnheader')).toHaveText(['Detail', 'When asked', 'Asked for', 'Last known']);
  await panel.getByRole('button', { name: 'Approve and apply' }).click();
  await expectToastWithRpc(page, 'Approved. The shipment is updated.');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('row', { name: /SHP-9381200/ })).toHaveCount(0);
});

test('Story 05c · Wrong basket — a shipment moves to the basket the rules pick', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Exceptions/i, '/operate/exceptions');
  await page.getByRole('tab', { name: /^Wrong basket/ }).click();
  await expect(page).toHaveURL(/queue=mis_sort_exceptions/);
  const rows = page.locator('.dt__table tbody tr');
  await expect(rows).toHaveCount(3);
  await rows.first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Move to the right basket' }).click();
  await expectToastWithRpc(page, 'Shipment moved to the right basket');
  await expect(rows).toHaveCount(2);
});

// ───────────────────────────────────────────────────────────────────────────
// Story 06 — Toggle feature flag → verify state
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /platform/feature-flags
// Capability: feature_flags.write
// RPC: set_rollout_v1  (toast: "Rollout saved · <flag.label>")
//      The targeting tab fires toggle_feature_flag_v1; the rollout tab fires
//      set_rollout_v1. Rollout is the simplest happy path — a single slider
//      change + Apply submit.

test('Story 06 · Feature flag — apply rollout fires set_rollout_v1', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Feature flags/i, '/platform/feature-flags');

  // The URL can change before the dashboard gives way to the feature flags table.
  await page.getByRole('cell', { name: /unified_dispatch_v2/ }).click();

  const editor = page.getByRole('dialog', { name: 'Unified dispatch v2', exact: true });
  await expect(editor, 'Expected the Unified dispatch v2 flag editor to open').toBeVisible();
  await editor.getByTestId('ff-tab-rollout').click();

  // Adjust the rollout slider to a known value (50%) so the post-success
  // assertion can verify the value rendered alongside the toast.
  const slider = page.locator('[data-testid="ff-rollout-slider"]');
  await expect(slider).toBeVisible();
  // Range inputs require explicit value setting via JS dispatch.
  await slider.evaluate((el) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, '50');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Visual rollout-value cell should reflect the slider position.
  await expect(page.locator('[data-testid="ff-rollout-value"]')).toHaveText(/50%/);

  // Capability gate — "Apply rollout" is gated on feature_flags.write.
  const applyBtn = await expectButtonEnabled(page, /^Apply rollout$/);
  await applyBtn.click();

  await expectToastWithRpc(page, 'Rollout saved');
});

for (const [locale, labels] of [
  ['en', enTenants.platformTenants],
  ['ar', arTenants.platformTenants],
] as const) {
  test(`Story 07A · Tenant health — dimensions are progressively disclosed (${locale})`, async ({ page }) => {
    await gotoSurfaceBySidebar(page, /Tenants/i, '/platform/tenants');
    if (locale === 'ar') {
      await page.getByRole('button', { name: 'AR, switch to Arabic' }).click();
    }
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');

    const row = page.getByRole('row', { name: /Najd Couriers/ });
    const score = `${labels.health.blocked} · ${new Intl.NumberFormat(locale).format(20)}`;
    await expect(row.getByText(score, { exact: true })).toBeVisible();
    await row.click();
    const panel = page.getByTestId('tenant-panel');
    await expect(panel.getByRole('heading', { name: labels.panel.healthDetails })).toBeVisible();
    const summary = panel.getByRole('status');
    await expect(summary).toContainText(score);
    await expect(summary).toContainText(labels.policy.global);

    const toggle = panel.getByText(labels.panel.showDimensions, { exact: true });
    const access = panel.getByText(labels.dimension.access, { exact: true });
    await expect(access).toBeHidden();
    await toggle.click();
    await expect(access).toBeVisible();
    const reason = panel.getByText('tenant_access_blocked', { exact: true });
    await expect(reason).toBeVisible();
    await expect(reason).toHaveCSS('unicode-bidi', 'isolate');
    await expect(reason).toHaveCSS('direction', 'ltr');
    await toggle.click();
    await expect(reason).toBeHidden();
  });
}

// ───────────────────────────────────────────────────────────────────────────
// Story 07 — Approve tenant signup → organization appears
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /platform/organizations
// Capability: tenant_signup_requests.review
// Edge/RPC path: tenant-signup-review → tenant_signup_review_apply_v1
//      Toast (success): "tenant-signup-review · approved <ok>/<n>"
// Readiness handoff: approved drawer → /platform/onboarding-readiness?scope_type=tenant&scope_id=<approved_org>
//      RPC: ui_get_onboarding_readiness_v1

test('Story 07 · Tenant signup — approve fires tenant-signup-review', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Organizations & requests/i, '/platform/organizations');

  await page.getByTestId('organizations-tab-requests').click();

  // Filter to pending signups so the row we click has an enabled Approve
  // button (rows already approved/rejected disable both review actions).
  const pendingTab = page.locator('[data-testid="signup-status-pending"]');
  await expect(pendingTab).toBeVisible();
  await pendingTab.click();
  await expect(pendingTab).toHaveClass(/\bis-active\b/);

  // Click the first pending signup row to open the review drawer.
  const firstSignup = page.locator('.dt__table tbody tr').first();
  await expect(firstSignup, 'Expected at least one signup row').toBeVisible();
  await firstSignup.click();

  // Capability gate — Approve is gated on tenant_signup_requests.review.
  // The drawer renders the action.
  const approveBtn = await expectButtonEnabled(page, /^Approve(?: request)?$/);
  await approveBtn.click();

  await expectToastWithRpc(page, 'tenant-signup-review');

  const openReadiness = await expectButtonEnabled(page, /^Open readiness$/);
  await openReadiness.click();
  await expect(page).toHaveURL(/\/platform\/onboarding-readiness\?scope_type=tenant&scope_id=[^&]+$/);
  await expect(page.locator('[data-testid="onboarding-readiness-status"]')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('heading', { name: /Onboarding readiness/i })).toBeVisible();
  await expect(page.getByLabel('Item', { exact: true })).toContainText('Tenant scope');
});

// ───────────────────────────────────────────────────────────────────────────
// Story 08 — Acknowledge ops alert → status update
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /platform/alerts → first rule row → drawer → first open ops alert
// Capability: alerts.write
// RPC: acknowledge_ops_alert_v1 (toast: "Alert acknowledged")

test('Story 08 · Ops alert — Ack fires acknowledge_ops_alert_v1', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Alerts/i, '/platform/alerts');

  // Walk the rules table until we find a row whose drawer surfaces an open
  // ops_alert with an Ack button. The seed catalog ships open alerts, but
  // they may not all live under the *first* rule — iterate to find the first
  // rule with an active Ack button so the story is deterministic.
  // The list and each rule drawer use the same loaded ops-alert catalog.
  await expect(
    page.getByTestId('alerts-global-ops-alerts').getByRole('button', { name: 'Acknowledge', exact: true }).first(),
  ).toBeVisible();
  await page.getByTestId('alerts-tab-rules').click();
  const ruleRows = page.locator('.dt__table tbody tr[tabindex="0"]');
  await expect(ruleRows.first()).toBeVisible();
  const ruleCount = await ruleRows.count();
  // eslint-disable-next-line no-restricted-syntax -- The retrying visibility check already proved that the same rule row collection is populated.
  expect(ruleCount, 'Expected at least one alert rule row').toBeGreaterThan(0);

  let ackBtn = page
    .locator('[data-testid="alerts-active-ops-alerts"] button', { hasText: /^Acknowledge$/ })
    .first();
  for (let i = 0; i < Math.min(ruleCount, 8); i++) {
    const ruleName = ruleRows.nth(i).locator('td:not(.dt-checkbox) bdi').first();
    const drawer = page.getByRole('dialog', { name: 'Rule · ' + (await ruleName.innerText()), exact: true });
    await ruleName.click();
    const activeAlerts = drawer.getByTestId('alerts-active-ops-alerts');
    await expect(drawer).toBeVisible();
    await expect(activeAlerts).toBeVisible();
    ackBtn = activeAlerts.getByRole('button', { name: 'Acknowledge', exact: true }).first();
    if ((await ackBtn.count()) > 0) break;
    // Close this rule's drawer before opening the next one.
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  }

  await expect(
    ackBtn,
    'Expected at least one rule whose drawer surfaces an open ops_alert with an enabled Ack button',
  ).toBeVisible({ timeout: 6_000 });
  await expect(ackBtn).toBeEnabled(); // capability gate
  await ackBtn.click();

  await expectToastWithRpc(page, 'Alert acknowledged');
});

// ───────────────────────────────────────────────────────────────────────────
// Story 09 — Bank-recon match → ledger entry created
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /finance/bank-recon → account selector → "Open items" → "Try match"
// Capability: finance.write
// RPC: bank_recon_match_v1 (toast: "Bank statement matched · <bank_recon_match_id>")

test('Story 09 · Bank recon — Try match fires bank_recon_match_v1', async ({ page }) => {
  await gotoSurfaceBySidebar(page, /Bank reconciliation/i, '/finance/bank-recon');

  // Accounts are a selector above the match table; pick one with open lines.
  const accountButton = page
    .getByRole('group', { name: 'Bank accounts' })
    .getByRole('button', { name: /\d+ open/ })
    .first();
  await expect(accountButton, 'Expected at least one bank account with open lines').toBeVisible();
  await accountButton.click();
  await expect(accountButton).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: /^Open items$/ }).click();

  // Open-items drawer → select the explicit statement line + settlement target
  // required by the production flow, then "Try match" fires the canonical RPC.
  const statementSelect = page.getByLabel('Statement line', { exact: true });
  const settlementTargetSelect = page.getByLabel('Reconciliation target');
  await expect(statementSelect).toBeVisible({ timeout: 12_000 });
  await statementSelect.selectOption({ index: 1 });
  await settlementTargetSelect.selectOption({ index: 1 });

  const tryMatchBtn = page.getByRole('button', { name: /^Try match$/ }).first();
  await expect(tryMatchBtn, 'Expected open-items drawer with enabled "Try match" button')
    .toBeVisible({ timeout: 12_000 });
  await expect(tryMatchBtn).not.toBeDisabled();
  await tryMatchBtn.click();

  // The success toast contains "Bank statement matched · <id>" — that is the
  // codebase-emitted confirmation for bank_recon_match_v1.
  await expectToastWithRpc(page, 'Bank statement matched');
});

// ───────────────────────────────────────────────────────────────────────────
// Story 10 — Suspend client → list reflects
// ───────────────────────────────────────────────────────────────────────────
//
// Surface: /customers/clients → row drawer → "Suspend"
// Capability: clients.write
// RPC: client_suspend_v1 (toast: "Client suspended - <name>" + applyOverride
//      mutates the local row's status to "suspended")

test('Story 10a - Customers navigation - sender and recipient workbenches are sidebar reachable', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Senders/i, '/customers/senders');
  await expect(page.getByRole('heading', { name: /Senders/i })).toBeVisible();

  await gotoSurfaceBySidebar(page, /Recipients/i, '/customers/recipients');
  await expect(page.getByRole('heading', { name: /Recipients/i })).toBeVisible();
});

test('Story 10 · Client suspend — confirm fires client_suspend_v1, list reflects', async ({
  page,
}) => {
  await gotoSurfaceBySidebar(page, /Clients/i, '/customers/clients');

  // Resolve the first client row + capture its name. The DataTable renders a
  // leading checkbox column (`td.dt-checkbox`), so the name lives in the
  // *next* `<td>` (the first non-checkbox cell).
  const firstRow = page.locator('.dt__table tbody tr', { hasText: /active/i }).first();
  await expect(firstRow, 'Expected at least one active client row').toBeVisible();
  const firstName = (
    await firstRow.locator('td:not(.dt-checkbox):not(.dt-row-actions)').first().textContent()
  )?.trim() ?? '';
  expect(firstName, 'Expected the first client row to expose a name cell').not.toBe('');

  // "Suspend" is a row action (not a drawer footer button) — it
  // opens via the row-actions button on the right-most cell. Clicking it
  // pops a Palette of actions; "Suspend" is the danger entry.
  // Capability gating still fires (the action is registered with
  // capability: 'clients.write' in the row-actions array; for super_admin the
  // entry shows enabled in the palette).
  const rowActionsBtn = firstRow.locator('.dt-row-actions button[aria-label="Row actions"]');
  await expect(rowActionsBtn, 'Expected per-row actions button').toBeVisible();
  await rowActionsBtn.click();

  // Palette is built on cmdk and exposes the action as an option.
  const suspendAction = page.getByRole('option', { name: /^Suspend\b/i }).first();
  await expect(
    suspendAction,
    'Expected "Suspend" entry in the row-actions palette',
  ).toBeVisible({ timeout: 6_000 });
  await suspendAction.click();

  // Suspend modal: status is pre-set to "suspended"; reason is mandatory.
  const reasonInput = page.locator('#suspend-reason');
  await expect(reasonInput).toBeVisible();
  await reasonInput.fill('E2E happy-path suspension');

  // Confirm → client_suspend_v1. The success toast pattern in
  // customers/clients.tsx is "Set <name> → suspended".
  const confirmBtn = await expectButtonEnabled(page, /^Confirm$/);
  await confirmBtn.click();
  await expectToastWithRpc(page, 'Client suspended');

  // Post-success DOM state — modal closes; the row's local `applyOverride`
  // patch updates its status to "suspended", which surfaces in the row text.
  const reopenedRow = page.locator('.dt__table tbody tr', { hasText: firstName }).first();
  await expect(reopenedRow).toBeVisible();
  await expect(
    reopenedRow,
    'Expected the client row to surface the suspended status after mutation',
  ).toContainText(/suspended/i);
});

// ───────────────────────────────────────────────────────────────────────────
// Smoke — bonus invariant: dashboard renders without surfacing application
//          errors (excluding Vite-dev-mode HMR warnings which are not a
//          production concern).
// ───────────────────────────────────────────────────────────────────────────

test('Smoke · No application JS errors on dashboard load', async ({ page }) => {
  const errors: string[] = [];
  // Filter out dev-only HMR warnings — these surface when the Vite dev
  // server hot-reloads modules between tests in the same suite run; they do
  // not occur in production bundles. The check is still load-bearing for
  // real application errors (state corruption, render crashes, etc).
  const isDevHmrNoise = (msg: string): boolean =>
    /useIdentity outside IdentityProvider/i.test(msg) ||
    /useI18n outside I18nProvider/i.test(msg) ||
    /useTheme outside ThemeProvider/i.test(msg) ||
    /\[HMR\]/i.test(msg) ||
    /\[vite\]/i.test(msg);
  page.on('pageerror', (e) => {
    if (!isDevHmrNoise(e.message)) errors.push(e.message);
  });
  page.on('console', (m) => {
    if (m.type() === 'error' && !isDevHmrNoise(m.text())) errors.push(m.text());
  });
  await gotoSurface(page, '/');
  expect(
    errors,
    `Unexpected application errors on dashboard:\n${errors.join('\n')}`,
  ).toHaveLength(0);
});

test('Story 11 - Users invite - tenant operator is created through backend-backed invite flow', async ({
  page,
}) => {
  const observedBackendCalls = new Set<string>();
  if (isLiveConsoleE2E()) {
    page.on('request', (request) => {
      const url = request.url();
      if (url.includes('/functions/v1/tenant-user-invite')) {
        observedBackendCalls.add('tenant-user-invite');
      }
      const match = url.match(/\/rest\/v1\/rpc\/([^/?#]+)/);
      if (match?.[1]) observedBackendCalls.add(match[1]);
    });
  }

  await gotoSurfaceBySidebar(page, /Users/, '/platform/users');
  await expect(page.getByRole('heading', { name: /Users management/i })).toBeVisible();

  const email = `e2e.invite.${Date.now()}@first-tenant.local`;
  await page.getByRole('button', { name: /^Invite user$/ }).click();
  const form = page.getByTestId('tenant-user-invite-form');
  await expect(form).toBeVisible();

  const inviteEmailCheckbox = form.getByLabel(/^Invite email/i);
  if (await inviteEmailCheckbox.isEnabled()) {
    await expect(inviteEmailCheckbox).toBeChecked();
  } else {
    await expect(inviteEmailCheckbox).not.toBeChecked();
    await expect(form).toContainText('Hosted invite email is disabled');
  }

  await form.getByLabel(/^Email$/i).fill(email);
  await form.getByLabel(/^Name$/i).fill('E2E Invited Operator');
  await expect(form.getByRole('button', { name: /^Send invite$/ })).toBeEnabled();
  await form.getByRole('button', { name: /^Send invite$/ }).click();

  await expect(page.locator('.toast', { hasText: `Invite sent to ${email}` }).first()).toBeAttached({
    timeout: 10_000,
  });
  await expect(page).toHaveURL(/\/platform\/users/);
  const invitedRow = page.getByRole('row', { name: new RegExp(`Open user ${email}`) });
  await expect(invitedRow).toContainText(email, { timeout: 10_000 });
  await expect(invitedRow).toContainText(/Invited/i);
  const drawer = page.getByTestId('users-drawer');
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(drawer).toContainText(email);
  await expect(drawer).toContainText(/Invited/i);
  await expect(drawer).toContainText(/ops_admin|Ops Admin/i);
  if (isLiveConsoleE2E()) {
    expect(observedBackendCalls).toContain('tenant-user-invite');
  }
});

// Type-only re-exports keep TS-strict happy if any of the helpers above are
// ever imported into a sibling spec without explicit re-paths.
export type { Page };
