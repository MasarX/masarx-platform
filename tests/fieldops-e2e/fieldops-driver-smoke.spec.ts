import { expect, test, type Locator, type Page, type Request, type Response, type TestInfo } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { AR_STRINGS, EN_STRINGS, formatFieldOpsReadbackState, type FieldOpsStrings, type LocaleCode } from '../../apps/fieldops/src/i18n';
import { MOBILE_V2_KV_KEYS } from '../../apps/fieldops/src/mobile-v2-display-prefs';
import { findMobileV2ItemById, parseMobileV2NavigationPayload } from '../../apps/fieldops/src/mobile-v2-navigation';
import { capturePersistedStopVariants, tabBarColor } from './helpers/persisted-stop-captures';
import { pickupAccessibleNamePattern } from './helpers/pickup-accessible-name';

const { connection, fieldopsPolicyCategories, fixtureDirectory, reason, seedHubPickup } = require('../../scripts/ci-hosted/fieldops-fixture.cjs');
const { setFixtureUserPolicyCapabilities, withFixtureAdminContext } = require('../integration/helpers/tenant-utils');
const {
  assertionValue, failureEvidence, opaqueId, policyScopes, proofMethods: proofEvidenceMethods, proofRefusal,
  recordCase: writeCase, sqlCode,
} = require('../../scripts/ci-hosted/fieldops-case-evidence.cjs');
const hosted = '@disposable-backend';
const policyCategories: readonly string[] = fieldopsPolicyCategories;
const driverPolicyCategories = policyCategories.filter(category => category !== 'mobile_loader_policy');

type Credentials = { id: string; email: string; password: string };
type Driver = {
  routeStopId: string;
  routeStopTaskId: string;
  routeRunId: string;
  shipmentId: string;
  trackingNumber: string;
  recipientOtp?: string;
  parcels: { id: string; barcode: string }[];
} & Credentials;
type DriverSession = 'a' | 'b' | 'failed-delivery' | 'damage-hold';
type Loader = Credentials & { bay: string };
type Supervisor = Credentials & { routeRunId: string; controlRouteRunId: string; controlOrganizationId: string };
type ParcelStatus = { code: string; status: string };
type StopDetailParcel = ParcelStatus & {
  id?: string;
  state?: string;
  reason_code?: string | null;
  closed_at?: string | null;
  hold_id?: string | null;
  hold_status?: string | null;
};
type ProofCheckpoint = { key: string; label: string; status: 'pending' | 'done' };
type HandoverMode = { id: string; label: string; value: string };
type DriverTask = { task_id: string };
type PolicyIds = { settings_id: string; settings_version_id: string };
type PolicyIdentity = PolicyIds & { scope_type: string; scope_id: string };
type RpcResult = { name: string; driver: DriverSession | 'rider' | 'supervisor'; status: number | null; code?: string; policy?: string;
  policyIdentity?: Partial<PolicyIdentity>; failure?: 'navigation-abort' | 'aborted' | 'network-error';
  scanRejection?: string };
type CaseEvidence = {
  drivers: [Driver, Driver];
  rpcs: RpcResult[];
  taskRows?: Partial<Record<LocaleCode, unknown[]>>;
  proof?: Record<string, unknown>;
  proofReadback?: Record<string, unknown>;
};

const proofRpc = 'submit_fieldops_proof_v1';
const incidentSubmitRpc = 'submit_fieldops_incident_v1';
const incidentReadbackRpc = 'resolve_fieldops_latest_incident_v1';
const returnReceivedRpc = 'mark_fieldops_return_received_v1';
const syncPolicyRpc = 'resolve_mobile_sync_policy';
const uiEventLogRpc = 'ui_log_events_v1';
const supervisorQueueRpc = 'resolve_fieldops_supervisor_queue_v1';
const supervisorDecisionRpc = 'submit_fieldops_supervisor_decision_v1';
const cashDropReadRpc = 'resolve_fieldops_cash_drop_v1';
const cashDropWriteRpc = 'sign_fieldops_cash_drop_v2';
const reconciliationReadRpc = 'resolve_fieldops_eor_v1';
const reconciliationWriteRpc = 'submit_fieldops_eod_recon_v2';
const tasksReadRpc = 'resolve_fieldops_tasks_v2';
const codReconciliationCase = 'cod-reconciliation';
const proofMethods: readonly string[] = [...proofEvidenceMethods, 'otp'];
const proofCases = ['proof-denied', 'proof-identity-denied', 'proof-persist'] as const;
const verifiedRecipientOtp = { entered: true, verified: true, code_length: 4 };

const observedRpcs = new Set([
  'ui_navigation_v1', 'resolve_fieldops_tasks_v1', tasksReadRpc, 'ui_route_run_execution_manifest_v1',
  'resolve_fieldops_stop_detail_v1', 'resolve_fieldops_pickups_v1', 'record_scan_event_v1', 'register_user_device_v1', 'open_ops_session_v1',
  'resolve_fieldops_returns_v1', returnReceivedRpc, syncPolicyRpc, uiEventLogRpc,
  'register_mobile_artifact_v1', proofRpc, incidentSubmitRpc, incidentReadbackRpc,
  'resolve_fieldops_onboarding_readback_v1', 'pass_fieldops_pre_shift_gate_v2',
  'auth_get_active_role_v1', 'auth_set_active_role_v1', supervisorQueueRpc, supervisorDecisionRpc,
  cashDropReadRpc, cashDropWriteRpc, reconciliationReadRpc, reconciliationWriteRpc,
]);
const observedPolicies = new Set([...policyCategories, 'mobile_attestation_policy']);
const scanRejections = new Map([
  ['api.record_scan_event_v1 requires tasks.complete permission', 'tasks-complete-denied'],
  ['record_scan_event_v1 requires tenant scope', 'tenant-scope-denied'],
  ['record_scan_event_v1 blocked by mobile_ingest_policy.enabled=false', 'ingest-disabled'],
  ['record_scan_event_v1 blocked by mobile_ingest_policy.accepted_event_types', 'ingest-event-type-denied'],
  ['record_scan_event_v1 blocked by scan_policy.enabled=false', 'scan-disabled'],
  ['record_scan_event_v1 blocked by scan_policy.accepted_scan_types', 'scan-type-denied'],
  ['Stop parcel scan requires a matching route stop and branch', 'stop-branch-mismatch'],
  ['Stop parcel scan requires access to the assigned stop', 'stop-access-denied'],
  ['Barcode does not match a parcel at this stop', 'parcel-mismatch'],
  ['Manual entry is unavailable for this scan under the resolved scan policy', 'manual-entry-denied'],
]);

const tasksTab = (page: Page) => page.getByRole('tab', { name: 'Tasks', exact: true });
const routeTab = (page: Page) => page.getByRole('tab', { name: 'Route', exact: true });
const routeStop = (page: Page, driver: Driver) =>
  page.getByRole('button', { name: `Stop 1, ${driver.trackingNumber}`, exact: true });
const scanSheet = (page: Page) => page.getByTestId('mobile-v2-stop-scan-done');
const artifactDir = () => join(process.env.RUNNER_TEMP!, 'fieldops-journey-evidence');
const sessionFile = (driver: DriverSession) => join(fixtureDirectory(), `driver-${driver}.json`);
const apiOrigin = () => new URL(connection().SUPABASE_URL).origin;

function fixture(): {
  drivers: [Driver, Driver]; organizationId: string; policies: Record<string, PolicyIds>; handoverMode: HandoverMode;
  branchId: string; clientId: string; senderId: string;
  failedDeliveryDriver: Driver;
  damageHoldDriver: Driver;
  loader: Loader;
  warehouseLoader: Credentials;
  otherLoader: Credentials;
  rider: Driver;
  riderPickup: Driver;
  otherPickup: Pick<Driver, 'trackingNumber' | 'routeStopId'>;
  supervisor: Supervisor;
} {
  return JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
}

function rpc(name: string) {
  const url = `${apiOrigin()}/rest/v1/rpc/${name}`;
  return (response: Response) => response.url() === url
    && response.request().method() === 'POST';
}

function rpcName(request: Request, origin: string) {
  const url = new URL(request.url());
  if (url.origin !== origin || request.method() !== 'POST') return undefined;
  return /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname)?.[1];
}

function requestPolicy(request: Request, name: string) {
  if (!name.startsWith('resolve_')) return undefined;
  const category = request.postDataJSON()?.p_category;
  if (typeof category === 'string' && observedPolicies.has(category)) return category;
  const scoped = name.slice('resolve_'.length).replace(/_v\d+$/, '');
  return observedPolicies.has(scoped) ? scoped : undefined;
}

function observeRpcs(page: Page, evidence: CaseEvidence, driver: RpcResult['driver'] = 'a') {
  const origin = apiOrigin();
  const requests = new WeakMap<Request, { result: RpcResult; navigation: number }>();
  let navigation = 0;
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigation++;
    const name = rpcName(request, origin);
    if (!name) return;
    const policy = requestPolicy(request, name);
    if (!policy && !observedRpcs.has(name)) return;
    const result: RpcResult = { name, driver, status: null, policy };
    requests.set(request, { result, navigation });
    evidence.rpcs.push(result);
  });
  page.on('response', response => {
    const result = requests.get(response.request())?.result;
    if (!result) return;
    result.status = response.status();
    if (response.ok()) return;
    void response.json().then(data => {
      if (typeof data?.code === 'string' && sqlCode.test(data.code)) result.code = data.code;
    }).catch(() => {});
  });
  page.on('requestfailed', request => {
    const attempt = requests.get(request);
    if (!attempt) return;
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') attempt.result.failure = 'network-error';
    else attempt.result.failure = navigation > attempt.navigation ? 'navigation-abort' : 'aborted';
  });
}

async function allowFixtureOrigins(page: Page, baseURL: string) {
  const allowed = [new URL(baseURL).origin, apiOrigin()];
  await page.context().route('**/*', async (route) => {
    const origin = new URL(route.request().url()).origin;
    if (allowed.includes(origin)) await route.continue();
    else await route.abort();
  });
}

async function submitFixturePassword(page: Page, user: Credentials, onSubmit?: () => void) {
  const email = page.getByTestId('mobile-signin-email');
  const password = page.getByTestId('mobile-signin-password');
  await expect(email).toBeVisible();
  await expect(password).toBeVisible();
  await email.fill(user.email);
  await password.fill(user.password);
  const submit = page.getByTestId('mobile-signin-submit');
  await expect(submit).toBeEnabled();
  onSubmit?.();
  const [auth] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === apiOrigin() && url.pathname === '/auth/v1/token'
        && url.searchParams.get('grant_type') === 'password' && response.request().method() === 'POST';
    }),
    submit.click(),
  ]);
  expect(auth.ok(), 'password sign-in succeeded').toBe(true);
  return auth;
}

/** Someone with several roles and none saved picks one first; start as a driver so the test can switch in More. */
async function signInWithSeveralRoles(page: Page, user: Credentials) {
  const [roleRead] = await Promise.all([
    page.waitForResponse(rpc('auth_get_active_role_v1')),
    submitFixturePassword(page, user),
  ]);
  if ((await roleRead.json()).switched_at) return;
  await page.getByRole('radio', { name: new RegExp(`^${EN_STRINGS.header.roles.driver}`) }).click();
  const [saved] = await Promise.all([
    page.waitForResponse(rpc('auth_set_active_role_v1')),
    page.getByRole('button', {
      name: EN_STRINGS.roleSelectScreen.startShiftAs.replace('{role}', EN_STRINGS.header.roles.driver), exact: true,
    }).click(),
  ]);
  expect(saved.ok(), 'first role choice saved').toBe(true);
}

async function signIn(page: Page, baseURL: string, driver: Driver, label: DriverSession) {
  await allowFixtureOrigins(page, baseURL);
  const api = apiOrigin();
  const endpoints = new Map([
    ['/auth/v1/token', 'auth'], ['/rest/v1/rpc/ui_context_v1', 'context'],
    ['/rest/v1/rpc/resolve_mobile_shell_policy', 'shellPolicy'],
    ['/rest/v1/rpc/ui_navigation_v1', 'navigation'], [`/rest/v1/rpc/${tasksReadRpc}`, 'tasks'],
  ]);
  const statuses: Record<string, number | string> = {};
  page.on('response', response => {
    const url = new URL(response.url());
    const endpoint = url.origin === api ? endpoints.get(url.pathname) : undefined;
    if (endpoint && response.request().method() === 'POST') statuses[endpoint] = response.status();
    if (!response.ok() && response.request().resourceType() === 'script') statuses.scriptFailure = response.status();
  });
  page.on('pageerror', error => {
    statuses.pageError = /SharedArrayBuffer/.test(error.message) ? 'shared-array-buffer'
      : /Minified React error #\d+/.exec(error.message)?.[0].match(/\d+$/)?.[0] ?? 'uncaught';
  });
  let stage = 'document';
  try {
    const document = await page.goto('/');
    statuses.document = document?.status() ?? 'missing';
    expect(document?.ok()).toBe(true);
    stage = 'password-form';
    await submitFixturePassword(page, driver, () => { stage = 'password-response'; });
    stage = 'driver-shell';
    await expect(tasksTab(page)).toBeVisible();
    await expect(page.getByText(driver.trackingNumber, { exact: true }).first()).toBeVisible();
    expect(statuses.tasks, 'authenticated tasks read succeeded').toBe(200);
    writeFileSync(sessionFile(label), JSON.stringify(await page.context().storageState()), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const hints = [
      ['Missing public configuration.', 'missing-public-configuration'],
      ['Failed to load app context.', 'context-failed'],
      ['FieldOps V2 is not enabled for this workspace.', 'shell-policy-disabled'],
    ] as const;
    const hint = (await Promise.all(hints.map(async ([text, hint]) =>
      await page.getByText(text, { exact: true }).count().catch(() => 0) ? hint : null))).find(Boolean) ?? null;
    mkdirSync(artifactDir(), { recursive: true });
    writeFileSync(join(artifactDir(), `auth-driver-${label}.json`),
      JSON.stringify({ stage, statuses, hint }) + '\n');
    throw error;
  }
}

async function readTasks(page: Page): Promise<DriverTask[]> {
  const [response] = await Promise.all([
    page.waitForResponse(rpc(tasksReadRpc)),
    page.goto('/').then(async () => expect(tasksTab(page)).toBeVisible()),
  ]);
  expect(response.ok(), 'authenticated tasks read succeeded').toBe(true);
  return response.json();
}

async function readStop(page: Page, driver: Driver, row: Locator) {
  await expect(row).toBeVisible();
  const stopDetail = rpc('resolve_fieldops_stop_detail_v1');
  const [response] = await Promise.all([
    page.waitForResponse(result => stopDetail(result)
      && result.request().postDataJSON().p_stop_id === driver.routeStopId),
    row.click(),
  ]);
  expect(response.ok(), 'assigned stop resolved').toBe(true);
  const detail = await response.json();
  expect(detail.id).toBe(driver.trackingNumber);
  expect(detail.trackingCode).toBe(driver.trackingNumber);
  expect(detail.meta).toEqual(expect.objectContaining({
    route_run_id: driver.routeRunId,
    shipment_id: driver.shipmentId,
    driver_user_id: driver.id,
  }));
  expect(detail.parcels.map((parcel: ParcelStatus) => parcel.code).sort())
    .toEqual(driver.parcels.map(parcel => parcel.barcode).sort());
  return detail as {
    parcels: StopDetailParcel[];
    proofChecklist: ProofCheckpoint[];
    closeout?: {
      state: string;
      reason_code: string | null;
      closed_at: string | null;
      allowed_actions: string[];
    };
  };
}

async function openStop(page: Page, driver: Driver, row: Locator): Promise<ParcelStatus[]> {
  const detail = await readStop(page, driver, row);
  return detail.parcels.map(({ code, status }) => ({ code, status }));
}

async function visibleParcels(page: Page, parcels: ParcelStatus[]) {
  for (const { code, status } of parcels) {
    await expect(page.getByRole('button', { name: `Parcel ${code} ${status}`, exact: true })).toBeVisible();
  }
}

function recordCase(project: string, name: string, result: 'PASS' | 'FAIL' | 'BLOCKED', blockedBy?: string,
  diagnostics?: Pick<CaseEvidence, 'rpcs' | 'taskRows'> & {
    proof?: unknown; proofReadback?: unknown; failure?: ReturnType<typeof failureEvidence>;
  },
  role = 'driver') {
  writeCase(artifactDir(), project, name, result, blockedBy, diagnostics, role);
}

async function phase(info: TestInfo, name: string, action: () => Promise<void>, evidence?: CaseEvidence, role = 'driver') {
  const diagnostics = (error?: unknown) => evidence && {
    rpcs: evidence.rpcs,
    taskRows: evidence.taskRows,
    proof: evidence.proof && assertionValue(evidence.proof, evidence.drivers),
    proofReadback: evidence.proofReadback && assertionValue(evidence.proofReadback, evidence.drivers),
    failure: error !== undefined ? failureEvidence(error, evidence.drivers) : undefined,
  };
  try {
    await test.step(name, action);
  } catch (error) {
    recordCase(info.project.name, name, 'FAIL', undefined, diagnostics(error), role);
    throw error;
  }
  recordCase(info.project.name, name, 'PASS', undefined, diagnostics(), role);
}

test('sign in both generated drivers through the web app', { tag: [hosted, '@auth'] }, async ({ browser, page, baseURL }, info) => {
  const { drivers: [driver, other] } = fixture();
  try {
    await phase(info, 'sign-in', async () => {
      await signIn(page, baseURL!, driver, 'a');
      const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
      try {
        await signIn(await context.newPage(), baseURL!, other, 'b');
      } finally {
        await context.close();
      }
    });
  } catch (error) {
    for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
      const cases = ['route-isolation', 'stop-readback', 'design-capture', 'driver-readiness'];
      cases.push('return-received');
      if (project.name === 'desktop-light') {
        cases.push('today-navigation', 'today-isolation', 'manual-scan', 'handheld-scan', 'denied-scan',
          ...proofCases, 'failed-delivery', 'incident-report', 'outbox-replay', codReconciliationCase);
        recordCase(project.name, 'rider-pickup', 'BLOCKED', 'sign-in', undefined, 'rider');
        recordCase(project.name, 'rider-delivery', 'BLOCKED', 'sign-in', undefined, 'rider');
        for (const category of driverPolicyCategories) cases.push(policyCaseName(category, 'a'), policyCaseName(category, 'b'));
        recordCase(project.name, 'loader-session', 'BLOCKED', 'sign-in', undefined, 'loader');
        recordCase(project.name, 'loader-load-reload', 'BLOCKED', 'sign-in', undefined, 'loader');
        for (const name of ['supervisor-sign-in', 'supervisor-decisions']) {
          recordCase(project.name, name, 'BLOCKED', 'sign-in', undefined, 'supervisor');
        }
      }
      for (const name of cases) recordCase(project.name, name, 'BLOCKED', 'sign-in');
    }
    throw error;
  }
});

test.beforeEach(async ({ page, baseURL }, info) => {
  if (info.project.name !== 'auth') await allowFixtureOrigins(page, baseURL!);
});

function policyCaseName(category: string, driver: 'a' | 'b') {
  return `policy-${category.replaceAll('_', '-')}-${driver}`;
}

async function responseRow(response: Response) {
  const body = await response.json().catch(() => null);
  return Array.isArray(body) ? body[0] : body;
}

async function assertTenantPolicy(page: Page, category: string, driver: 'a' | 'b', expected: PolicyIdentity,
  evidence: CaseEvidence) {
  const origin = apiOrigin();
  const [response] = await Promise.all([
    page.waitForResponse(async response => {
      const request = response.request();
      const name = rpcName(request, origin);
      if (!name?.startsWith('resolve_')) return false;
      const policy = requestPolicy(request, name);
      if (policy) return policy === category;
      // A scoped resolver may use a different RPC name. Bind it to the seeded policy row.
      return response.ok() && (await responseRow(response))?.settings_id === expected.settings_id;
    }, { timeout: 15_000 }),
    page.goto('/'),
  ]);
  const row = await responseRow(response);
  const id = (value: unknown) => typeof value === 'string' && opaqueId.test(value) ? value : undefined;
  const identity = {
    scope_type: policyScopes.has(row?.scope_type) ? row.scope_type : undefined,
    scope_id: id(row?.scope_id), settings_id: id(row?.settings_id), settings_version_id: id(row?.settings_version_id),
  };
  evidence.rpcs.push({
    name: rpcName(response.request(), origin)!, driver, status: response.status(), policy: category,
    code: !response.ok() && typeof row?.code === 'string' && sqlCode.test(row.code) ? row.code : undefined,
    policyIdentity: response.ok() ? identity : undefined,
  });
  expect(response.status()).toBe(200);
  expect(identity).toEqual(expected);
  expect(Boolean(row?.value && typeof row.value === 'object')).toBe(true);
}

for (const driver of ['a', 'b'] as const) {
  test.describe(`tenant policy reads for driver ${driver.toUpperCase()}`, () => {
    test.use({ storageState: async ({}, provideState) => { await provideState(sessionFile(driver)); } });
    for (const category of driverPolicyCategories) {
      const name = policyCaseName(category, driver);
      test(name, { tag: [hosted, '@policy'] }, async ({ page }, info) => {
        const { drivers, organizationId, policies } = fixture();
        const evidence: CaseEvidence = { drivers, rpcs: [] };
        const { settings_id, settings_version_id } = policies[category];
        await phase(info, name, async () => assertTenantPolicy(page, category, driver, {
          scope_type: 'tenant', scope_id: organizationId, settings_id, settings_version_id,
        }, evidence), evidence);
      });
    }
  });
}

async function assertRoute(page: Page, driver: Driver, other: Driver, tasks: { task_id: string }[]) {
  const ids = tasks.map(row => row.task_id).filter(id => id.startsWith('stop:'));
  expect(ids).toEqual([`stop:${driver.routeStopId}`]);
  await routeTab(page).click();
  await expect(routeStop(page, driver)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Stop \d+, / })).toHaveCount(1);
  await expect(routeStop(page, other)).toHaveCount(0);
}

test('each signed-in driver sees only their assigned stop', { tag: hosted }, async ({ browser, page, baseURL }, info) => {
  const evidence: CaseEvidence = { drivers: fixture().drivers, rpcs: [] };
  const [driver, other] = evidence.drivers;
  observeRpcs(page, evidence, 'a');
  try {
    await phase(info, 'route-isolation', async () => {
      await assertRoute(page, driver, other, await readTasks(page));
      const { viewport, hasTouch, colorScheme } = info.project.use;
      const otherContext = await browser.newContext({
        baseURL, viewport, hasTouch, colorScheme, serviceWorkers: 'block', storageState: sessionFile('b'),
      });
      try {
        const otherPage = await otherContext.newPage();
        observeRpcs(otherPage, evidence, 'b');
        await allowFixtureOrigins(otherPage, baseURL!);
        await assertRoute(otherPage, other, driver, await readTasks(otherPage));
      } finally {
        await otherContext.close();
      }
    }, evidence);
  } catch (error) {
    recordCase(info.project.name, 'stop-readback', 'BLOCKED', 'route-isolation');
    throw error;
  }
  await phase(info, 'stop-readback', async () => {
    if (info.project.name === 'desktop-light') await recordStopDetailCatalog();
    const parcels = await openStop(page, driver, routeStop(page, driver));
    await visibleParcels(page, parcels);
  }, evidence);
});

test('counter staff release a queued pickup and read back the saved release', { tag: [hosted, '@proof'] }, async ({ browser, baseURL }, info) => {
  // The project's storageState is driver A's session and newContext inherits it; the counter operator starts signed out.
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block', storageState: { cookies: [], origins: [] } });
  const name = 'hub-pickup-release';
  const db = new Client({ connectionString: connection().DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
  try {
    const pickup = await seedHubPickup(fixture());
    const page = await context.newPage();
    await allowFixtureOrigins(page, baseURL!);
    await page.goto('/');
    await page.getByTestId('mobile-signin-email').fill(pickup.email);
    await page.getByTestId('mobile-signin-password').fill(pickup.password);
    await page.getByTestId('mobile-signin-submit').click();

    const openQueue = async () => {
      await page.getByRole('button', { name: 'Open menu', exact: true }).click();
      await page.getByRole('link', { name: 'Hub Pickup', exact: true }).click();
    };
    await openQueue();
    await expect(page.getByText(pickup.customer, { exact: true })).toBeVisible();
    const localizedCode = pickup.code.replace(/[0-9]/g, (digit: string) => '٠١٢٣٤٥٦٧٨٩'.charAt(Number(digit)));
    await page.getByRole('textbox', { name: EN_STRINGS.hubPickupScreen.otpInputA11y }).fill(localizedCode);
    const release = page.getByRole('button', { name: 'Release 1 parcel' });
    await expect(release).toHaveText('Release 1 parcel');
    await expect(page.getByRole('button', { name: 'Send a new code' })).toBeVisible();
    const [response] = await Promise.all([
      page.waitForResponse(rpc('release_fieldops_hub_pickup_v1')),
      release.click(),
    ]);
    expect(response.ok(), 'Release request succeeded').toBe(true);
    expect(await response.json()).toMatchObject({ ok: true, state: 'released', queue_id: pickup.queueId });

    await page.goto('/');
    await openQueue();
    await expect(page.getByText(EN_STRINGS.hubPickupScreen.emptyTitle, { exact: true })).toBeVisible();
    await db.connect();
    const { rows: [saved] } = await db.query(`SELECT h.released_by = $2 AS correct_actor,
      h.released_at IS NOT NULL AS released, d.decision_outcome AS outcome, s.status AS shipment_status
      FROM public.fieldops_hub_pickups h JOIN public.decision_log d
        ON d.id = h.decision_log_id AND d.organization_id = h.organization_id
      JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
      WHERE h.id = $1`, [pickup.queueId, pickup.actor]);
    expect(saved).toEqual({ correct_actor: true, released: true, outcome: 'released', shipment_status: 'delivered' });
    writeCase(artifactDir(), info.project.name, name, 'PASS', undefined, undefined, 'counter');
  } catch (error) {
    writeCase(artifactDir(), info.project.name, name, 'FAIL', undefined,
      { failure: failureEvidence(error, fixture().drivers) }, 'counter');
    throw new Error('Hosted hub pickup case failed');
  } finally {
    await Promise.all([db.end(), context.close()]);
  }
});

test('Today shows driver A only their assigned stop', { tag: [hosted, '@today'] }, async ({ page }, info) => {
  const evidence: CaseEvidence = { drivers: fixture().drivers, rpcs: [] };
  const [driver, other] = evidence.drivers;
  observeRpcs(page, evidence, 'a');
  try {
    await phase(info, 'today-navigation', async () => {
      await readTasks(page);
      await page.getByRole('button', { name: 'Open menu', exact: true }).click();
      const today = page.getByRole('link', { name: 'Today', exact: true });
      await expect(today).toBeVisible();
      await today.click();
      await expect(page.getByText("Today's route", { exact: true })).toBeVisible();
    }, evidence);
  } catch (error) {
    recordCase(info.project.name, 'today-isolation', 'BLOCKED', 'today-navigation');
    throw error;
  }
  await phase(info, 'today-isolation', async () => {
    await expect(page.getByRole('button', {
      name: EN_STRINGS.today.continueA11y.replace('{seq}', '1'), exact: true,
    })).toBeVisible();
    await expect(page.getByText(driver.trackingNumber, { exact: true })).toBeVisible();
    await expect(page.getByText(other.trackingNumber, { exact: true })).toHaveCount(0);
  }, evidence);
});

async function measureTaskRows(page: Page, driver: Driver, locale: LocaleCode) {
  const strings = locale === 'ar' ? AR_STRINGS : EN_STRINGS;
  await expect(page.getByRole('textbox', { name: strings.tasksScreen.searchLabel, exact: true })).toBeVisible();
  const rows = page.getByTestId('mobile-v2-task-row');
  await expect(rows.getByTestId('mobile-v2-task-tracking-code')
    .and(page.getByText(driver.trackingNumber, { exact: true }))).toBeVisible();
  return rows.evaluateAll(elements => elements.map(row => {
    const title = row.querySelector('[data-testid="mobile-v2-task-title"]');
    const code = row.querySelector<HTMLElement>('[data-testid="mobile-v2-task-tracking-code"]');
    const leading = row.firstElementChild;
    if (!title || !code || !leading) throw new Error('Expected a task title, tracking code, and leading icon');

    const rowBox = row.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    const codeBox = code.getBoundingClientRect();
    const codeStyle = getComputedStyle(code);
    return {
      titleWidth: titleBox.width,
      codeWidth: codeBox.width,
      codeFullyVisible: codeStyle.visibility === 'visible' && codeBox.width > 0 && codeBox.height > 0
        && codeBox.left >= rowBox.left && codeBox.right <= rowBox.right
        && codeBox.top >= rowBox.top && codeBox.bottom <= rowBox.bottom
        && code.scrollWidth <= code.clientWidth && code.scrollHeight <= code.clientHeight,
      leadingIconOnRight: leading.getBoundingClientRect().left >= titleBox.right,
      codeDirection: codeStyle.direction,
    };
  }));
}

test('capture the signed-in driver shell', { tag: hosted }, async ({ page }, info) => {
  const { drivers } = fixture();
  const [driver] = drivers;
  const evidence: CaseEvidence = { drivers, rpcs: [] };
  await phase(info, 'design-capture', async () => {
    await readTasks(page);
    const dark = info.project.name.endsWith('-dark');
    await page.getByRole('tab', { name: 'More', exact: true }).click();
    await page.getByRole('button', { name: dark ? 'Theme dark' : 'Theme light' }).click();
    await tasksTab(page).click();
    const tablist = page.getByRole('tablist');
    const background = tabBarColor(dark ? 'dark' : 'light');
    await expect(tablist).toHaveCSS('background-color', background);
    const tracking = page.getByText(driver.trackingNumber, { exact: true });
    await expect(tracking.first()).toBeVisible();
    const task = page.getByRole('button').filter({ has: tracking });
    await expect(task.getByText('2 boxes', { exact: true })).toBeVisible();
    mkdirSync(artifactDir(), { recursive: true });
    await page.screenshot({ path: join(artifactDir(), `${info.project.name}.png`), animations: 'disabled' });

    const en = await measureTaskRows(page, driver, 'en');
    // The signed-in V2 shell hydrates locale from its saved display preference.
    await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
    await page.reload();
    const ar = await measureTaskRows(page, driver, 'ar');
    const taskRows: NonNullable<CaseEvidence['taskRows']> = {};
    evidence.taskRows = taskRows;
    for (const [locale, rows] of Object.entries({ en, ar })) {
      taskRows[locale] = rows.map(row => assertionValue({
        titleWidth: row.titleWidth,
        codeWidth: row.codeWidth,
        codeFullyVisible: Number(row.codeFullyVisible),
        leadingIconOnRight: Number(row.leadingIconOnRight),
        codeDirection: Number(row.codeDirection === 'ltr'), // 1 for LTR, 0 for RTL.
      }, drivers));
      expect(rows.length, `${locale} task rows to measure`).toBeGreaterThan(0);
      for (const [index, row] of rows.entries()) {
        const label = `${locale} task row ${index + 1}`;
        expect(row.titleWidth, `${label} title width >= tracking code width`).toBeGreaterThanOrEqual(row.codeWidth);
        expect(row.codeFullyVisible, `${label} full tracking code inside the row`).toBe(true);
        if (locale === 'ar') {
          expect(row.leadingIconOnRight, `${label} leading icon on the right`).toBe(true);
          expect(row.codeDirection, `${label} tracking code reads left to right`).toBe('ltr');
        }
      }
    }
    await expect(tablist).toHaveCSS('background-color', background);
    await page.screenshot({ path: join(artifactDir(), `${info.project.name}-ar.png`), animations: 'disabled' });
  }, evidence);
});

function disposableDatabase() {
  return new Client({
    connectionString: connection().DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
}

test.describe('warehouse parcel load confirmation', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('loads parcels through Scan-out and verifies their warehouse scope after reload', {
    tag: [hosted, '@scan'],
  }, async ({ page, baseURL }, info) => {
    const { drivers, warehouseLoader: loader, otherLoader, organizationId, branchId, policies } = fixture();
    const [driver, otherDriver] = drivers;
    const { SUPABASE_ANON_KEY: apiKey } = connection();
    const recordLoad = 'record_scan_event_v1';
    const name = 'loader-load-reload';
    const db = disposableDatabase();

    try {
      await db.connect();
      // Warehouse RBAC scopes the writes. Mobile navigation checks a separate per-user policy.
      await setFixtureUserPolicyCapabilities(db, organizationId, loader.id,
        ['tasks.read', 'loader.home.read', 'scan_events.write']);
      await allowFixtureOrigins(page, baseURL!);
      await page.goto('/');
      const expectedLoaderPolicy = policies.mobile_loader_policy;
      let loaderPolicyRow: Awaited<ReturnType<typeof responseRow>>;
      const loaderPolicyResponse = page.waitForResponse(async response => {
        if (!rpc('resolve_mobile_loader_policy_v1')(response) || !response.ok()) return false;
        const row = await responseRow(response);
        const matches = row?.scope_type === 'tenant'
          && row?.scope_id === organizationId
          && row?.settings_id === expectedLoaderPolicy.settings_id
          && row?.settings_version_id === expectedLoaderPolicy.settings_version_id;
        if (matches) loaderPolicyRow = row;
        return matches;
      });
      const [navigation, loaderPolicy, auth] = await Promise.all([
        page.waitForResponse(rpc('ui_navigation_v1')),
        loaderPolicyResponse,
        submitFixturePassword(page, loader),
      ]);
      expect(navigation.ok(), 'warehouse mobile navigation read succeeded').toBe(true);
      const sections = parseMobileV2NavigationPayload(await navigation.json());
      expect(findMobileV2ItemById(sections, 'mobile-loader-today')).toMatchObject({ disabledReason: null });
      const { access_token: loaderToken } = await auth.json();
      expect(loaderToken, 'loader auth response must include a non-empty access token')
        .toEqual(expect.stringMatching(/\S+/));
      expect(loaderPolicy.status(), 'loader policy read succeeded').toBe(200);
      expect(loaderPolicyRow).toMatchObject({
        scope_type: 'tenant', scope_id: organizationId,
        settings_id: expectedLoaderPolicy.settings_id,
        settings_version_id: expectedLoaderPolicy.settings_version_id,
        value: expect.any(Object),
      });
      await page.getByRole('tab', { name: 'More', exact: true }).click();
      const [selected] = await Promise.all([
        page.waitForResponse(rpc('auth_set_active_role_v1')),
        page.getByRole('button', { name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles.loader), exact: true }).click(),
      ]);
      expect(selected.ok()).toBe(true);
      expect(await selected.json()).toMatchObject({ active_role: 'loader', organization_id: organizationId });

      const api = (token: string, rpcName: string, data: object) => page.request.post(
        `${apiOrigin()}/rest/v1/rpc/${rpcName}`, {
          data,
          headers: {
            apikey: apiKey, Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json', 'Accept-Profile': 'api', 'Content-Profile': 'api',
          },
          maxRedirects: 0,
        },
      );
      const manifest = async () => {
        const response = await api(loaderToken, 'ui_route_run_execution_manifest_v1', { p_route_run_id: driver.routeRunId });
        const body = await response.text();
        expect(response.ok(), `warehouse manifest read failed (${response.status()}): ${body}`).toBe(true);
        return JSON.parse(body);
      };
      const scan = (barcode: string) => ({
        organization_id: organizationId, branch_id: branchId, route_run_id: driver.routeRunId,
        route_stop_id: driver.routeStopId, scan_type: 'load', barcode,
        idempotency_key: `warehouse-load-${driver.routeRunId}-${barcode}`,
      });
      const loadRows = async () => (await db.query(
        `SELECT id, actor_user_id, organization_id, branch_id, route_stop_id, barcode
         FROM public.scan_events WHERE route_run_id = $1 AND scan_type = 'load' ORDER BY barcode`,
        [driver.routeRunId],
      )).rows;

      const before = await manifest();
      expect(before.load_manifest.parcels.map((parcel: ParcelStatus) => parcel.status))
        .toEqual(driver.parcels.map(() => 'pending'));
      await test.step('Out-of-scope actors cannot add a scan', async () => {
        const beforeDenied = await loadRows();
        for (const actor of [otherDriver, otherLoader]) {
          const deniedActorAuth = await page.request.post(`${apiOrigin()}/auth/v1/token?grant_type=password`, {
            data: { email: actor.email, password: actor.password },
            headers: { apikey: apiKey },
            maxRedirects: 0,
          });
          expect(deniedActorAuth.ok(), 'generated denied actor signed in').toBe(true);
          const { access_token: token } = await deniedActorAuth.json();
          const denied = await api(token, recordLoad, { p_scan: scan(driver.parcels[0].barcode) });
          expect(denied.status()).toBe(403);
          expect(await denied.json()).toMatchObject({
            code: '42501', message: 'Route load scan requires an active warehouse assignment',
          });
        }
        expect(await loadRows()).toEqual(beforeDenied);
      });

      const barcodeInput = page.getByTestId('mobile-v2-loader-barcode-input');
      const openLoad = async (home: string, strings: FieldOpsStrings) => {
        await page.getByRole('tab', { name: home, exact: true }).click();
        await page.getByRole('button', { name: strings.loaderToday.scanOut }).click();
        await page.getByRole('radio', { name: strings.loaderScan.actions.load, exact: true }).click();
        await expect(barcodeInput).toBeVisible();
      };
      await openLoad('Loader Home', EN_STRINGS);
      for (const parcel of driver.parcels) {
        await barcodeInput.fill(parcel.barcode);
        await page.getByTestId('mobile-v2-loader-add-barcode').click();
        await expect(page.getByText(parcel.barcode.toUpperCase(), { exact: true })).toBeVisible();
      }

      // FieldOps confirms the batch only once the entire route is ready for departure.
      const barcodes = driver.parcels.map(parcel => parcel.barcode.toUpperCase());
      const submit = page.getByTestId('mobile-v2-loader-submit-scans');
      const isLoad = rpc(recordLoad);
      const [responses] = await Promise.all([
        Promise.all(barcodes.map(barcode => page.waitForResponse(response =>
          isLoad(response) && response.request().postDataJSON().p_scan.barcode === barcode,
        ))),
        submit.click(),
      ]);
      const receipts = [];
      for (const [index, response] of responses.entries()) {
        expect(response.ok(), 'warehouse parcel load write succeeded').toBe(true);
        const [row] = await response.json();
        expect(row).toMatchObject({ created: true, scan_event_id: expect.stringMatching(opaqueId) });
        receipts.push({
          id: row.scan_event_id, actor_user_id: loader.id, organization_id: organizationId,
          branch_id: branchId, route_stop_id: driver.routeStopId, barcode: barcodes[index],
        });
      }
      await expect(submit).toHaveAccessibleName(EN_STRINGS.loaderScan.scansConfirmed);
      await expect(submit).toBeDisabled();
      await expect(page.getByText(EN_STRINGS.loaderScan.confirmed, { exact: true })).toHaveCount(driver.parcels.length);
      for (const barcode of barcodes) {
        await expect(page.getByText(barcode, { exact: true })).toBeVisible();
      }

      await test.step('Reload and read both the manifest and persisted scan rows', async () => {
        await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
        const [reloaded] = await Promise.all([
          page.waitForResponse(rpc('resolve_fieldops_loader_today_v1')),
          page.reload(),
        ]);
        expect(reloaded.ok(), 'loader role read succeeded after reload').toBe(true);
        await openLoad('رئيسية عامل التحميل', AR_STRINGS);
        const readback = await manifest();
        expect(readback).toMatchObject({
          organization_id: organizationId, branch_id: branchId, route_run_id: driver.routeRunId,
          scan_out: { ready_for_departure: true },
        });
        expect(readback.load_manifest.parcels).toHaveLength(driver.parcels.length);
        expect(readback.load_manifest.parcels).toEqual(expect.arrayContaining(driver.parcels.map(parcel =>
          expect.objectContaining({ shipment_box_id: parcel.id, barcode: parcel.barcode, status: 'scanned' }),
        )));
        expect(await loadRows()).toEqual(receipts.sort((left, right) => left.barcode.localeCompare(right.barcode)));
      });
      writeCase(artifactDir(), info.project.name, name, 'PASS', undefined, {
        proof: { organizationId, branchId, actorUserId: loader.id, routeRunId: driver.routeRunId,
          confirmedParcels: receipts.length, deniedActors: 2 },
      }, 'loader');
    } catch (error) {
      writeCase(artifactDir(), info.project.name, name, 'FAIL', undefined, {
        failure: failureEvidence(error, drivers),
      }, 'loader');
      throw error;
    } finally {
      await db.end();
    }
  });
});

test.describe('warehouse loader', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('select the loader role and reopen its persisted warehouse session', {
    tag: [hosted, '@loader-session'],
  }, async ({ page }, info) => {
    const { drivers, loader, organizationId } = fixture();
    await phase(info, 'loader-session', async () => {
      await page.goto('/');
      await submitFixturePassword(page, loader);
      const openMore = (name: string) => page.getByRole('tab', { name, exact: true }).click();
      await openMore('More');
      const chooseRole = (role: keyof typeof EN_STRINGS.header.roles) => page.getByRole('button', {
        name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles[role]), exact: true,
      });
      await expect(chooseRole('loader')).toBeVisible();
      await expect(chooseRole('driver')).toHaveCount(0);
      await expect(chooseRole('rider')).toHaveCount(0);
      await expect(chooseRole('supervisor')).toHaveCount(0);
      const [selected] = await Promise.all([
        page.waitForResponse(rpc('auth_set_active_role_v1')),
        chooseRole('loader').click(),
      ]);
      expect(selected.ok(), 'loader role selection succeeded').toBe(true);
      expect(await selected.json()).toMatchObject({
        ok: true, active_role: 'loader', organization_id: organizationId,
      });

      const start = page.getByTestId('mobile-v2-start-loader-session');
      await expect(start).toBeEnabled();
      const [opened] = await Promise.all([
        page.waitForResponse(rpc('open_ops_session_v1')), start.click(),
      ]);
      expect(opened.ok(), 'warehouse scan session opened').toBe(true);
      const session = await responseRow(opened);
      const sessionId = session?.ops_session_id;
      expect(sessionId).toMatch(opaqueId);
      await expect(page.getByText(sessionId, { exact: true })).toBeVisible();

      const [roleRead] = await Promise.all([
        page.waitForResponse(rpc('auth_get_active_role_v1')), page.reload(),
      ]);
      expect(roleRead.ok(), 'persisted role read succeeded').toBe(true);
      expect(await roleRead.json()).toMatchObject({ active_role: 'loader', assigned_roles: ['loader'] });
      await openMore('More');
      await expect(page.getByText(sessionId, { exact: true })).toBeVisible();
      await expect(start).toBeDisabled();

      const db = disposableDatabase();
      await db.connect();
      try {
        const { rows } = await db.query(
          `SELECT s.id, s.actor_user_id, s.organization_id, d.user_id AS device_owner,
                  s.status, s.session_type, s.metadata->>'bay' AS bay
             FROM public.ops_sessions s JOIN public.user_devices d
               ON d.id = s.device_id AND d.organization_id = s.organization_id
            WHERE s.id = $1`,
          [sessionId],
        );
        expect(rows).toEqual([{
          id: sessionId, actor_user_id: loader.id, organization_id: organizationId, device_owner: loader.id,
          status: 'open', session_type: 'warehouse_scan', bay: loader.bay,
        }]);
      } finally {
        await db.end();
      }

      mkdirSync(artifactDir(), { recursive: true });
      const viewport = page.viewportSize()!;
      for (const [language, more, strings] of [
        ['en', 'More', EN_STRINGS], ['ar', 'المزيد', AR_STRINGS],
      ] as const) {
        if (language === 'ar') {
          await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
          await page.reload();
          await openMore(more);
        }
        for (const theme of ['light', 'dark'] as const) {
          const themeLabel = strings.more.themeA11y.replace('{theme}', strings.more.themeNames[theme]);
          await page.getByRole('button', { name: themeLabel, exact: true }).click();
          await expect(page.getByRole('tablist')).toHaveCSS('background-color',
            tabBarColor(theme));
          for (const [size, dimensions] of [
            ['desktop', viewport], ['phone', { width: 390, height: 844 }],
          ] as const) {
            await page.setViewportSize(dimensions);
            const active = page.getByText(strings.more.loaderSessionActive, { exact: true });
            await active.scrollIntoViewIfNeeded();
            await expect(active).toBeInViewport();
            await page.screenshot({
              path: join(artifactDir(), `loader-session-${size}-${theme}-${language}.png`),
              animations: 'disabled',
            });
          }
        }
      }
    }, { drivers, rpcs: [] }, 'loader');
  });
});

test.describe('supervisor approvals', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('persist clarification and approval in the supervisor queue', { tag: [hosted, '@proof'] }, async ({ page }, info) => {
    const { drivers, supervisor, organizationId } = fixture();
    const { routeRunId } = supervisor;
    const evidence: CaseEvidence = { drivers, rpcs: [] };
    const reference = `RUN-${routeRunId.slice(0, 8)}`;
    const clarificationReason = 'Confirm the scheduled departure time.';
    const approvalReason = 'The scheduled departure time is confirmed.';
    const more = page.getByRole('tab', { name: 'More', exact: true });
    const supervisorRead = (name: string) => (response: Response) => rpc(name)(response)
      && response.request().postDataJSON()?.p_active_role === 'supervisor';
    const queueRead = supervisorRead(supervisorQueueRpc);
    const roleRead = rpc('auth_get_active_role_v1');

    async function openApprovals(locale: LocaleCode) {
      const tab = locale === 'ar' ? 'رئيسية المشرف' : 'Supervisor Home';
      const copy = (locale === 'ar' ? AR_STRINGS : EN_STRINGS).supervisorQueue;
      await page.getByRole('tab', { name: tab, exact: true }).click();
      await expect(page.getByText(copy.title, { exact: true })).toBeVisible();
    }

    async function reloadApprovals(locale: LocaleCode, state: SupervisorState, runId = routeRunId) {
      // Wait for the new document so the submit-triggered refetch cannot satisfy these reads.
      const navigation = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
      const [role, queue] = await Promise.all([
        navigation.then(() => page.waitForResponse(roleRead)),
        navigation.then(() => page.waitForResponse(queueRead)),
        page.reload(),
      ]);
      expect(role.status(), 'persisted role read').toBe(200);
      expect(await role.json()).toMatchObject({
        active_role: 'supervisor', assigned_roles: ['supervisor'], organization_id: organizationId,
      });
      await assertSupervisorReads(queue, state, runId);
      await openApprovals(locale);
    }

    async function decide(locale: LocaleCode, action: SupervisorAction, note: string, runId = routeRunId): Promise<string> {
      const copy = (locale === 'ar' ? AR_STRINGS : EN_STRINGS).supervisorQueue;
      await page.getByRole('button', { name: copy.actions[action], exact: true }).click();
      const save = page.getByRole('button', { name: copy.save, exact: true });
      await expect(save).toBeDisabled();
      await page.getByRole('textbox', { name: action === 'answer' ? copy.answer.prompt : copy.reason, exact: true }).fill(note);
      const [response] = await Promise.all([page.waitForResponse(rpc(supervisorDecisionRpc)), save.click()]);
      expect(response.status(), `${action} decision write`).toBe(200);
      const receipt = await response.json();
      expect(receipt).toMatchObject({ item_id: `run:${runId}`, action, decision_log_id: expect.stringMatching(opaqueId) });
      await expect(page.getByText(copy.outcomes[action], { exact: true })).toBeVisible();
      return receipt.decision_log_id;
    }

    observeRpcs(page, evidence, 'supervisor');
    try {
      await phase(info, 'supervisor-sign-in', async () => {
        expect((await page.goto('/'))?.ok()).toBe(true);
        const [registered] = await Promise.all([
          page.waitForResponse(rpc('register_user_device_v1')), submitFixturePassword(page, supervisor),
        ]);
        expect(registered.status(), 'supervisor device registration').toBe(200);
        expect(await responseRow(registered)).toMatchObject({ device_id: expect.stringMatching(opaqueId) });
        await expect(more).toBeVisible();
      }, evidence, 'supervisor');
    } catch (error) {
      recordCase(info.project.name, 'supervisor-decisions', 'BLOCKED', 'supervisor-sign-in', undefined, 'supervisor');
      throw error;
    }

    await phase(info, 'supervisor-decisions', async () => {
      await more.click();
      const chooseSupervisor = page.getByRole('button', {
        name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles.supervisor), exact: true,
      });
      const [selected] = await Promise.all([
        page.waitForResponse(rpc('auth_set_active_role_v1')),
        chooseSupervisor.click(),
      ]);
      expect(selected.status(), 'supervisor role selection').toBe(200);
      expect(await selected.json()).toMatchObject({
        ok: true, active_role: 'supervisor', previous_role: null, organization_id: organizationId,
      });
      await reloadApprovals('en', 'pending');
      await expect(page.getByText(reference, { exact: true })).toBeVisible();
      const clarificationId = await decide('en', 'clarify', clarificationReason);

      mkdirSync(artifactDir(), { recursive: true });
      for (const locale of ['en', 'ar'] as const) {
        const copy = (locale === 'ar' ? AR_STRINGS : EN_STRINGS).supervisorQueue;
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate(({ keys, language, theme }) => {
            window.localStorage.setItem(keys.locale, language);
            window.localStorage.setItem(keys.theme, theme);
          }, { keys: MOBILE_V2_KV_KEYS, language: locale === 'ar' ? 'ar-SA' : 'en-SA', theme });
          await reloadApprovals(locale, 'clarify');
          await expect(page.getByRole('button', { name: copy.actions.answer, exact: true })).toBeEnabled();
          await expect(page.getByRole('tablist')).toHaveCSS('background-color',
            tabBarColor(theme));
          for (const project of info.config.projects.filter(project => project.use.colorScheme === theme)) {
            const { viewport } = project.use;
            if (!viewport) throw new Error(`Missing capture viewport for ${project.name}`);
            await page.setViewportSize(viewport);
            await expect(page.getByText(reference, { exact: true })).toBeInViewport();
            await expect(page.getByText(copy.reviewStates.clarify, { exact: true }).first()).toBeInViewport();
            await page.screenshot({
              path: join(artifactDir(), `${project.name}-supervisor-decisions-${locale}.png`), animations: 'disabled',
            });
          }
        }
      }

      const approvalId = await decide('ar', 'approve', approvalReason);
      await reloadApprovals('ar', 'approve');
      await expect(page.getByText(reference, { exact: true })).toHaveCount(0);
      await expect(page.getByText(AR_STRINGS.supervisorQueue.empty, { exact: true })).toBeVisible();

      const db = disposableDatabase();
      await db.connect();
      try {
        // Seed only after proving approval emptied the queue. Both runs must remain independently auditable.
        const rejectRunId: string = await withFixtureAdminContext(db, async (admin: Client) => {
          const { rows } = await admin.query(
            `INSERT INTO public.route_runs (id, organization_id, status)
             VALUES (gen_random_uuid(), $1, 'pending_review') RETURNING id`,
            [organizationId],
          );
          return rows[0].id;
        });
        const rejectReference = `RUN-${rejectRunId.slice(0, 8)}`;
        await reloadApprovals('ar', 'pending', rejectRunId);
        await expect(page.getByText(rejectReference, { exact: true })).toBeVisible();

        const decisions: SupervisorDecision[] = [
          { runId: routeRunId, id: clarificationId, action: 'clarify', reason: clarificationReason },
          { runId: routeRunId, id: approvalId, action: 'approve', reason: approvalReason },
        ];
        for (const [action, reason] of [
          ['clarify', 'Confirm the revised arrival time.'],
          ['clarify', 'Confirm the receiving window as well.'],
          ['answer', 'Arrival is scheduled after the receiving window.'],
        ] as const) {
          const id = await decide('ar', action, reason, rejectRunId);
          decisions.push({ runId: rejectRunId, id, action, reason });
          await reloadApprovals('ar', action, rejectRunId);
          const { rows } = await db.query(
            `SELECT action, decision_log_id FROM public.fieldops_supervisor_decisions
              WHERE organization_id = $1 AND resource_type = 'route_run' AND resource_id = $2`,
            [organizationId, rejectRunId],
          );
          expect(rows).toEqual([{ action, decision_log_id: id }]);
          await expect(page.getByText(rejectReference, { exact: true })).toBeVisible();
          await expect(page.getByText(AR_STRINGS.supervisorQueue.reviewStates[action], { exact: true }).first()).toBeVisible();
        }
        const rejectionReason = 'The revised arrival misses the receiving window.';
        const rejectionId = await decide('ar', 'reject', rejectionReason, rejectRunId);
        decisions.push({ runId: rejectRunId, id: rejectionId, action: 'reject', reason: rejectionReason });
        await reloadApprovals('ar', 'reject', rejectRunId);
        await expect(page.getByText(rejectReference, { exact: true })).toHaveCount(0);
        await expect(page.getByText(AR_STRINGS.supervisorQueue.empty, { exact: true })).toBeVisible();

        evidence.proofReadback = await assertSupervisorHistory(db, organizationId, supervisor, decisions,
          approvalId, rejectRunId, rejectionId);
      } finally {
        await db.end();
      }
      evidence.proof = { route_run_id: routeRunId, decision_log_id: approvalId };
    }, evidence, 'supervisor');
  });
});

async function recordStopDetailCatalog() {
  const db = disposableDatabase();
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT n.nspname || '.' || p.proname AS name, pg_get_functiondef(p.oid) AS definition
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('api', 'public') AND p.proname LIKE 'resolve_fieldops_stop_detail%'
          AND p.prokind = 'f' AND p.pronargs = 3
        ORDER BY name`,
    );
    const functions = rows.map(({ name, definition }) => ({
      name,
      sha256: createHash('sha256').update(definition).digest('hex'),
      delegatesTo: [...new Set(Array.from(definition.matchAll(/\b(?:api|public)\.resolve_fieldops_stop_detail_[a-z0-9_]+(?=\()/g),
        (match: RegExpMatchArray) => match[0]).filter(target => target !== name))],
      trackingFields: ['id', 'trackingCode'].filter(field =>
        new RegExp(`'${field}',\\s*COALESCE\\(v_ship\\.tracking_number`).test(definition)),
    }));
    mkdirSync(artifactDir(), { recursive: true });
    writeFileSync(join(artifactDir(), 'stop-detail-catalog.json'), JSON.stringify({
      commit: process.env.GITHUB_SHA, prHead: process.env.FIELDOPS_PR_HEAD, functions,
    }) + '\n');
  } finally {
    await db.end();
  }
}

test('driver readiness persists after a fresh fit-to-drive attestation', { tag: hosted }, async ({ page }, info) => {
  const { drivers, organizationId } = fixture();
  const [driver] = drivers;
  const evidence: CaseEvidence = { drivers, rpcs: [] };
  const origin = apiOrigin();
  const readbackForRoute = (request: Request) =>
    rpcName(request, origin) === 'resolve_fieldops_onboarding_readback_v1'
    && request.postDataJSON()?.p_context?.shift_id === driver.routeRunId;
  const openReadiness = async (locale: LocaleCode) => {
    const menuLabel = (locale === 'ar' ? AR_STRINGS : EN_STRINGS).shell.openMenu;
    await page.getByRole('button', { name: menuLabel, exact: true }).click();
    await page.getByRole('link', { name: locale === 'ar' ? 'ما قبل الوردية' : 'Pre-Shift', exact: true }).click();
  };

  observeRpcs(page, evidence);
  await phase(info, 'driver-readiness', async () => {
    const { setAuthContext } = require('../integration/helpers/tenant-utils');
    const db = disposableDatabase();
    await db.connect();
    let blockedPassId: string | undefined;
    try {
      // The shared seed clears readiness for other cases. Add a new blocked attempt for this route.
      await db.query('BEGIN');
      await setAuthContext(db, driver.id, { organization_id: organizationId });
      const { rows: [{ attempt }] } = await db.query(
        'SELECT api.pass_fieldops_pre_shift_gate_v1($1, false, gen_random_uuid()) AS attempt',
        [driver.routeRunId],
      );
      expect(attempt).toMatchObject({ ok: true, state: 'blocked', pass_id: expect.stringMatching(opaqueId) });
      await db.query('COMMIT');
      blockedPassId = attempt.pass_id;

      const [before] = await Promise.all([
        page.waitForResponse(response => readbackForRoute(response.request())),
        readTasks(page),
      ]);
      expect(before.ok()).toBe(true);
      const prerequisites = {
        docs_complete: true, vehicle_submitted: true, vehicle_photos_submitted: true, cleaning_attested: true,
      };
      expect(await before.json()).toMatchObject({
        user_id: driver.id, organization_id: organizationId,
        requirements: { ...prerequisites, pre_shift_cleared: false },
        latest_pre_shift: { pass_id: blockedPassId, health_ok: false, state: 'blocked_health' },
      });

      const dark = info.project.name.endsWith('-dark');
      await page.getByRole('tab', { name: 'More', exact: true }).click();
      await page.getByRole('button', { name: dark ? 'Theme dark' : 'Theme light' }).click();
      await openReadiness('en');
      // Tick the vehicle and safety checks the policy lists, then return to the gate.
      await page.getByRole('button', { name: new RegExp(EN_STRINGS.checklistScreen.title) }).click();
      const checks = page.getByRole('checkbox');
      await expect(checks.first()).toBeVisible();
      const checkCount = await checks.count();
      for (let index = 0; index < checkCount; index += 1) await checks.nth(index).click();
      await page.getByRole('button', { name: EN_STRINGS.checklistScreen.doneCta, exact: true }).click();
      const attestation = (locale: LocaleCode) => page.getByRole('checkbox', {
        name: (locale === 'ar' ? AR_STRINGS : EN_STRINGS).preShiftGateScreen.healthConfirmA11y,
        exact: true,
      });
      await expect(attestation('en')).toBeVisible();
      await expect(attestation('en')).not.toBeChecked();
      await attestation('en').click();
      const [saved] = await Promise.all([
        page.waitForResponse(rpc('pass_fieldops_pre_shift_gate_v2')),
        page.getByRole('button', { name: EN_STRINGS.preShiftGateScreen.startRouteCta, exact: true }).click(),
      ]);
      expect(saved.ok()).toBe(true);
      const result = await responseRow(saved);
      expect(result).toMatchObject({
        ok: true, shift_id: driver.routeRunId, health_ok: true, state: 'cleared',
        pass_id: expect.stringMatching(opaqueId), decision_log_id: expect.stringMatching(opaqueId),
      });
      expect(result.pass_id).not.toBe(blockedPassId);
      expect(checkCount).toBeGreaterThan(0);
      expect(result.checked_item_ids).toHaveLength(checkCount);
      evidence.proof = result;
      // Finish the submit-triggered readback before listening for the reload's readback.
      await expect(page.getByText(
        EN_STRINGS.preShiftGateScreen.shiftSavedState.replace('{state}', formatFieldOpsReadbackState('cleared', EN_STRINGS)),
        { exact: true },
      )).toBeVisible();

      mkdirSync(artifactDir(), { recursive: true });
      for (const locale of ['en', 'ar'] as const) {
        if (locale === 'ar') {
          await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
        }
        // Start matching requests after the new document commits so the outgoing page cannot satisfy the wait.
        const readbackRequest = page.waitForEvent('framenavigated', frame => frame === page.mainFrame())
          .then(() => page.waitForRequest(readbackForRoute));
        const [request] = await Promise.all([readbackRequest, page.reload()]);
        const after = await request.response();
        expect(after?.ok(), 'reloaded readiness read succeeded').toBe(true);
        expect(await after?.json()).toMatchObject({
          user_id: driver.id, organization_id: organizationId,
          requirements: { ...prerequisites, pre_shift_cleared: true },
          latest_pre_shift: {
            shift_id: driver.routeRunId, health_ok: true, state: 'cleared',
            pass_id: result.pass_id, decision_log_id: result.decision_log_id,
          },
        });
        await expect(page.getByRole('tablist')).toHaveCSS('background-color', tabBarColor(dark ? 'dark' : 'light'));
        await openReadiness(locale);
        await expectPreShiftHeader(page, db, driver.routeRunId, locale);
        await expect(attestation(locale)).toBeChecked();
        await page.screenshot({
          path: join(artifactDir(), info.project.name + '-driver-readiness-' + locale + '.png'),
          animations: 'disabled',
        });
      }
    } finally {
      try {
        if (blockedPassId) {
          await db.query('DELETE FROM public.fieldops_v2_pre_shift_passes WHERE id = $1', [blockedPassId]);
        }
      } finally {
        await db.end();
      }
    }
  }, evidence);
});

async function ledger(driver: Driver, other: Driver) {
  const db = disposableDatabase();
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

async function submitScan(page: Page, barcode: string, mode: 'scanner' | 'manual_entry', evidence: CaseEvidence) {
  const scan = page.getByRole('button', { name: EN_STRINGS.detail.scanParcel, exact: true })
    .and(page.getByTestId('mobile-v2-stop-scan-parcel'));
  await expect(scan).toBeVisible();
  await scan.click();
  await expect(scanSheet(page)).toBeVisible();
  if (mode === 'manual_entry') {
    await page.getByRole('button', { name: 'Type code', exact: true }).click();
    await page.getByTestId('mobile-v2-stop-scan-manual-code').fill(barcode);
    await page.getByTestId(`mobile-v2-stop-scan-reason-${reason}`).click();
  }
  const [response] = await Promise.all([
    page.waitForResponse(rpc('record_scan_event_v1')),
    mode === 'manual_entry' ? page.getByTestId('mobile-v2-stop-scan-manual-submit').click()
      : page.getByTestId('mobile-v2-stop-scan-scanner-input').fill(barcode)
        .then(() => page.getByTestId('mobile-v2-stop-scan-scanner-input').press('Enter')),
  ]);
  const detail = await responseRow(response);
  const ok = response.ok();
  const scanRejection = ok ? undefined : scanRejections.get(detail?.message) ?? 'unclassified';
  const receipt = evidence.rpcs.filter(entry => entry.name === 'record_scan_event_v1').at(-1);
  if (receipt && !ok) {
    if (typeof detail?.code === 'string' && sqlCode.test(detail.code)) receipt.code = detail.code;
    receipt.scanRejection = scanRejection;
  }
  const { p_scan } = response.request().postDataJSON();
  expect(p_scan.scan_type).toBe('stop_parcel');
  expect(p_scan.barcode).toBe(barcode);
  expect(p_scan.metadata.scan_input_mode).toBe(mode);
  if (mode === 'manual_entry') expect(p_scan.metadata.scan_reason_code).toBe(reason);
  return { ok, code: detail?.code, scanRejection };
}

async function reloadStop(page: Page, driver: Driver) {
  await page.reload();
  await routeTab(page).click();
  return openStop(page, driver, routeStop(page, driver));
}

for (const [name, mode, index] of [
  ['manual-scan', 'manual_entry', 0],
  ['handheld-scan', 'scanner', 1],
] as const) {
  test(`${name} persists after reload`, { tag: [hosted, '@scan'] }, async ({ page }, info) => {
    const evidence: CaseEvidence = { drivers: fixture().drivers, rpcs: [] };
    const [driver, other] = evidence.drivers;
    observeRpcs(page, evidence, 'a');
    const barcode = driver.parcels[index].barcode;
    await phase(info, name, async () => {
      await readTasks(page);
      await routeTab(page).click();
      const before = await openStop(page, driver, routeStop(page, driver));
      expect(before).toContainEqual({ code: barcode, status: 'pending' });
      const result = await submitScan(page, barcode, mode, evidence);
      expect(result.ok).toBe(true);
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
    }, evidence);
  });
}

test('a denied parcel leaves the UI and persisted state unchanged', { tag: [hosted, '@scan'] }, async ({ page }, info) => {
  const evidence: CaseEvidence = { drivers: fixture().drivers, rpcs: [] };
  const [driver, other] = evidence.drivers;
  observeRpcs(page, evidence, 'a');
  await phase(info, 'denied-scan', async () => {
    await readTasks(page);
    await routeTab(page).click();
    const before = await openStop(page, driver, routeStop(page, driver));
    const priorLedger = await ledger(driver, other);
    const response = await submitScan(page, other.parcels[0].barcode, 'scanner', evidence);
    expect(response.ok).toBe(false);
    expect(response.code).toBe('23514');
    expect(response.scanRejection).toBe('parcel-mismatch');
    await expect(page.getByTestId('mobile-v2-stop-scan-status')).toHaveText(
      'The scan was not recorded. Check the parcel label and try again.',
    );
    await scanSheet(page).click();
    await visibleParcels(page, before);
    const after = await reloadStop(page, driver);
    expect(after).toEqual(before);
    await visibleParcels(page, after);
    expect(await ledger(driver, other)).toEqual(priorLedger);
  }, evidence);
});

test('a returned stop and its audit record persist after reload', { tag: hosted }, async ({ page }, info) => {
  const { drivers, organizationId } = fixture();
  const [driver] = drivers;
  const evidence: CaseEvidence = { drivers, rpcs: [] };
  const returnsRpc = rpc('resolve_fieldops_returns_v1');
  const openReturns = async (locale: LocaleCode) => {
    const menuLabel = (locale === 'ar' ? AR_STRINGS : EN_STRINGS).shell.openMenu;
    await page.getByRole('button', { name: menuLabel, exact: true }).click();
    await page.getByRole('link', { name: locale === 'ar' ? 'المرتجعات' : 'Returns', exact: true }).click();
  };
  const returnedId = 'RTO-' + driver.routeStopId.slice(0, 8);
  const customer = driver.trackingNumber;

  observeRpcs(page, evidence, 'a');
  await phase(info, 'return-received', async () => {
    const db = disposableDatabase();
    await db.connect();
    try {
      const stopKey = [driver.routeStopId, driver.routeRunId, organizationId];
      const { rows: [before] } = await db.query(
        'SELECT metadata FROM public.route_stops WHERE id = $1 AND route_run_id = $2 AND organization_id = $3',
        stopKey,
      );
      expect(before).toBeDefined();

      // Supply an assigned failed stop, then restore the shared route fixture for the other cases.
      try {
        const { rowCount } = await db.query(
          'UPDATE public.route_stops SET metadata = COALESCE(metadata, \'{}\'::jsonb) || $4::jsonb'
            + ' WHERE id = $1 AND route_run_id = $2 AND organization_id = $3',
          [...stopKey, { status: 'failed', customer_name: customer, parcels: driver.parcels.length }],
        );
        expect(rowCount).toBe(1);

        const [initial] = await Promise.all([page.waitForResponse(returnsRpc), readTasks(page)]);
        expect(initial.ok()).toBe(true);
        expect((await initial.json()).failed).toContainEqual(expect.objectContaining({
          id: driver.routeStopId, customer, parcels: driver.parcels.length,
        }));

        const dark = info.project.name.endsWith('-dark');
        await page.getByRole('tab', { name: 'More', exact: true }).click();
        await page.getByRole('button', { name: dark ? 'Theme dark' : 'Theme light' }).click();
        await openReturns('en');
        const [saved] = await Promise.all([
          page.waitForResponse(rpc(returnReceivedRpc)),
          page.getByRole('button', { name: 'Mark ' + customer + ' returned', exact: true }).click(),
        ]);
        expect(saved.ok()).toBe(true);
        const result = await responseRow(saved);
        expect(result).toMatchObject({
          ok: true, state: 'rto', stop_id: driver.routeStopId, decision_log_id: expect.stringMatching(opaqueId),
        });
        evidence.proof = result;

        // Finish the current page's returns read before matching the reload's RPC.
        await expect(page.getByText(EN_STRINGS.returnsScreen.latestReturnSaved, { exact: true })).toBeVisible();

        mkdirSync(artifactDir(), { recursive: true });
        for (const locale of ['en', 'ar'] as const) {
          if (locale === 'ar') {
            await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
          }
          const [reloaded] = await Promise.all([page.waitForResponse(returnsRpc), page.reload()]);
          expect(reloaded.ok()).toBe(true);
          const state = await reloaded.json();
          expect(state.failed).not.toContainEqual(expect.objectContaining({ id: driver.routeStopId }));
          expect(state.returned).toContainEqual(expect.objectContaining({
            id: returnedId, stop_id: driver.routeStopId, customer, parcels: driver.parcels.length,
          }));
          await expect(page.getByRole('tablist')).toHaveCSS('background-color', tabBarColor(dark ? 'dark' : 'light'));
          await openReturns(locale);
          const row = page.getByText(new RegExp('^' + (locale === 'ar' ? '\u2068' + returnedId + '\u2069' : returnedId)));
          await expect(row).toBeVisible();
          await row.scrollIntoViewIfNeeded();
          await page.screenshot({
            path: join(artifactDir(), info.project.name + '-return-received-' + locale + '.png'),
            animations: 'disabled',
          });
        }

        const { rows } = await db.query(
          "SELECT rs.metadata->>'status' AS status, dl.decision_outcome AS outcome,"
            + " dl.decision_inputs->>'actor_user_id' AS actor_user_id,"
            + " dl.decision_inputs->>'previous_status' AS previous_status"
            + ' FROM public.route_stops rs JOIN public.decision_log dl'
            + ' ON dl.organization_id = rs.organization_id AND dl.resource_id = rs.id'
            + " WHERE rs.id = $1 AND rs.route_run_id = $2 AND rs.organization_id = $3"
            + " AND dl.id = $4 AND dl.resource_type = 'route_stop'"
            + " AND dl.decision_category = 'fieldops_return_received' AND dl.decision_point = 'mark_return_received'",
          [...stopKey, result.decision_log_id],
        );
        expect(rows).toEqual([{ status: 'rto', outcome: 'rto', actor_user_id: driver.id, previous_status: 'failed' }]);
      } finally {
        await db.query(
          'UPDATE public.route_stops SET metadata = $4 WHERE id = $1 AND route_run_id = $2 AND organization_id = $3',
          [...stopKey, before.metadata],
        );
      }
    } finally {
      await db.end();
    }
  }, evidence);
});

async function openProofStop(page: Page, driver: Driver) {
  await routeTab(page).click();
  const { proofChecklist } = await readStop(page, driver, routeStop(page, driver));
  return proofChecklist;
}

async function visibleProof(page: Page, checklist: ProofCheckpoint[], complete: boolean) {
  for (const item of checklist) {
    const status = item.status === 'done' ? EN_STRINGS.home.counter_done : EN_STRINGS.home.counter_pending;
    const label = Object.entries(EN_STRINGS.stop.proofItem).find(([key]) => key === item.key)?.[1] ?? item.label;
    const name = `${label}, ${status}`;
    if (complete) {
      if (item.status === 'done') {
        await expect(page.locator(`[aria-label=${JSON.stringify(name)}]`)).toBeVisible();
        await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
      } else {
        await expect(page.locator(`[aria-label=${JSON.stringify(name)}]`)).toHaveCount(0);
      }
    } else {
      await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
    }
  }
  const action = complete ? EN_STRINGS.stop.deliveryCompleted : EN_STRINGS.stop.startDelivery;
  await expect(page.getByRole('button', { name: action, exact: true })).toBeVisible();
}

async function proofState(driver: Driver) {
  const db = disposableDatabase();
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(rs.metadata->>'status', 'pending') AS status,
              rs.metadata->'proof' AS proof,
              rs.metadata #>> '{last_proof,outcome}' AS outcome,
              rs.metadata #>> '{last_proof,submitted_by}' AS actor_user_id,
              rs.metadata #> '{last_proof,evidence,failed_delivery}' AS failed_delivery,
              rs.metadata #> '{last_proof,evidence,artifact_ids}' AS artifact_ids,
              rs.metadata #> '{last_proof,evidence,otp}' AS otp,
              (rs.metadata #> '{last_proof,evidence}') ? 'otp_code' AS has_raw_otp,
              t.status AS task_status, s.status AS shipment_status,
              te.id AS task_event_id, te.payload->>'fieldops_proof_decision_id' AS decision_log_id,
              te.payload->>'handover_mode' AS handover_mode,
              te.payload->>'signature_artifact_id' AS signature_artifact_id
         FROM public.route_stops rs
         JOIN public.tasks t ON t.resource_id = rs.id AND t.id = $2
         JOIN public.shipments s ON s.id = rs.shipment_id
         LEFT JOIN public.task_events te ON te.task_id = t.id AND te.to_status = 'completed'
        WHERE rs.id = $1`,
      [driver.routeStopId, driver.routeStopTaskId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  } finally {
    await db.end();
  }
}

async function setFixtureModeExpired(mode: HandoverMode, expired: boolean) {
  const db = disposableDatabase();
  await db.connect();
  try {
    const { rowCount } = await db.query(
      `UPDATE public.lookup_values SET effective_until = CASE WHEN $3 THEN now() ELSE NULL END
        WHERE id = $1 AND value = $2 AND (effective_until IS NULL) = $3`,
      [mode.id, mode.value, expired],
    );
    expect(rowCount).toBe(1);
  } finally {
    await db.end();
  }
}

async function registerProofArtifact(page: Page, button: Locator) {
  const [response] = await Promise.all([
    page.waitForResponse(rpc('register_mobile_artifact_v1')),
    button.click(),
  ]);
  const { artifact_id } = await responseRow(response) ?? {};
  expect(response.status()).toBe(200);
  expect(artifact_id).toMatch(opaqueId);
  return artifact_id as string;
}

async function captureDeliveryProof(page: Page, mode: HandoverMode, otp: string) {
  const { pod, stop } = EN_STRINGS;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const next = (step: string) => button(pod.captureContinue.replace('{step}', step));
  await button(stop.startDelivery).click();
  await page.getByTestId('mobile-v2-pod-handover').click();
  await page.getByRole('radio', { name: mode.label, exact: true }).click();
  await button(pod.handoverUse).click();
  await button(pod.confirmAllParcels).click();
  await next(pod.methodPhoto).click();

  await page.getByRole('button', { name: pod.capturePhotoA11y, exact: true }).click();
  await expect(page.locator('video')).toHaveJSProperty('readyState', 4);
  const photo = await registerProofArtifact(page, button(pod.captureEvidence));
  await next(pod.methodSig).click();

  const pad = page.getByText(pod.signHere, { exact: true }).locator('../..');
  await pad.scrollIntoViewIfNeeded();
  const bounds = await pad.boundingBox();
  expect(bounds).not.toBeNull();
  const { x, y, width, height } = bounds!;
  await page.mouse.move(x + width * 0.25, y + height * 0.5);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.75, y + height * 0.6, { steps: 5 });
  await page.mouse.up();
  const signature = await registerProofArtifact(page, button(pod.registerSignature));
  await next(pod.methodOtp).click();
  await page.getByRole('textbox', { name: EN_STRINGS.podOtp.label, exact: true }).fill(otp);
  await expect(button(pod.commit)).toBeEnabled();
  return { photo, signature };
}

test.describe('driver B delivery proof', () => {
  test.use({ storageState: async ({}, provideState) => { await provideState(sessionFile('b')); } });

  for (const name of proofCases) {
    test(name, { tag: [hosted, '@proof'] }, async ({ page }, info) => {
      const { drivers, handoverMode } = fixture();
      const [, driver] = drivers;
      const { recipientOtp } = driver;
      if (!recipientOtp || !/^\d{4}$/.test(recipientOtp)) throw new Error('Missing generated recipient identity challenge');
      const staleMode = name === 'proof-denied';
      const wrongOtp = name === 'proof-identity-denied';
      const denied = staleMode || wrongOtp;
      const evidence: CaseEvidence = { drivers, rpcs: [] };
      observeRpcs(page, evidence, 'b');
      await phase(info, name, async () => {
        await readTasks(page);
        const before = await openProofStop(page, driver);
        expect(before).toEqual(
          expect.arrayContaining(proofMethods.map(key => expect.objectContaining({ key, status: 'pending' }))),
        );
        await visibleProof(page, before, false);
        const artifacts = await captureDeliveryProof(
          page, handoverMode, wrongOtp ? String((Number(recipientOtp) + 1) % 10_000).padStart(4, '0') : recipientOtp,
        );
        const expected = denied ? before : before.map(item => (
          proofMethods.includes(item.key) ? { ...item, status: 'done' as const } : item
        ));
        const baseline = await proofState(driver);
        expect(baseline).toEqual(expect.objectContaining({ outcome: null, task_event_id: null }));

        // Retire only the generated mode after the wizard loads it to exercise the server's stale-mode refusal.
        if (staleMode) await setFixtureModeExpired(handoverMode, true);
        try {
          const [response] = await Promise.all([
            page.waitForResponse(rpc(proofRpc)),
            page.getByRole('button', { name: EN_STRINGS.pod.commit, exact: true }).click(),
          ]);
          const result = await responseRow(response);
          const { p_stop_id, p_outcome, p_evidence } = response.request().postDataJSON();
          const capturedIds = [artifacts.photo, artifacts.signature].sort();
          evidence.proof = { ...result, artifact_ids: capturedIds, signature_artifact_id: artifacts.signature };
          expect(p_stop_id).toBe(driver.routeStopId);
          expect(p_outcome).toBe('delivered');
          expect(p_evidence.handover_mode === handoverMode.value).toBe(true);
          expect(p_evidence.signature_artifact_id).toBe(artifacts.signature);
          expect(p_evidence.artifact_ids?.slice().sort()).toEqual(capturedIds);
          expect(p_evidence.scan?.codes).toEqual(driver.parcels.map(({ barcode }) => barcode));

          if (staleMode) {
            expect(response.status()).toBe(400);
            expect(result).toEqual(expect.objectContaining({ code: '23514', details: proofRefusal }));
            await expect(page.getByText(EN_STRINGS.pod.handoverModeRefused, { exact: true })).toBeVisible();
            await page.getByRole('button', { name: EN_STRINGS.shell.back, exact: true }).click();
          } else if (wrongOtp) {
            expect(response.status()).toBe(400);
            expect(result).toEqual(expect.objectContaining({
              code: '23514', message: expect.stringContaining('did not match backend OTP'),
            }));
            await expect(page.getByText(EN_STRINGS.pod.recipientCodeRefused, { exact: true })).toBeVisible();
            await expect(page.getByText(/did not match backend OTP/)).toHaveCount(0);
            await page.getByRole('button', { name: EN_STRINGS.shell.back, exact: true }).click();
          } else {
            expect(response.status()).toBe(200);
            expect(result).toEqual(expect.objectContaining({
              ok: true, state: 'done', stop_id: driver.routeStopId, shipment_id: driver.shipmentId,
              task_id: driver.routeStopTaskId, task_event_id: expect.stringMatching(opaqueId),
              decision_log_id: expect.stringMatching(opaqueId), workflow_run_id: expect.stringMatching(opaqueId),
              shipment_action_id: expect.stringMatching(opaqueId),
            }));
          }
          if (denied) await visibleProof(page, expected, false);
          else await expect(page.getByText(EN_STRINGS.delivered.title, { exact: true })).toBeVisible();

          await page.reload();
          const after = await openProofStop(page, driver);
          expect(after).toEqual(expected);
          const persisted = await proofState(driver);
          if (denied) {
            expect(persisted).toEqual(baseline);
          } else {
            expect(persisted).toEqual(expect.objectContaining({
              status: 'done', outcome: 'delivered', proof: { scan: true, photo: true, sig: true, otp: true },
              otp: verifiedRecipientOtp, has_raw_otp: false,
              actor_user_id: driver.id, task_status: 'completed', shipment_status: 'delivered',
              task_event_id: result.task_event_id, decision_log_id: result.decision_log_id,
              signature_artifact_id: artifacts.signature,
            }));
            expect(persisted.handover_mode === handoverMode.value).toBe(true);
            expect(persisted.artifact_ids?.slice().sort()).toEqual(capturedIds);
          }
          await visibleProof(page, after, !denied);
          if (!denied) {
            await capturePersistedStopVariants(page, info, artifactDir(), 'recipient-identity', driver.trackingNumber,
              'deliveryCompleted');
          }
        } finally {
          if (staleMode) await setFixtureModeExpired(handoverMode, false);
        }
      }, evidence);
    });
  }
});

test('failed delivery keeps the driver reason and audit record after reload', { tag: [hosted, '@proof'] },
  async ({ browser, baseURL }, info) => {
    const { drivers: [other], failedDeliveryDriver: driver } = fixture();
    const evidence: CaseEvidence = { drivers: [driver, other], rpcs: [] };
    const context = await browser.newContext({
      baseURL, viewport: info.project.use.viewport, serviceWorkers: 'block',
      // Override the project's saved Driver A session before signing in.
      storageState: { cookies: [], origins: [] },
    });
    const note = 'Generated delivery attempt. Recipient was unavailable.';
    try {
      const page = await context.newPage();
      await phase(info, 'failed-delivery', async () => {
        await signIn(page, baseURL!, driver, 'failed-delivery');
        observeRpcs(page, evidence, 'failed-delivery');
        await openProofStop(page, driver);
        expect(await proofState(driver)).toEqual(expect.objectContaining({ outcome: null, task_event_id: null }));

        await page.getByRole('button', { name: EN_STRINGS.stop.cantDeliver, exact: true }).click();
        await page.getByRole('radio', { name: EN_STRINGS.pod.reasonRecipientUnavailable, exact: true }).click();
        await page.getByRole('textbox', { name: EN_STRINGS.pod.failedNoteLabel }).fill(note);
        const [response] = await Promise.all([
          page.waitForResponse(rpc(proofRpc)),
          page.getByRole('button', { name: EN_STRINGS.pod.submitFail.replace('{reason}', () => EN_STRINGS.pod.reasonRecipientUnavailable), exact: true }).click(),
        ]);
        const result = await responseRow(response);
        evidence.proof = result;
        expect(response.status()).toBe(200);
        expect(result).toEqual(expect.objectContaining({
          ok: true, state: 'failed', stop_id: driver.routeStopId, task_id: driver.routeStopTaskId,
          decision_log_id: expect.stringMatching(opaqueId), task_event_id: expect.stringMatching(opaqueId),
        }));
        await expect(page.getByRole('button', { name: EN_STRINGS.stop.deliveryFailed, exact: true })).toBeVisible();

        await page.reload();
        await openProofStop(page, driver);
        const persisted = await proofState(driver);
        const { status, outcome, failed_delivery } = persisted;
        evidence.proofReadback = { status, outcome, failed_delivery };
        expect(persisted).toEqual(expect.objectContaining({
          status: 'failed', outcome: 'failed', actor_user_id: driver.id, task_status: 'completed',
          decision_log_id: result.decision_log_id, task_event_id: result.task_event_id,
          failed_delivery: expect.objectContaining({ reason_code: 'recipient_unavailable', note, reattempt: true }),
        }));

        for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
          const { viewport, colorScheme } = project.use;
          if (!viewport || (colorScheme !== 'light' && colorScheme !== 'dark')) {
            throw new Error(`Missing capture viewport or theme for ${project.name}`);
          }
          await page.setViewportSize(viewport);
          for (const locale of ['en', 'ar'] as const) {
            await page.evaluate(({ keys, theme, language }) => {
              window.localStorage.setItem(keys.theme, theme);
              window.localStorage.setItem(keys.locale, language);
            }, { keys: MOBILE_V2_KV_KEYS, theme: colorScheme, language: locale === 'ar' ? 'ar-SA' : 'en-US' });
            await page.reload();
            const strings = locale === 'ar' ? AR_STRINGS : EN_STRINGS;
            await page.getByRole('tab', { name: locale === 'ar' ? 'المسار' : 'Route', exact: true }).click();
            await expect(page.getByRole('tablist')).toHaveCSS(
              'background-color', tabBarColor(colorScheme),
            );
            const stopName = strings.route.stopA11y
              .replace('{seq}', locale === 'ar' ? '\u2068١\u2069' : '1')
              .replace('{customer}', locale === 'ar' ? `\u2068${driver.trackingNumber}\u2069` : driver.trackingNumber);
            const closedDetail = await readStop(page, driver, page.getByRole('button', { name: stopName, exact: true }));
            await expect(page.getByRole('button', { name: strings.stop.deliveryFailed, exact: true })).toBeVisible();
            expect(closedDetail.closeout).toEqual(expect.objectContaining({
              state: 'failed',
              reason_code: 'recipient_unavailable',
              closed_at: expect.any(String),
            }));
            const outcomePanel = page.getByTestId('mobile-v2-stop-closeout-panel');
            await expect(outcomePanel).toBeVisible();
            await expect(outcomePanel).toContainText(strings.stop.deliveryFailed);
            await expect(outcomePanel).toContainText(strings.pod.reasonRecipientUnavailable);
            const closedTime = page.getByTestId('mobile-v2-stop-closeout-time');
            await expect(closedTime).toBeVisible();
            if (locale === 'ar') {
              await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
              await expect(closedTime).toHaveText(/[٠-٩]/);
            }
            await expect(page.getByText(strings.stop.requiredProof, { exact: true })).toHaveCount(0);
            await expect(page.getByText(strings.stop.proofRequired, { exact: true })).toHaveCount(0);
            await expect(page.getByText(strings.stop.scanToVerify, { exact: true })).toHaveCount(0);
            await expect(page.getByTestId('mobile-v2-stop-scan-parcel')).toHaveCount(0);
            if (closedDetail.parcels.length > 0) {
              await expect(page.getByText(strings.stop.parcelState.failed, { exact: true }).first()).toBeVisible();
            }
            const allowedActions = new Set(closedDetail.closeout?.allowed_actions ?? []);
            await expect(page.getByRole('button', { name: strings.stop.reportDamagedParcel, exact: true }))
              .toHaveCount(allowedActions.has('flag_damage_hold') ? 1 : 0);
            await expect(page.getByRole('button', { name: strings.stop.rescheduleDelivery, exact: true }))
              .toHaveCount(allowedActions.has('reschedule_stop') ? 1 : 0);
            await expect(page.getByRole('button', { name: strings.stop.markReturnReceived, exact: true }))
              .toHaveCount(allowedActions.has('mark_return_received') ? 1 : 0);
            mkdirSync(artifactDir(), { recursive: true });
            await page.screenshot({
              path: join(artifactDir(), `${project.name}-failed-delivery-${locale}.png`), animations: 'disabled',
            });
          }
        }
      }, evidence);
    } finally {
      await context.close();
    }
  });

test.describe('rider pickup', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  const openPickups = async (page: Page, menu: string, label: string) => {
    await page.getByRole('button', { name: menu, exact: true }).click();
    await page.getByRole('link', { name: label, exact: true }).click();
  };
  const pickupButton = (page: Page, displayRef: string, strings: FieldOpsStrings = EN_STRINGS) => {
    return page.getByRole('button', { name: pickupAccessibleNamePattern(strings, displayRef) });
  };

  test('confirm the assigned pickup as a rider', { tag: [hosted, '@scan'] }, async ({ page }, info) => {
    const { drivers, riderPickup: rider, otherPickup, organizationId } = fixture();
    const evidence: CaseEvidence = { drivers, rpcs: [] };
    observeRpcs(page, evidence, 'rider');
    await phase(info, 'rider-pickup', async () => {
      await page.goto('/');
      await signInWithSeveralRoles(page, rider);
      await page.getByRole('tab', { name: 'More', exact: true }).click();
      await expect(page.getByTestId('mobile-v2-start-driver-shift'), 'rider device is online and registered')
        .toBeEnabled();
      await expect(page.getByText(EN_STRINGS.more.driverShift, { exact: true }), 'More shows the shift summary').toBeVisible();
      await expect(page.getByTestId('mobile-v2-end-driver-shift'), 'More offers ending the shift').toBeVisible();
      await expect(page.getByRole('button', { name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles.supervisor), exact: true })).toHaveCount(0);
      const riderRead = (response: Response) => rpc('resolve_fieldops_pickups_v1')(response)
        && response.request().postDataJSON().p_active_role === 'rider';
      const [selected, initial] = await Promise.all([
        page.waitForResponse(rpc('auth_set_active_role_v1')), page.waitForResponse(riderRead),
        page.getByRole('button', { name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles.rider), exact: true }).click(),
      ]);
      expect(selected.ok(), 'rider role selection succeeded').toBe(true);
      expect(await selected.json()).toMatchObject({ active_role: 'rider', organization_id: organizationId });
      expect(initial.ok(), 'rider pickup read succeeded').toBe(true);
      const initialRows = await initial.json();
      expect(initialRows.map((item: { meta: { route_stop_id: string } }) => item.meta.route_stop_id))
        .toEqual([rider.routeStopId]);

      await openPickups(page, EN_STRINGS.shell.openMenu, 'Pickups');
      await expect(pickupButton(page, rider.trackingNumber)).toBeVisible();
      await expect(pickupButton(page, otherPickup.trackingNumber)).toHaveCount(0);
      await pickupButton(page, rider.trackingNumber).click();
      await expect(page.getByText(rider.trackingNumber, { exact: true })).toBeVisible();

      await page.getByRole('button', { name: EN_STRINGS.pickupDetail.continueScanningOne, exact: true }).click();
      const scanner = page.getByTestId('mobile-v2-stop-scan-scanner-input');
      await expect(scanner).toBeVisible();
      await expect(scanner).toBeFocused();
      const [scan] = await Promise.all([
        page.waitForResponse(rpc('record_scan_event_v1')),
        scanner.fill(rider.parcels[0].barcode).then(() => scanner.press('Enter')),
      ]);
      expect(scan.ok(), 'assigned pickup parcel scan succeeded').toBe(true);
      expect(scan.request().postDataJSON().p_scan.barcode).toBe(rider.parcels[0].barcode);
      await expect(page.getByTestId('mobile-v2-stop-scan-status')).toHaveText(
        EN_STRINGS.pickupDetail.scanPicked.replace('{picked}', '1').replace('{expected}', '1'),
      );
      await scanSheet(page).click();
      await page.getByTestId('mobile-action-tasks.complete').click();
      await page.getByPlaceholder('Who received the pickup?').fill('Generated pickup contact');
      const [closeout] = await Promise.all([
        page.waitForResponse(rpc(proofRpc)),
        page.getByTestId('mobile-action-composer-queue').click(),
      ]);
      expect(closeout.ok(), 'assigned pickup closeout succeeded').toBe(true);
      const receipt = await responseRow(closeout);
      expect(receipt).toMatchObject({
        ok: true, stop_id: rider.routeStopId, task_event_id: expect.stringMatching(opaqueId),
        workflow_run_id: expect.stringMatching(opaqueId), shipment_action_id: expect.stringMatching(opaqueId),
      });
      await expect(page.getByText(EN_STRINGS.pickupsScreen.statusPickedUp, { exact: true })).toBeVisible();

      const [persisted] = await Promise.all([page.waitForResponse(riderRead), page.reload()]);
      expect(persisted.ok(), 'pickup reload read succeeded').toBe(true);
      expect(await persisted.json()).toMatchObject([{
        meta: {
          route_stop_id: rider.routeStopId, pickup_status: 'completed', picked: 1,
          task_event_id: receipt.task_event_id, workflow_run_id: receipt.workflow_run_id,
          shipment_action_id: receipt.shipment_action_id,
        },
      }]);
      const stored = await proofState(rider);
      expect(stored).toMatchObject({
        status: 'done', actor_user_id: rider.id, task_status: 'completed', task_event_id: receipt.task_event_id,
      });
      const scans = (await ledger(rider, drivers[0])).filter(scan => scan.route_stop_id === rider.routeStopId);
      expect(scans).toEqual([expect.objectContaining({
        actor_user_id: rider.id, barcode: rider.parcels[0].barcode, mode: 'scanner',
      })]);

    }, evidence, 'rider');
  });
  test('captures the completed pickup detail in every supported locale and theme',
    { tag: [hosted, '@scan'] }, async ({ page }, info) => {
      const { drivers, riderPickup: rider } = fixture();
      const evidence: CaseEvidence = { drivers, rpcs: [] };
      observeRpcs(page, evidence, 'rider');
      await phase(info, 'rider-pickup-captures', async () => {
        await page.goto('/');
        await signInWithSeveralRoles(page, rider);
        await page.getByRole('tab', { name: 'More', exact: true }).click();
        const chooseRider = page.getByRole('button', {
          name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles.rider), exact: true,
        });
        const riderRead = (response: Response) => rpc('resolve_fieldops_pickups_v1')(response)
          && response.request().postDataJSON().p_active_role === 'rider';
        const [selected, initial] = await Promise.all([
          page.waitForResponse(rpc('auth_set_active_role_v1')),
          page.waitForResponse(riderRead),
          chooseRider.click(),
        ]);
        expect(selected.ok(), 'rider role selection succeeded').toBe(true);
        expect(initial.ok(), 'rider pickup read succeeded').toBe(true);
        await openPickups(page, EN_STRINGS.shell.openMenu, 'Pickups');
        await page.getByRole('button', { name: EN_STRINGS.pickupsScreen.tabDoneA11y }).click();
        await expect(page.getByText(EN_STRINGS.pickupsScreen.statusPickedUp, { exact: true })).toBeVisible();
        await pickupButton(page, rider.trackingNumber).click();

        mkdirSync(artifactDir(), { recursive: true });
        const desktop = page.viewportSize()!;
        for (const [language, strings, label] of [
          ['en', EN_STRINGS, 'Pickups'], ['ar', AR_STRINGS, 'الاستلامات'],
        ] as const) {
          for (const theme of ['light', 'dark'] as const) {
            await page.evaluate(({ keys, locale, theme }) => {
              window.localStorage.setItem(keys.locale, locale);
              window.localStorage.setItem(keys.theme, theme);
            }, { keys: MOBILE_V2_KV_KEYS, locale: language === 'en' ? 'en-SA' : 'ar-SA', theme });
            await page.reload();
            await openPickups(page, strings.shell.openMenu, label);
            await page.getByRole('button', { name: strings.pickupsScreen.tabDoneA11y }).click();
            await expect(page.getByRole('tablist')).toHaveCSS('background-color', tabBarColor(theme));
            await expect(page.getByText(strings.pickupsScreen.statusPickedUp, { exact: true })).toBeVisible();
            await pickupButton(page, rider.trackingNumber, strings).click();
            const quantity = language === 'ar' ? '١/١' : '1/1';
            for (const [size, dimensions] of [['desktop', desktop], ['phone', { width: 390, height: 844 }]] as const) {
              await page.setViewportSize(dimensions);
              const complete = page.getByText(quantity, { exact: true });
              await complete.scrollIntoViewIfNeeded();
              await expect(complete).toBeInViewport();
              await page.screenshot({
                path: join(artifactDir(), `rider-pickup-${size}-${theme}-${language}.png`),
                animations: 'disabled',
              });
            }
          }
        }
      }, evidence, 'rider');
    });

});

test.describe('rider delivery proof', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('complete the assigned delivery in the rider role', { tag: [hosted, '@proof'] }, async ({ page }, info) => {
    const { drivers, rider, handoverMode, organizationId } = fixture();
    const evidence: CaseEvidence = { drivers, rpcs: [] };
    await phase(info, 'rider-delivery', async () => {
      if (!rider.recipientOtp || !/^\d{4}$/.test(rider.recipientOtp)) {
        throw new Error('Missing generated rider recipient identity challenge');
      }
      await page.goto('/');
      await signInWithSeveralRoles(page, rider);
      await page.getByRole('tab', { name: 'More', exact: true }).click();
      const choose = (role: keyof typeof EN_STRINGS.header.roles) => page.getByRole('button', {
        name: EN_STRINGS.more.switchRole.replace('{role}', EN_STRINGS.header.roles[role]), exact: true,
      });
      await expect(choose('rider')).toBeVisible();
      await expect(choose('loader')).toHaveCount(0);
      await expect(choose('supervisor')).toHaveCount(0);
      const [selected, routeTasks] = await Promise.all([
        page.waitForResponse(rpc('auth_set_active_role_v1')),
        page.waitForResponse(response => rpc(tasksReadRpc)(response)
          && response.request().postDataJSON().p_active_role === 'rider'),
        choose('rider').click(),
      ]);
      expect(selected.ok(), 'rider role selection succeeded').toBe(true);
      expect(await selected.json()).toMatchObject({ active_role: 'rider', organization_id: organizationId });
      expect(routeTasks.ok(), 'rider tasks read succeeded').toBe(true);
      const tasks: DriverTask[] = await routeTasks.json();
      expect(tasks.filter(task => task.task_id.startsWith('stop:')).map(task => task.task_id))
        .toEqual([`stop:${rider.routeStopId}`]);

      await routeTab(page).click();
      await expect(routeStop(page, rider)).toBeVisible();
      for (const other of drivers) await expect(routeStop(page, other)).toHaveCount(0);
      await readStop(page, rider, routeStop(page, rider));
      const { photo, signature } = await captureDeliveryProof(page, handoverMode, rider.recipientOtp);
      const [response] = await Promise.all([
        page.waitForResponse(rpc(proofRpc)),
        page.getByRole('button', { name: EN_STRINGS.pod.commit, exact: true }).click(),
      ]);
      expect(response.ok(), 'rider proof submission succeeded').toBe(true);
      const receipt = await responseRow(response);
      expect(receipt).toMatchObject({ ok: true, state: 'done', stop_id: rider.routeStopId });
      await expect(page.getByText(EN_STRINGS.delivered.title, { exact: true })).toBeVisible();

      const [activeRole] = await Promise.all([page.waitForResponse(rpc('auth_get_active_role_v1')), page.reload()]);
      expect(activeRole.ok(), 'persisted rider role read succeeded').toBe(true);
      expect(await activeRole.json()).toMatchObject({
        active_role: 'rider', assigned_roles: expect.arrayContaining(['driver', 'rider']),
      });
      const after = await openProofStop(page, rider);
      await visibleProof(page, after, true);
      const persisted = await proofState(rider);
      expect(persisted).toMatchObject({
        status: 'done', outcome: 'delivered', actor_user_id: rider.id,
        proof: { scan: true, photo: true, sig: true, otp: true }, has_raw_otp: false,
        task_status: 'completed', shipment_status: 'delivered',
        task_event_id: receipt.task_event_id, decision_log_id: receipt.decision_log_id,
        signature_artifact_id: signature,
      });
      expect(persisted.otp).toEqual(verifiedRecipientOtp);
      expect(persisted.artifact_ids?.slice().sort()).toEqual([photo, signature].sort());
      evidence.proof = persisted;

      mkdirSync(artifactDir(), { recursive: true });
      const desktop = page.viewportSize()!;
      for (const [language, strings, route] of [
        ['en', EN_STRINGS, 'Route'], ['ar', AR_STRINGS, 'المسار'],
      ] as const) {
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate(({ keys, locale, theme }) => {
            window.localStorage.setItem(keys.locale, locale);
            window.localStorage.setItem(keys.theme, theme);
          }, { keys: MOBILE_V2_KV_KEYS, locale: language === 'en' ? 'en-SA' : 'ar-SA', theme });
          await page.reload();
          await page.getByRole('tab', { name: route, exact: true }).click();
          const label = strings.route.stopA11y
            .replace('{seq}', language === 'ar' ? '\u2068١\u2069' : '1')
            .replace('{customer}', language === 'ar' ? `\u2068${rider.trackingNumber}\u2069` : rider.trackingNumber);
          await readStop(page, rider, page.getByRole('button', { name: label, exact: true }));
          await expect(page.getByRole('tablist')).toHaveCSS('background-color',
            tabBarColor(theme));
          for (const [size, dimensions] of [['desktop', desktop], ['phone', { width: 390, height: 844 }]] as const) {
            await page.setViewportSize(dimensions);
            const complete = page.getByRole('button', { name: strings.stop.deliveryCompleted, exact: true });
            await complete.scrollIntoViewIfNeeded();
            await expect(complete).toBeInViewport();
            await page.screenshot({
              path: join(artifactDir(), `rider-delivery-${size}-${theme}-${language}.png`),
              animations: 'disabled',
            });
          }
        }
      }
    }, evidence, 'rider');
  });
});

async function damageHolds(driver: Driver) {
  const db = disposableDatabase();
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT h.id, h.parcel_id, h.organization_id, h.reported_by_user_id, h.status, h.decision_log_id,
              d.organization_id AS decision_organization_id, d.decision_category, d.resource_type,
              d.resource_id AS decision_resource_id, d.decision_outcome,
              d.decision_inputs->>'actor_user_id' AS decision_actor_user_id,
              d.decision_inputs->>'parcel_id' AS decision_parcel_id
         FROM public.shipment_holds h
         LEFT JOIN public.decision_log d ON d.id = h.decision_log_id
        WHERE h.parcel_id = ANY($1::uuid[]) OR h.reported_by_user_id = $2
        ORDER BY h.created_at, h.id`,
      [driver.parcels.map(parcel => parcel.id), driver.id],
    );
    return rows;
  } finally {
    await db.end();
  }
}

// #1718: the damage-hold driver holds the second parcel of a two-parcel stop; the hold names that parcel only.
test('damage hold saves the picked second parcel', { tag: [hosted, '@damage'] }, async ({ browser, baseURL }, info) => {
  const { drivers: [other], damageHoldDriver: driver, organizationId } = fixture();
  const evidence: CaseEvidence = { drivers: [driver, other], rpcs: [] };
  const { stop, damageHold: copy } = EN_STRINGS;
  const { viewport, hasTouch, colorScheme } = info.project.use;
  // The project's storageState is driver A's session and newContext inherits it; the damage-hold driver starts signed out.
  const context = await browser.newContext({
    baseURL, viewport, hasTouch, colorScheme, serviceWorkers: 'block', storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await context.newPage();
    await phase(info, 'damage-hold', async () => {
      expect(driver.parcels).toHaveLength(2);
      const [first, second] = driver.parcels;
      await signIn(page, baseURL!, driver, 'damage-hold');
      await routeTab(page).click();
      const before = await openStop(page, driver, routeStop(page, driver));
      expect(before.map(parcel => parcel.status)).toEqual(['pending', 'pending']);
      await visibleParcels(page, before);
      expect(await damageHolds(driver)).toEqual([]);

      const damageHold = page.getByRole('button', { name: stop.reportDamagedParcel, exact: true });
      await damageHold.click();
      await expect(page.getByText(stop.pickDamagedParcel, { exact: true })).toBeVisible();
      await page.getByRole('button', { name: `Parcel ${second.barcode} pending`, exact: true }).click();
      await damageHold.click();
      await expect(page.getByText(copy.subtitle.replace('{parcel}', () => second.barcode), { exact: true })).toBeVisible();
      await page.getByPlaceholder(copy.notePlaceholder, { exact: true }).fill('Crushed corner');
      await page.getByRole('button', { name: copy.capturePhoto, exact: true }).click();
      await expect(page.locator('video')).toHaveJSProperty('readyState', 4);
      // The open camera adds a second button with the same name after the photo card.
      await registerProofArtifact(page, page.getByRole('button', { name: copy.capturePhoto, exact: true }).last());
      await expect(page.getByRole('button', { name: copy.photoRetakeLabel, exact: true })).toBeVisible();
      const [response] = await Promise.all([
        page.waitForResponse(rpc('submit_fieldops_damage_hold_v1')),
        page.getByRole('button', { name: copy.quarantineLabel, exact: true }).click(),
      ]);
      expect(response.request().postDataJSON().p_parcel_id).toBe(second.id);
      expect(response.status()).toBe(200);
      const result = await responseRow(response);
      expect(result).toEqual(expect.objectContaining({
        ok: true, state: 'open', parcel_id: second.id,
        hold_id: expect.stringMatching(opaqueId), decision_log_id: expect.stringMatching(opaqueId),
      }));
      await expect(page.getByText(copy.queueConfirmed, { exact: true })).toBeVisible();

      await page.reload();
      await routeTab(page).click();
      const afterDetail = await readStop(page, driver, routeStop(page, driver));
      const firstAfter = afterDetail.parcels.find(parcel => parcel.code === first.barcode);
      const secondAfter = afterDetail.parcels.find(parcel => parcel.code === second.barcode);
      expect(firstAfter).toEqual(expect.objectContaining({
        id: first.id, code: first.barcode, status: 'pending', state: 'pending', reason_code: null,
      }));
      expect(firstAfter?.hold_id).toBeUndefined();
      expect(secondAfter).toEqual(expect.objectContaining({
        id: second.id, code: second.barcode, status: 'damaged', state: 'held',
        reason_code: 'crushed', hold_id: result.hold_id, hold_status: 'open',
      }));
      await visibleParcels(page, [{ code: first.barcode, status: 'pending' }]);
      await expect(page.getByRole('button', {
        name: stop.parcelA11yWithReason
          .replace('{code}', () => second.barcode)
          .replace('{status}', () => stop.parcelStatus.held)
          .replace('{reason}', () => copy.severity.crushed),
        exact: true,
      })).toBeVisible();
      await expect(page.getByTestId(`mobile-v2-stop-parcel-hold-reason-${second.id}`)).toHaveText(
        stop.parcelHoldReason.replace('{reason}', () => copy.severity.crushed),
      );
      // The pick does not survive the reload: Damage hold asks again.
      await damageHold.click();
      await expect(page.getByText(stop.pickDamagedParcel, { exact: true })).toBeVisible();

      // Verify the same server hold contract renders in Arabic after reload with no client inference.
      await page.evaluate((key) => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
      await page.reload();
      await page.getByRole('tab', { name: 'المسار', exact: true }).click();
      const arStopName = AR_STRINGS.route.stopA11y
        .replace('{seq}', '\u2068١\u2069')
        .replace('{customer}', `\u2068${driver.trackingNumber}\u2069`);
      await readStop(page, driver, page.getByRole('button', { name: arStopName, exact: true }));
      await expect(page.getByRole('button', {
        name: AR_STRINGS.stop.parcelA11y
          .replace('{code}', () => `\u2068${first.barcode}\u2069`)
          .replace('{status}', () => AR_STRINGS.stop.parcelStatus.pending),
        exact: true,
      })).toBeVisible();
      await expect(page.getByRole('button', {
        name: AR_STRINGS.stop.parcelA11yWithReason
          .replace('{code}', () => `\u2068${second.barcode}\u2069`)
          .replace('{status}', () => AR_STRINGS.stop.parcelStatus.held)
          .replace('{reason}', () => AR_STRINGS.damageHold.severity.crushed),
        exact: true,
      })).toBeVisible();
      await expect(page.getByTestId(`mobile-v2-stop-parcel-hold-reason-${second.id}`)).toHaveText(
        AR_STRINGS.stop.parcelHoldReason.replace('{reason}', () => AR_STRINGS.damageHold.severity.crushed),
      );
      expect(await damageHolds(driver)).toEqual([{
        id: result.hold_id, parcel_id: second.id, organization_id: organizationId, reported_by_user_id: driver.id,
        status: 'open', decision_log_id: result.decision_log_id,
        decision_organization_id: organizationId, decision_category: 'fieldops_damage_hold',
        resource_type: 'shipment_hold', decision_resource_id: result.hold_id, decision_outcome: 'open',
        decision_actor_user_id: driver.id, decision_parcel_id: second.id,
      }]);
    }, evidence);
  } finally {
    await context.close();
  }
});

// File one report and reopen it in each capture variant.
test('a driver incident persists and reopens with an Arabic receipt', { tag: [hosted, '@proof'] }, async ({ page }, info) => {
  const { drivers, organizationId } = fixture();
  const [driver] = drivers;
  const evidence: CaseEvidence = { drivers, rpcs: [] };
  const copy = AR_STRINGS.incident;
  const statement = 'أبلغ العميل عن تأخر الطرد عند البوابة الشرقية.';
  const more = page.getByRole('tab', { name: AR_STRINGS.more.title, exact: true });
  const report = page.getByRole('button', { name: AR_STRINGS.more.reportIncident, exact: true });
  const receipt = page.getByTestId('mobile-v2-incident-latest-receipt');

  observeRpcs(page, evidence);
  await phase(info, 'incident-report', async () => {
    await readTasks(page);
    await page.evaluate(key => window.localStorage.setItem(key, 'ar-SA'), MOBILE_V2_KV_KEYS.locale);
    await page.reload();
    await more.click();
    await report.click();
    await page.getByRole('button', {
      name: copy.selectTypeAccessibilityLabel.replace('{type}', copy.types.complaint), exact: true,
    }).click();
    await page.getByPlaceholder(copy.statementPlaceholder, { exact: true }).fill(statement);
    const [saved] = await Promise.all([
      page.waitForResponse(rpc(incidentSubmitRpc)),
      page.getByRole('button', { name: copy.submitAccessibilityLabel, exact: true }).click(),
    ]);
    expect(saved.ok(), 'incident report write succeeded').toBe(true);
    const write = await responseRow(saved);
    expect(write).toMatchObject({
      ok: true, state: 'low', type_id: 'complaint',
      incident_id: expect.stringMatching(opaqueId), decision_log_id: expect.stringMatching(opaqueId),
    });
    const incident = {
      incident_id: write.incident_id, decision_log_id: write.decision_log_id,
      type_id: 'complaint', severity: 'low', statement, stop_id: null, photo_storage_path: null,
    };
    const receiptMeta = `البلاغ \u2068${incident.incident_id.slice(0, 8)}\u2069 - القرار \u2068${incident.decision_log_id.slice(0, 8)}\u2069`;
    await expect(receipt).toContainText(receiptMeta);

    const db = disposableDatabase();
    await db.connect();
    try {
      const { rows } = await db.query(
        `SELECT i.id AS incident_id, i.decision_log_id, i.type_id, i.severity, i.statement,
                i.stop_id, i.photo_storage_path, i.organization_id, i.reported_by_user_id
           FROM public.fieldops_v2_incidents i
           JOIN public.decision_log d ON d.id = i.decision_log_id AND d.organization_id = i.organization_id
          WHERE i.id = $1 AND d.resource_id = i.id AND d.resource_type = 'fieldops_v2_incident'
            AND d.decision_category = 'fieldops_incident' AND d.decision_outcome = i.severity`,
        [incident.incident_id],
      );
      expect(rows).toEqual([{ ...incident, organization_id: organizationId, reported_by_user_id: driver.id }]);
    } finally {
      await db.end();
    }

    mkdirSync(artifactDir(), { recursive: true });
    for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
      const { viewport, colorScheme } = project.use;
      if (!viewport || (colorScheme !== 'light' && colorScheme !== 'dark')) {
        throw new Error(`Missing capture viewport or theme for ${project.name}`);
      }
      await page.setViewportSize(viewport);
      await page.evaluate(({ key, theme }) => window.localStorage.setItem(key, theme),
        { key: MOBILE_V2_KV_KEYS.theme, theme: colorScheme });
      await page.reload();
      await more.click();
      await expect(page.getByRole('tablist')).toHaveCSS('background-color',
        tabBarColor(colorScheme));
      const [reopened] = await Promise.all([page.waitForResponse(rpc(incidentReadbackRpc)), report.click()]);
      expect(reopened.ok(), 'latest incident read succeeded after reload').toBe(true);
      expect(await reopened.json()).toMatchObject({
        active_role: 'driver', latest_incident: { ...incident, submitted_at: expect.any(String) },
      });

      await expect(receipt.getByText('تم حفظ آخر بلاغ', { exact: true })).toBeVisible();
      await expect(receipt.getByText('شكوى عميل - الخطورة: منخفضة', { exact: true })).toBeVisible();
      await expect(receipt.getByText(statement, { exact: true })).toBeVisible();
      await expect(receipt).toContainText(receiptMeta);
      await expect(receipt).toContainText(/[٠-٩]{1,2}:[٠-٩]{2}/);
      await expect(receipt).not.toContainText(/Latest incident saved|-\s*severity\b|-\s*decision\b/i);
      await receipt.scrollIntoViewIfNeeded();
      await expect(receipt).toBeInViewport();
      await page.screenshot({
        path: join(artifactDir(), `${project.name}-incident-report-ar.png`), animations: 'disabled',
      });
    }
  }, evidence);
});

test('signed-in telemetry survives disconnect and a lost acknowledgement, then drains once',
  { tag: [hosted, '@proof'] }, async ({ page, context }) => {
    const { drivers: [driver], organizationId } = fixture();
    const key = `fieldops_telemetry_events_v1.${organizationId}.${driver.id}`;
    const ingest = 'ingest_fieldops_mobile_telemetry_v1';
    const queue = () => page.evaluate(storageKey => {
      const rows: { idempotency_key: string; event_type: string; offline?: boolean }[] =
        JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      return rows.filter(row => row.event_type === 'mobile.connectivity' && row.offline).map(row => row.idempotency_key);
    }, key);
    await page.goto('/');
    await expect(tasksTab(page)).toBeVisible();
    await expect.poll(queue).toEqual([]);
    await context.setOffline(true);
    await expect.poll(queue).toHaveLength(1);
    const [id] = await queue();
    expect(id).toMatch(opaqueId);
    const containsEvent = (request: Request) => request.method() === 'POST' &&
      request.postDataJSON().p_events.some((event: { idempotency_key: string }) => event.idempotency_key === id);
    // Commit the first batch on the disposable backend but drop its acknowledgement.
    const url = `${apiOrigin()}/rest/v1/rpc/${ingest}`;
    let firstAccepted = 0;
    await page.route(url, async route => {
      if (!containsEvent(route.request()) || firstAccepted) return route.fallback();
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      firstAccepted = (await result.json()).accepted;
      await route.abort('internetdisconnected');
    });
    const [failed] = await Promise.all([
      page.waitForEvent('requestfailed', request => request.url() === url && containsEvent(request)),
      context.setOffline(false),
    ]);
    expect(firstAccepted).toBeGreaterThan(0);
    expect(await queue()).toContain(id);
    await context.setOffline(true);
    await expect.poll(queue).toHaveLength(2);
    const [saved] = await Promise.all([
      page.waitForResponse(response => rpc(ingest)(response) && containsEvent(response.request())),
      context.setOffline(false),
    ]);
    expect(saved.ok()).toBe(true);
    const { received, accepted, deduped } = await saved.json();
    expect(received).toBe(saved.request().postDataJSON().p_events.length);
    expect(accepted + deduped).toBe(received);
    // The queue is capped. Count the exact overlap after new requests during reconnect.
    const keys = (request: Request): string[] => request.postDataJSON().p_events.map(
      (event: { idempotency_key: string }) => event.idempotency_key,
    );
    const committed = new Set(keys(failed));
    const replay = keys(saved.request()).filter(key => committed.has(key));
    expect(replay).toContain(id);
    expect(deduped).toBe(replay.length);
    expect(saved.request().headers().traceparent).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
    expect(saved.request().headers().traceparent).not.toBe(failed.headers().traceparent);
    await expect.poll(queue).toEqual([]);
    const db = disposableDatabase();
    await db.connect();
    try {
      const { rows } = await db.query(
        'SELECT organization_id, user_id, offline FROM public.fieldops_mobile_telemetry_events WHERE idempotency_key = $1', [id],
      );
      expect(rows).toEqual([{ organization_id: organizationId, user_id: driver.id, offline: true }]);
    } finally { await db.end(); }
  });

test('an Arabic Outbox replays a queued driver return and stays drained on reload', { tag: [hosted, '@proof'] }, async ({ page }, info) => {
  const { drivers, organizationId } = fixture();
  const [driver] = drivers;
  const evidence: CaseEvidence = { drivers, rpcs: [] };
  const copy = AR_STRINGS.outbox;
  const header = AR_STRINGS.header;
  const stopKey = [driver.routeStopId, driver.routeRunId, organizationId];
  const origin = apiOrigin();
  const submitUrl = origin + '/rest/v1/rpc/' + returnReceivedRpc;
  const sync = page.getByRole('button', { name: copy.flushNowA11y, exact: true });
  const routeTab = page.getByRole('tab', { name: AR_STRINGS.route.title, exact: true });
  const syncingToast = page.getByRole('alert').filter({ hasText: copy.syncingToast });
  const bootLog = (response: Response) => rpc(uiEventLogRpc)(response)
    && response.request().postDataJSON().p_events?.some((event: { event_type?: string }) => event.event_type === 'mobile_boot');
  const openOutbox = async () => {
    await page.getByRole('button', { name: AR_STRINGS.shell.openMenu, exact: true }).click();
    // The menu shows the name the server's navigation gives this screen.
    await page.getByRole('link', { name: 'صندوق الصادر', exact: true }).click();
    await expect(sync).toBeVisible();
  };
  const assertOutbox = async (pending: boolean) => {
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByText(copy.title, { exact: true })).toBeVisible();
    const count = pending ? header.outboxActiveOne : header.outboxQueued.replace('{count}', '٠');
    await expect(page.getByText(header.outboxSub.replace('{outbox}', count)
      .replace('{network}', header.online), { exact: true })).toBeVisible();
    await expect(page.getByLabel(copy.connectivityStatusA11y.replace('{status}', copy.connectivity.online), {
      exact: true,
    })).toBeVisible();
    await expect(sync).toHaveText(copy.flushNow);
    const row = page.getByText(copy.writeKinds.other, { exact: true });
    if (pending) {
      await expect(row).toBeVisible();
      await expect(page.getByText(copy.entryStatuses.queued, { exact: true })).toBeVisible();
      await expect(page.getByText(new RegExp(driver.routeStopId))).toHaveText(/[٠-٩]{1,2}:[٠-٩]{2}/);
    } else {
      await expect(row).toHaveCount(0);
      await expect(page.getByText(copy.emptyTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(copy.emptySyncedBody, { exact: true })).toBeVisible();
    }
    await expect(page.locator('body')).not.toContainText(
      /\b(?:Outbox|Online|Offline|Syncing|Flush now|Queued|Pending|Retrying|Sent|Failed|All caught up|No pending writes|Stop update|POD commit|Cash drop|Customer message)\b|pending-write|[0-9٠-٩]+\s+active\b/i,
      { useInnerText: true },
    );
  };

  observeRpcs(page, evidence);
  await phase(info, 'outbox-replay', async () => {
    const db = disposableDatabase();
    await db.connect();
    try {
      const { rows: [before] } = await db.query(
        'SELECT metadata FROM public.route_stops WHERE id = $1 AND route_run_id = $2 AND organization_id = $3',
        stopKey,
      );
      expect(before).toBeDefined();
      const { rows: [priorSyncPolicy] } = await db.query(
        `SELECT s.scope_type, s.cached_value, v.schema_version
             FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id
            WHERE s.category = 'mobile_sync_policy'
              AND ((s.scope_type = 'tenant' AND s.scope_id = $1) OR (s.scope_type = 'global' AND s.scope_id IS NULL))
            ORDER BY (s.scope_type = 'tenant') DESC
            LIMIT 1`,
        [organizationId],
      );
      expect(priorSyncPolicy, 'sync policy exists for the generated tenant or globally').toBeDefined();
      const upsertSyncPolicy = async (overrides: Record<string, boolean>, changeReason: string) => {
        const { rows: [policy] } = await db.query<PolicyIds>(
          `SELECT settings_id, settings_version_id FROM public.upsert_settings_value_v1(
               'mobile_sync_policy', 'tenant', $1, $2::jsonb || $3::jsonb, $4, $5
             )`,
          [organizationId, priorSyncPolicy.cached_value, overrides, priorSyncPolicy.schema_version, changeReason],
        );
        return policy;
      };
      // Keep background sync from racing the Outbox button while the driver's return is queued.
      const manualSyncPolicy = await upsertSyncPolicy({ enabled: true, auto_sync_on_reconnect: false },
        'Generated FieldOps Outbox manual replay');
      const temporaryVersions = [manualSyncPolicy.settings_version_id];
      let restored = false;
      const restoreSyncPolicy = async () => {
        if (restored) return;
        if (priorSyncPolicy.scope_type === 'tenant') {
          await upsertSyncPolicy({}, 'Restore generated tenant sync policy after Outbox journey');
        } else {
          await db.query(
            'DELETE FROM public.settings WHERE id = $1 AND settings_version_id = ANY($2::uuid[])',
            [manualSyncPolicy.settings_id, temporaryVersions],
          );
          await db.query('DELETE FROM public.settings_versions WHERE id = ANY($1::uuid[])', [temporaryVersions]);
        }
        restored = true;
      };
      try {
        const { rowCount } = await db.query(
          `UPDATE public.route_stops SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"status":"failed"}'::jsonb
            WHERE id = $1 AND route_run_id = $2 AND organization_id = $3`,
          stopKey,
        );
        expect(rowCount).toBe(1);
        // Drop any mid-flight startup outbox row frozen into driver-a.json during @auth sign-in,
        // while keeping localStorage intact across subsequent page.reload() persistence checks.
        await page.addInitScript(({ localeKey, resetKey }) => {
          window.localStorage.setItem(localeKey, 'ar-SA');
          if (window.sessionStorage.getItem(resetKey) !== '1') {
            window.sessionStorage.setItem(resetKey, '1');
            for (const key of Object.keys(window.localStorage)) {
              if (key.startsWith('fieldops:outbox:v1:')) window.localStorage.removeItem(key);
            }
          }
        }, { localeKey: MOBILE_V2_KV_KEYS.locale, resetKey: '__fieldops_outbox_replay_reset__' });
        const [policy] = await Promise.all([page.waitForResponse(rpc(syncPolicyRpc)), page.goto('/')]);
        expect(policy.ok()).toBe(true);
        expect(await responseRow(policy)).toMatchObject({
          ...manualSyncPolicy, scope_type: 'tenant', scope_id: organizationId,
          value: { enabled: true, auto_sync_on_reconnect: false },
        });
        // Drain the real startup telemetry before adding the driver's return.
        await openOutbox();
        await expect(page.getByText(copy.entryStatuses.queued, { exact: true })).toBeVisible({ timeout: 20_000 });
        const [boot] = await Promise.all([page.waitForResponse(bootLog), sync.click()]);
        expect(boot.ok(), 'startup telemetry reached the backend').toBe(true);
        await expect(page.getByText(copy.emptySyncedBody, { exact: true })).toBeVisible();
        await routeTab.click();
        const stopName = AR_STRINGS.route.stopA11y
          .replace('{seq}', '\u2068١\u2069')
          .replace('{customer}', `\u2068${driver.trackingNumber}\u2069`);
        const stop = page.getByRole('button', { name: stopName, exact: true });
        expect((await readStop(page, driver, stop)).closeout?.state).toBe('failed');

        // Drop only the initial return request. All reads and the replay use the disposable backend.
        await page.route(submitUrl, route => route.request().method() === 'POST'
          ? route.abort('internetdisconnected') : route.fallback());
        const returnQueued = AR_STRINGS.delivered.waitingToSend;
        const [failed] = await Promise.all([
          page.waitForEvent('requestfailed', request => rpcName(request, origin) === returnReceivedRpc),
          expect(page.getByRole('alert').filter({ hasText: returnQueued })).toHaveText(returnQueued),
          page.getByRole('button', { name: AR_STRINGS.stop.markReturnReceived, exact: true }).click(),
        ]);
        await expect(page.getByRole('alert').filter({ hasText: AR_STRINGS.stop.returnRecordFailed })).toHaveCount(0);
        const queued = failed.postDataJSON();
        expect(queued).toEqual({ p_stop_id: driver.routeStopId, p_idempotency_key: expect.stringMatching(opaqueId) });
        await page.unroute(submitUrl);

        await routeTab.click();
        await openOutbox();
        await assertOutbox(true);
        expect(evidence.rpcs.filter(entry => entry.name === returnReceivedRpc)).toEqual([
          expect.objectContaining({ status: null, failure: 'network-error' }),
        ]);

        const [saved] = await Promise.all([
          page.waitForResponse(rpc(returnReceivedRpc)),
          expect(syncingToast).toHaveText(copy.syncingToast),
          sync.click(),
        ]);
        expect(saved.ok(), 'the queued return reached the backend').toBe(true);
        expect(saved.request().postDataJSON()).toEqual(queued);
        const write = await responseRow(saved);
        expect(write).toMatchObject({
          ok: true, state: 'rto', stop_id: driver.routeStopId, decision_log_id: expect.stringMatching(opaqueId),
        });
        evidence.proof = write;
        await expect(page.getByText(copy.emptySyncedBody, { exact: true })).toBeVisible();

        const captureSyncPolicy = await upsertSyncPolicy({ enabled: true, auto_sync_on_reconnect: true },
          'Generated FieldOps Outbox reload captures');
        temporaryVersions.push(captureSyncPolicy.settings_version_id);
        mkdirSync(artifactDir(), { recursive: true });
        for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
          const { viewport, colorScheme } = project.use;
          if (!viewport || (colorScheme !== 'light' && colorScheme !== 'dark')) {
            throw new Error('Missing capture viewport or theme for ' + project.name);
          }
          await page.setViewportSize(viewport);
          await page.evaluate(({ key, theme }) => window.localStorage.setItem(key, theme),
            { key: MOBILE_V2_KV_KEYS.theme, theme: colorScheme });
          // Every reload enqueues startup telemetry. Wait for the real automatic drain before capturing.
          const [boot] = await Promise.all([page.waitForResponse(bootLog, { timeout: 40_000 }), page.reload()]);
          expect(boot.ok(), 'reload telemetry reached the backend').toBe(true);
          await openOutbox();
          await assertOutbox(false);
          await expect(page.getByRole('tablist')).toHaveCSS('background-color',
            tabBarColor(colorScheme));
          await page.screenshot({
            path: join(artifactDir(), project.name + '-outbox-replay-ar.png'), animations: 'disabled',
          });
        }
        await restoreSyncPolicy();
        expect(evidence.rpcs.filter(entry => entry.name === returnReceivedRpc)).toHaveLength(2);

        const { rows } = await db.query(
          `SELECT dl.id, rs.metadata->>'status' AS status, dl.decision_outcome AS outcome,
                  dl.decision_inputs->>'actor_user_id' AS actor_user_id,
                  dl.decision_inputs->>'previous_status' AS previous_status
             FROM public.route_stops rs JOIN public.decision_log dl
               ON dl.organization_id = rs.organization_id AND dl.resource_id = rs.id
            WHERE rs.id = $1 AND rs.route_run_id = $2 AND rs.organization_id = $3
              AND dl.correlation_id = $4 AND dl.resource_type = 'route_stop'
              AND dl.decision_category = 'fieldops_return_received' AND dl.decision_point = 'mark_return_received'`,
          [...stopKey, queued.p_idempotency_key],
        );
        expect(rows).toEqual([{
          id: write.decision_log_id, status: 'rto', outcome: 'rto', actor_user_id: driver.id, previous_status: 'failed',
        }]);
      } finally {
        try {
          await db.query(
            'UPDATE public.route_stops SET metadata = $4 WHERE id = $1 AND route_run_id = $2 AND organization_id = $3',
            [...stopKey, before.metadata],
          );
        } finally {
          await restoreSyncPolicy();
        }
      }
    } finally {
      await db.end();
    }
  }, evidence);
});

test.describe('Arabic COD closeout', () => {
  const locale = 'ar-SA';
  test.use({ locale });

  test('reopens collected COD, a balanced cash drop and a clean reconciliation after reload',
    { tag: [hosted, '@proof'] }, async ({ page }, info) => {
      const { drivers, organizationId } = fixture();
      const [driver] = drivers;
      const { id, shipmentId, routeRunId, routeStopId } = driver;
      const evidence: CaseEvidence = { drivers, rpcs: [] };
      const { cashDrop, codLedger, codLedgerCard, eor, shell } = AR_STRINGS;
      const titles = shell.screenTitles;
      const amount = 1240;
      const currency = 'SAR';
      const localizedAmount = new Intl.NumberFormat(locale, { numberingSystem: 'arab' }).format(amount);
      const compactAmount = `${localizedAmount} SAR`;
      const isolatedAmount = `\u2068${compactAmount}\u2069`;
      const reconciliationAmount = new Intl.NumberFormat(locale, {
        numberingSystem: 'arab', style: 'currency', currency, currencyDisplay: 'code',
      }).format(amount);
      const safeLocation = 'خزنة المركز';
      const cash = { currency, declared: amount, counted: amount };
      const collected = { expected_sar: amount, expected_currency: currency, safe_location: safeLocation,
        route_cash_totals: [{ currency, collected_amount: amount }] };
      const dropInputs = { currency, expected_sar: amount, actual_sar: amount, variance_sar: 0 };
      const reconInputs = { route_run_id: routeRunId, parcels_count: driver.parcels.length, mismatch_count: 0,
        cash_by_currency: [cash], wallet_status: 'synced' };
      const reconTotals = { ...reconInputs, cash_declared: amount, cash_counted: amount, cash_variance: 0 };
      const receipt = page.getByTestId('mobile-v2-eor-last-recon');
      const routeRead = (name: string) => (response: Response) => rpc(name)(response)
        && response.request().postDataJSON()?.p_context?.route_run_id === routeRunId;
      const cashRead = routeRead(cashDropReadRpc);
      const reconRead = routeRead(reconciliationReadRpc);
      const menu = page.getByRole('button', { name: shell.openMenu, exact: true });
      const appBar = page.getByRole('heading').filter({ has: menu });
      // The menu shows the name the server's navigation gives each screen.
      const open = async (title: string, menuName = title) => {
        await menu.click();
        await page.getByRole('link', { name: menuName, exact: true }).click();
        await expect(appBar.getByText(title, { exact: true })).toBeVisible();
      };
      const decisions = `FROM public.decision_log WHERE organization_id = $1
        AND decision_inputs->>'route_run_id' = $2 AND decision_inputs->>'actor_user_id' = $3
        AND decision_category IN ('fieldops_cash_drop', 'fieldops_eod_recon')`;
      const routeActor = [organizationId, routeRunId, id];
      const policyWrite = `SELECT settings_id, settings_version_id FROM public.upsert_settings_value_v1(
        'mobile_cash_policy', 'tenant', $1, $2::jsonb, $3, $4)`;

      observeRpcs(page, evidence);
      await phase(info, codReconciliationCase, async () => {
        const db = disposableDatabase();
        await db.connect();
        try {
          const { original, policy, temporary, actionId, moneyAssignmentId } = await withFixtureAdminContext(db, async (fixtureDb: Client) => {
            const { rows: [original] } = await fixtureDb.query(
              `SELECT s.cod_amount, s.cod_currency, rs.metadata, u.user_type
                 FROM public.route_stops rs
                 JOIN public.shipments s ON s.id = rs.shipment_id AND s.organization_id = rs.organization_id
                 JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
                 JOIN public.users u ON u.id = rr.driver_user_id AND u.organization_id = rr.organization_id
                WHERE rs.id = $1 AND s.id = $2 AND rr.id = $3 AND u.id = $4 AND u.organization_id = $5`,
              [routeStopId, shipmentId, routeRunId, id, organizationId],
            );
            expect(original).toBeDefined();
            expect((await fixtureDb.query(`SELECT id ${decisions}`, routeActor)).rows).toEqual([]);

            const { rows: [policy] } = await fixtureDb.query(
              `SELECT s.scope_type, s.cached_value, sv.schema_version FROM public.settings s
                 JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
                WHERE s.category = 'mobile_cash_policy'
                  AND ((s.scope_type = 'tenant' AND s.scope_id = $1) OR s.scope_type = 'global')
                ORDER BY (s.scope_type = 'tenant') DESC LIMIT 1`,
              [organizationId],
            );
            expect(policy).toBeDefined();
            const { rows: [temporary] } = await fixtureDb.query<PolicyIds>(policyWrite, [
              organizationId, { ...policy.cached_value, safe_location: safeLocation },
              policy.schema_version, 'Generated Arabic cash-drop location',
            ]);
            // Use the existing money-driver navigation policy, RBAC permission, and a generated, delivered COD stop.
            await fixtureDb.query("UPDATE public.users SET user_type = 'fieldops_money_driver' WHERE organization_id = $1 AND id = $2",
              [organizationId, id]);
            const { rows: [moneyRole] } = await fixtureDb.query<{ role_id: string }>(
              "SELECT role_id FROM public.provision_rbac_roles_from_templates_v1($1, ARRAY['fieldops_money_driver'], NULL)",
              [organizationId],
            );
            expect(moneyRole?.role_id).toBeDefined();
            const { rows: [moneyAssignment] } = await fixtureDb.query<{ id: string }>(
              `INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
               VALUES ($1, $2, $3)
               ON CONFLICT (organization_id, user_id, role_id) WHERE revoked_at IS NULL DO NOTHING
               RETURNING id`,
              [organizationId, id, moneyRole.role_id],
            );
            await fixtureDb.query('UPDATE public.shipments SET cod_amount = $3, cod_currency = $4 WHERE organization_id = $1 AND id = $2',
              [organizationId, shipmentId, amount, currency]);
            await fixtureDb.query(
              `UPDATE public.route_stops SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"status":"done"}'::jsonb
                WHERE organization_id = $1 AND id = $2 AND route_run_id = $3`,
              [organizationId, routeStopId, routeRunId],
            );
            const { rows: [action] } = await fixtureDb.query<{ id: string }>(
              `INSERT INTO public.shipment_actions
                 (organization_id, client_id, shipment_id, action_type, action_category, canonical_status, action_data, timestamp)
               SELECT organization_id, client_id, id, 'status_change', 'operational', 'delivered', $3::jsonb, clock_timestamp()
                 FROM public.shipments WHERE organization_id = $1 AND id = $2
               RETURNING id`,
              [organizationId, shipmentId, {
                route_stop_id: routeStopId,
                delivery_completion: { payment_collection: { collected_amount: amount, currency } },
              }],
            );
            return { original, policy, temporary, actionId: action.id, moneyAssignmentId: moneyAssignment?.id ?? null };
          });

          try {
            // Auth storage may contain a mid-flight startup write. Clear the snapshot once.
            await page.addInitScript(({ keys, displayLocale }) => {
              window.localStorage.setItem(keys.locale, displayLocale);
              const resetKey = 'cod-reconciliation-outbox-reset';
              if (window.sessionStorage.getItem(resetKey) !== null) return;
              window.sessionStorage.setItem(resetKey, '1');
              for (const key of Object.keys(window.localStorage)) {
                if (key.startsWith('fieldops:outbox:v1:')) window.localStorage.removeItem(key);
              }
            }, { keys: MOBILE_V2_KV_KEYS, displayLocale: locale });
            const [tasks, initialCash] = await Promise.all([
              page.waitForResponse(rpc(tasksReadRpc)), page.waitForResponse(cashRead), page.goto('/'),
            ]);
            expect(tasks.status()).toBe(200);
            expect(await tasks.json()).toContainEqual(expect.objectContaining({
              task_id: `stop:${routeStopId}`, meta: expect.objectContaining({
                route_run_id: routeRunId, cod_currency: currency, cod_amount: amount, route_stop_status: 'done',
              }),
            }));
            expect(initialCash.status()).toBe(200);
            expect(await responseRow(initialCash)).toMatchObject({ ...collected, latest_drop: null });

            const assertLedger = async () => {
              await open(titles.codLedger, 'سجل الدفع عند الاستلام');
              const collectedMetric = page.getByText(codLedger.collected, { exact: true }).locator('..');
              await expect(collectedMetric.getByText(localizedAmount, { exact: true })).toBeVisible();
              const stop = page.getByText(driver.trackingNumber, { exact: true }).locator('../..');
              await expect(stop.getByText(compactAmount, { exact: true })).toBeVisible();
            };
            await assertLedger();
            await open(titles.cashDrop, 'إيداع النقد');
            await expect(page.getByText(safeLocation, { exact: true })).toBeVisible();
            await expect(page.getByRole('button', { name: cashDrop.submit, exact: true })).toBeDisabled();
            await page.getByRole('button', { name: cashDrop.resetToExpected, exact: true }).click();
            const submitDrop = page.getByRole('button', {
              name: cashDrop.submitWithAmount.replace('{amount}', isolatedAmount), exact: true,
            });
            await expect(submitDrop).toBeEnabled();
            const [dropWrite] = await Promise.all([page.waitForResponse(rpc(cashDropWriteRpc)), submitDrop.click()]);
            expect(dropWrite.status(), 'cash-drop write succeeded').toBe(200);
            expect(dropWrite.request().postDataJSON()).toMatchObject({
              p_route_run_id: routeRunId, p_currency: currency, p_expected_amount: amount, p_actual_amount: amount,
            });
            const drop = await responseRow(dropWrite);
            expect(drop).toMatchObject({ ok: true, state: 'balanced', currency,
              variance_amount: 0, decision_log_id: expect.stringMatching(opaqueId) });
            await expect(page.getByText(cashDrop.latestSaved, { exact: true })).toBeVisible();

            async function reloadReads() {
              // Match a new document's reads, even when the just-submitted screen is refetching.
              const navigation = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
              const [cashResponse, reconResponse] = await Promise.all([
                navigation.then(() => page.waitForResponse(cashRead)),
                navigation.then(() => page.waitForResponse(reconRead)),
                page.reload(),
              ]);
              expect(cashResponse.status()).toBe(200);
              expect(await responseRow(cashResponse)).toMatchObject({
                ...collected, latest_drop: { ...dropInputs, state: 'balanced', decision_log_id: drop.decision_log_id },
              });
              expect(reconResponse.status()).toBe(200);
              return responseRow(reconResponse);
            }
            const startRecon = await reloadReads();
            expect(startRecon).toMatchObject({
              summary: { delivered: 1, failed: 0, total: 1 }, recon: reconInputs, last_recon: null,
              checklist: ['parcels', 'cash', 'devices', 'sync'].map(id => expect.objectContaining({ id })),
            });
            await open(titles.eor);
            const labels = [eor.checklistParcels, eor.cashHandover, eor.checklistDevices, eor.checklistSync];
            await expect(page.getByRole('checkbox')).toHaveCount(labels.length);
            for (const label of labels) {
              const item = page.getByRole('checkbox', { name: label, exact: true });
              await expect(item).toHaveAttribute('aria-checked', 'false');
              await item.click();
              await expect(item).toHaveAttribute('aria-checked', 'true');
            }
            await expect(page.getByText(eor.checklistDevicesSub, { exact: true })).toBeVisible();
            await expect(page.getByText(eor.checklistSyncOutboxCheck, { exact: true })).toBeVisible();
            await expect(page.getByRole('checkbox', { name: eor.cashHandover, exact: true })).toContainText(
              eor.cashCollected.replace('{amount}', `\u2068${reconciliationAmount}\u2069`),
            );
            const [reconWrite] = await Promise.all([
              page.waitForResponse(rpc(reconciliationWriteRpc)),
              page.getByRole('button', { name: eor.handBackLabel, exact: true }).click(),
            ]);
            expect(reconWrite.status(), 'end-of-route reconciliation write succeeded').toBe(200);
            expect(reconWrite.request().postDataJSON()).toMatchObject({
              p_route_run_id: routeRunId, p_parcels_count: driver.parcels.length, p_mismatch_count: 0,
              p_cash_by_currency: [cash], p_wallet_status: 'synced',
            });
            const recon = await responseRow(reconWrite);
            expect(recon).toMatchObject({ ok: true, state: 'clean', route_run_id: routeRunId,
              cash_variance: 0, decision_log_id: expect.stringMatching(opaqueId) });
            await expect(receipt).toContainText(eor.reconSaved);

            const { rows } = await db.query(`SELECT id, decision_category, decision_outcome, decision_inputs ${decisions}`, routeActor);
            expect(rows).toHaveLength(2);
            expect(rows).toEqual(expect.arrayContaining([
              { id: drop.decision_log_id, decision_category: 'fieldops_cash_drop', decision_outcome: 'balanced',
                decision_inputs: { ...dropInputs, route_run_id: routeRunId, actor_user_id: id } },
              { id: recon.decision_log_id, decision_category: 'fieldops_eod_recon', decision_outcome: 'clean',
                decision_inputs: { ...reconTotals, actor_user_id: id } },
            ]));

            mkdirSync(artifactDir(), { recursive: true });
            for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
              const { viewport, colorScheme } = project.use;
              if (!viewport || (colorScheme !== 'light' && colorScheme !== 'dark')) {
                throw new Error(`Missing capture viewport or theme for ${project.name}`);
              }
              await page.setViewportSize(viewport);
              await page.evaluate(({ key, theme }) => window.localStorage.setItem(key, theme),
                { key: MOBILE_V2_KV_KEYS.theme, theme: colorScheme });
              expect(await reloadReads()).toMatchObject({
                last_recon: { ...reconTotals, state: 'clean', decision_log_id: recon.decision_log_id },
              });
              const capture = async (screen: string) => {
                await expect(page.locator('html')).toHaveAttribute('lang', locale);
                await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
                await expect(page.getByRole('tablist')).toHaveCSS('background-color',
                  tabBarColor(colorScheme));
                const contextBrand = (await page.getByTestId('mobile-v2-context-brand').innerText()).trim();
                expect(contextBrand, `${screen} tenant context is visible`).not.toBe('');
                const identifiers = [driver.trackingNumber, routeStopId, `RT-${routeRunId.slice(0, 8)}`,
                  drop.decision_log_id.slice(0, 8), currency, contextBrand];
                const copy = identifiers.reduce((value, token) => value.replaceAll(token, ''), await page.locator('body').innerText());
                expect(copy, `${screen} visible copy in Arabic`).not.toMatch(/\p{Script=Latin}/u);
                await page.screenshot({
                  path: join(artifactDir(), `${project.name}-${screen}-ar.png`), animations: 'disabled',
                });
              };
              await assertLedger();
              await expect(page.getByText(codLedgerCard.handoffSaved, { exact: true })).toBeVisible();
              await capture('cod-ledger');
              await open(titles.cashDrop, 'إيداع النقد');
              await expect(page.getByText(cashDrop.latestSaved, { exact: true })).toBeVisible();
              await expect(page.getByText(cashDrop.savedAmountAndState
                .replace('{amount}', isolatedAmount).replace('{state}', codLedgerCard.handoffStates.balanced),
              { exact: true })).toBeVisible();
              await expect(page.getByText(cashDrop.latestSaved, { exact: true }).locator('..'))
                .toContainText(drop.decision_log_id.slice(0, 8));
              await capture('cash-drop');
              await open(titles.eor);
              await expect(receipt).toContainText(eor.reconSaved);
              await expect(receipt).toContainText(eor.reconStates.clean);
              await expect(receipt).toContainText(reconciliationAmount);
              await receipt.scrollIntoViewIfNeeded();
              await expect(receipt).toBeInViewport();
              await capture('eor-reconciliation');
            }
          } finally {
            // The same signed-in fixture also serves the other projects.
            await withFixtureAdminContext(db, async (fixtureDb: Client) => {
              await fixtureDb.query(`DELETE ${decisions}`, routeActor);
              await fixtureDb.query('DELETE FROM public.shipment_actions WHERE organization_id = $1 AND shipment_id = $2 AND id = $3',
                [organizationId, shipmentId, actionId]);
              await fixtureDb.query('UPDATE public.shipments SET cod_amount = $3, cod_currency = $4 WHERE organization_id = $1 AND id = $2',
                [organizationId, shipmentId, original.cod_amount, original.cod_currency]);
              await fixtureDb.query('UPDATE public.route_stops SET metadata = $4 WHERE organization_id = $1 AND id = $2 AND route_run_id = $3',
                [organizationId, routeStopId, routeRunId, original.metadata]);
              if (moneyAssignmentId) {
                await fixtureDb.query('DELETE FROM public.rbac_user_role_assignments WHERE organization_id = $1 AND id = $2',
                  [organizationId, moneyAssignmentId]);
              }
              await fixtureDb.query('UPDATE public.users SET user_type = $3 WHERE organization_id = $1 AND id = $2',
                [organizationId, id, original.user_type]);
              if (policy.scope_type === 'tenant') {
                await fixtureDb.query(policyWrite,
                  [organizationId, policy.cached_value, policy.schema_version, 'Restore generated tenant cash policy']);
              } else {
                await fixtureDb.query('DELETE FROM public.settings WHERE id = $1 AND settings_version_id = $2',
                  [temporary.settings_id, temporary.settings_version_id]);
                await fixtureDb.query('DELETE FROM public.settings_versions WHERE id = $1 AND scope_id = $2',
                  [temporary.settings_version_id, organizationId]);
              }
            });
          }
        } finally {
          await db.end();
        }
      }, evidence);
    });
});

// #2590 shows the route code instead of the raw route-run UUID in the pre-shift header;
// the onboarding readback request and response above still bind the exact routeRunId.
async function expectPreShiftHeader(page: Page, db: Client, routeRunId: string, locale: LocaleCode) {
  const { formatMobileV2PreShiftSubtitle }: typeof import('../../apps/fieldops/src/mobile-v2-ops-helpers') =
    require('../../apps/fieldops/src/mobile-v2-ops-helpers');
  const { rows: [{ routeStops }] } = await db.query(
    'SELECT count(*)::int AS "routeStops" FROM public.route_stops WHERE route_run_id = $1', [routeRunId]);
  expect(routeStops).toBeGreaterThan(0);
  const routeCode = `RT-${routeRunId.slice(0, 8)}`;
  const header = formatMobileV2PreShiftSubtitle({
    routeDisplayCode: routeCode, routeRunId, stopCount: routeStops, locale: locale === 'ar' ? 'ar-SA' : 'en',
  });
  expect(header).toContain(routeCode);
  await expect(page.getByText(header, { exact: true })).toBeVisible();
  await expect(page.getByText(routeRunId, { exact: false })).toHaveCount(0);
}

type SupervisorAction = keyof typeof EN_STRINGS.supervisorQueue.actions;
type SupervisorState = 'pending' | SupervisorAction;
type SupervisorDecision = { runId: string; id: string; action: SupervisorAction; reason: string };

async function assertSupervisorReads(queue: Response, state: SupervisorState, runId: string) {
  const itemId = `run:${runId}`;
  const reference = `RUN-${runId.slice(0, 8)}`;
  const closed = state === 'approve' || state === 'reject';
  expect(queue.status(), 'supervisor queue read').toBe(200);
  expect(await queue.json()).toMatchObject({
    can_decide: true,
    active_id: closed ? null : itemId,
    queue: closed ? [] : [{ id: itemId, kind: 'route_change', ref: reference,
      reviewState: state === 'pending' ? null : state }],
  });
}

async function assertSupervisorHistory(
  db: Client, organizationId: string, supervisor: Supervisor, decisions: SupervisorDecision[],
  approvalId: string, rejectRunId: string, rejectionId: string,
) {
  const { routeRunId, controlRouteRunId, controlOrganizationId } = supervisor;
  const runIds = [routeRunId, rejectRunId, controlRouteRunId];
  expect(new Set(decisions.map(decision => decision.id)).size).toBe(6);
  const { rows: audit } = await db.query(
    `SELECT id, organization_id, resource_id, decision_outcome, decision_reason, timestamp AS recorded_at,
            decision_inputs->>'actor_user_id' AS actor_user_id
       FROM public.decision_log
      WHERE resource_id = ANY($1::uuid[]) AND resource_type = 'route_run'
        AND decision_category = 'fieldops_supervisor_decision'
      ORDER BY timestamp`,
    [runIds],
  );
  expect(audit).toEqual(decisions.map(({ runId, id, action, reason }) => ({
    id, organization_id: organizationId, resource_id: runId, actor_user_id: supervisor.id,
    decision_outcome: action, decision_reason: reason, recorded_at: expect.any(Date),
  })));
  const { rows: state } = await db.query(
    `SELECT r.id, r.organization_id, r.status, d.action, d.decision_log_id
       FROM public.route_runs r LEFT JOIN public.fieldops_supervisor_decisions d
         ON d.organization_id = r.organization_id AND d.resource_id = r.id AND d.resource_type = 'route_run'
      WHERE r.id = ANY($1::uuid[])
      ORDER BY array_position($1::uuid[], r.id)`,
    [runIds],
  );
  expect(state).toEqual([
    { id: routeRunId, organization_id: organizationId, status: 'pending_review',
      action: 'approve', decision_log_id: approvalId },
    { id: rejectRunId, organization_id: organizationId, status: 'pending_review',
      action: 'reject', decision_log_id: rejectionId },
    { id: controlRouteRunId, organization_id: controlOrganizationId, status: 'pending_review',
      action: null, decision_log_id: null },
  ]);
  return { route_run_id: state[1].id, decision_log_id: state[1].decision_log_id };
}
