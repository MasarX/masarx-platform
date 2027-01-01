import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { COMMIT, PRODUCTS, REPOSITORY, readProfile, sha256 } from '../../config/ops/images/dev-runtime/profile.mjs';
import { checkGatewayOrigin, forwardGateway, gatewayPreflight } from '../ci-hosted/browser-gateway.mjs';
import { checkTracking } from '../ci-hosted/stg-journeys.mjs';
import { decodeJwtPayload } from '../utils/jwt.js';
import { verifyDispatcher } from './console-v2-dev.mjs';
import { journeyAccounts, sweepFixtureKeys } from './dev-journey-accounts.cjs';
import { slotUserId } from './dev-slot-journeys.mjs';
import { journeyFixture, uuid } from './dev-sweep-users.mjs';
import { request } from './dev-synthetic-fixture.cjs';

const grantPath = '/auth/v1/token?grant_type=password';
const dispatcherPath = '/operate/shipments';
const portalPath = '/resources/shipments';
const senders = ['sender_user', 'sender_user_other', 'sender_user_empty'];

function requireMatch(value) {
  if (!value) throw new Error('Unexpected DEV browser result');
}

function bind({ target, manifest, profile, receipt, passwords }) {
  const { environment, synthetic, release, slotId, manifestDigest } = target;
  requireMatch(environment === 'dev' && synthetic === true && typeof release === 'string' && COMMIT.test(release)
    && typeof slotId === 'string' && uuid.test(slotId) && /[1-8]/.test(slotId[14]) && /[89ab]/.test(slotId[19])
    && typeof manifest === 'string' && sha256(manifest) === manifestDigest && typeof profile === 'string'
    && typeof passwords === 'string' && !process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG);
  const publication = JSON.parse(manifest);
  const { key, bytes, origins } = readProfile(profile);
  requireMatch(publication.schema_version === 1 && publication.kind === 'dev-runtime'
    && publication.repository === REPOSITORY && publication.ref === 'refs/heads/main'
    && publication.platform === 'linux/amd64' && publication.commit === release
    && publication.public_config_sha256 === sha256(bytes));
  const accounts = journeyAccounts(slotId, passwords);
  const { organizationId, clientId } = sweepFixtureKeys(slotId);
  const { tracking } = journeyFixture(slotId);
  requireMatch(isDeepStrictEqual(receipt, {
    organizationId, clientId, senderId: accounts.sender_user.scopeId, ...tracking,
  }));
  return { origins, key, accounts, slotId, release, organizationId, clientId, tracking };
}

async function readFrontend(url) {
  return fetch(url, {
    cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: { 'cache-control': 'no-store' },
  });
}

async function verifyFrontends({ origins, release }) {
  for (const service of PRODUCTS.filter(name => name !== 'migrate')) {
    const response = await readFrontend(origins[service] + '/__masarx_health');
    requireMatch(response.status === 200 && response.headers.get('cache-control') === 'no-store'
      && /^application\/json(?:;|$)/i.test(response.headers.get('content-type'))
      && isDeepStrictEqual(JSON.parse(await response.text()), { commit: release, service }));
  }
  const { buildLegacyConsoleHostRedirects } = await import('../../apps/console-v2/src/lib/legacy-routes.ts');
  const redirects = buildLegacyConsoleHostRedirects(origins['console-v2']);
  for (const path of ['/', portalPath]) {
    const mapping = redirects.find(rule => rule.source === path);
    const response = await readFrontend(origins.console + path);
    await response.body?.cancel();
    requireMatch(mapping?.permanent === false && response.status === 307
      && response.headers.get('location') === mapping.destination);
  }
}

async function issueSession(binding, role, req, origin, remember) {
  const { accounts, key, origins: { kong }, organizationId } = binding;
  const { email, password } = accounts[role];
  const requestHeaders = await gatewayPreflight(req, origin);
  requireMatch(/^application\/json(?:;|$)/i.test(requestHeaders['content-type']));
  const response = await request(kong + grantPath, { ...requestHeaders, origin }, 'POST', { email, password });
  requireMatch(response.ok);
  const body = await response.text();
  const session = JSON.parse(body);
  const { access_token: token, refresh_token: refresh, user } = session;
  requireMatch(typeof token === 'string' && token);
  remember(token);
  const headers = Object.fromEntries([...response.headers].filter(([name]) =>
    name === 'content-type' || name === 'access-control-allow-origin'));
  checkGatewayOrigin(headers['access-control-allow-origin'], origin);
  requireMatch(/^application\/json(?:;|$)/i.test(headers['content-type']));
  const claims = decodeJwtPayload(token);
  requireMatch(typeof refresh === 'string' && refresh && user.email === email
    && user.id === slotUserId(binding.slotId, role)
    && user.role === 'authenticated' && user.app_metadata?.dev_design_sweep === role
    && claims?.role === 'authenticated' && claims.sub === user.id);
  if (role === 'dispatcher') {
    await verifyDispatcher(session, async accessToken => {
      const result = await request(kong + '/rest/v1/rpc/user_capability_eval_v2', {
        apikey: key, authorization: 'Bearer ' + accessToken, 'content-profile': 'api',
      }, 'POST', { p_args: { capability_key: 'shipments.read' } });
      requireMatch(result.ok);
      return result.json();
    }, organizationId);
  }
  return { session, reply: { status: response.status, headers, body } };
}

async function withAccount(browser, binding, role, journey) {
  const { key, origins, accounts } = binding;
  const origin = role === 'dispatcher' ? origins['console-v2'] : origins.portal;
  const form = { email: accounts[role].email, password: randomBytes(32).toString('base64url') };
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  let grant;
  let token;
  let closing = false;
  let refused = false;
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const checkPage = () => requireMatch(new URL(page.url()).origin === origin);
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
      try {
        const req = route.request();
        const url = new URL(req.url());
        if (closing) return await route.abort();
        if (url.origin !== origin && url.origin !== origins.kong) {
          // Fonts and other external assets are unnecessary for these authenticated reads.
          if (req.method() !== 'GET' || req.isNavigationRequest() || req.headers().authorization) refused = true;
          return await route.abort();
        }
        requireMatch(!url.username && !url.password && (!req.isNavigationRequest() || url.origin === origin));
        if (url.pathname === '/auth/v1/token' && req.method() !== 'OPTIONS') {
          checkPage();
          const body = req.postDataJSON();
          requireMatch(!grant && req.method() === 'POST' && url.href === origins.kong + grantPath
            && req.frame() === page.mainFrame() && req.headers().apikey === key
            && body.email === form.email && body.password === form.password);
          // Keep the persistent password in Node. Only hand the browser a verified, live session.
          grant = issueSession(binding, role, req, origin, value => { token = value; });
          const { reply } = await grant;
          checkPage();
          requireMatch(!closing);
          return await route.fulfill(reply);
        }
        if (url.origin === origins.kong) return await forwardGateway(route, origin, 20_000);
        // Playwright only routes the first hop of a redirect chain. Never continue a 30x
        // carrying a bearer token, cookies or a form body to an unverified destination.
        const response = await route.fetch({ maxRedirects: 0, timeout: 20_000 });
        requireMatch(response.status() < 300 || response.status() >= 400 || response.status() === 304);
        await route.fulfill({ response });
      } catch {
        refused = true;
        await route.abort().catch(() => {});
      }
    });
    const session = async () => {
      requireMatch(grant);
      return (await grant).session;
    };
    await journey({ page, origin, form, checkPage, session, binding, role });
    checkPage();
    requireMatch(!refused);
    await session();
  } finally {
    closing = true;
    // A failed navigation can race a successful grant. Revoke even rejected identities.
    await grant?.catch(() => {});
    try {
      await context.close();
    } finally {
      if (token) {
        const response = await request(origins.kong + '/auth/v1/logout?scope=local',
          { apikey: key, authorization: 'Bearer ' + token }, 'POST');
        await response.body?.cancel();
        requireMatch(response.ok);
      }
    }
  }
}

async function readRpc({ page, session, binding }, name, resource) {
  const response = await page.waitForResponse(result => {
    const req = result.request();
    return result.url() === binding.origins.kong + '/rest/v1/rpc/' + name
      && req.method() === 'POST' && req.frame() === page.mainFrame()
      && (!resource || req.postDataJSON().p_resource === resource);
  });
  const headers = await response.request().allHeaders();
  requireMatch(response.ok() && headers.apikey === binding.key && headers['content-profile'] === 'api'
    && headers.authorization === 'Bearer ' + (await session()).access_token);
  return response.json();
}

async function readShipments(run, resource, expected) {
  const list = await readRpc(run, 'ui_list_resource_v1', resource);
  requireMatch(list.resource === resource && list.offset === 0 && list.total === expected.length
    && list.has_more === false && Array.isArray(list.items) && list.items.length === expected.length);
  for (const account of expected) {
    const reference = account.shipment.tracking_number;
    const row = list.items.find(item => item.tracking_number === reference);
    requireMatch(row?.organization_id === run.binding.organizationId && row.client_id === run.binding.clientId
      && row.sender_id === account.scopeId && uuid.test(row.id) && row.id.replaceAll('-', '').toUpperCase() === reference);
  }
}

async function dispatcher(run) {
  const { signInThroughConsoleUi } = await import('../../apps/console-v2/tests/e2e/fixtures.ts');
  const { page, origin, form, checkPage, binding, session } = run;
  const target = origin + dispatcherPath;
  const expected = senders.slice(0, 2).map(key => binding.accounts[key]);
  await page.goto(target, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('login-module').or(page.getByRole('region', { name: 'Sign in required' })).first().waitFor();
  const [me] = await Promise.all([
    readRpc(run, 'ui_me_v1'),
    readShipments(run, 'shipments', expected),
    signInThroughConsoleUi(page, form, checkPage),
  ]);
  requireMatch(me.user.id === (await session()).user.id && me.user.email === form.email
    && me.user.user_type === 'dispatcher' && me.org.id === binding.organizationId
    && me.access_scope.scope_type === 'tenant' && me.access_scope.scope_id === null && me.support_session === null);
  await page.waitForURL(target);
  await expect(page.locator('.dt__table tbody tr[tabindex="0"]')).toHaveCount(expected.length);
  for (const account of expected) {
    await page.locator('.dt__table tbody tr').getByText(account.shipment.tracking_number, { exact: true }).waitFor();
  }
}

async function portal(run) {
  const { fillPasswordForm, assertSenderScope, portalShipmentList } = await import('../../tests/e2e/utils/signed-in-browser.ts');
  const { findSupabaseSessionIdentity } = await import('../../tests/e2e/utils/auth-session.ts');
  const { role, binding, page, origin, form, session } = run;
  const account = binding.accounts[role];
  const reference = account.shipment?.tracking_number ?? null;
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  const login = await fillPasswordForm(page, 'portal-auth-required', origin, form, 10_000);
  await login.locator('button[type="submit"]').click();
  await page.getByTestId('portal-app-shell-account-open').waitFor();
  const identity = findSupabaseSessionIdentity(await page.context().cookies(origin), form.email);
  requireMatch(identity?.userId === (await session()).user.id);
  await assertSenderScope(page, account.scopeId);
  const target = origin + portalPath;
  await Promise.all([
    readShipments(run, 'shipment_directory', reference ? [account] : []),
    page.goto(target, { waitUntil: 'domcontentloaded' }),
  ]);
  await expect(page).toHaveURL(target);
  await assertSenderScope(page, account.scopeId);
  const ready = page.getByRole('main').getByTestId('portal-resource-ready');
  const { rows, content } = portalShipmentList(ready, reference);
  await expect(ready).toBeVisible();
  await expect(content).toBeVisible();
  await expect(rows).toHaveCount(reference ? 1 : 0);
  for (const sibling of senders) {
    const other = binding.accounts[sibling].shipment?.tracking_number;
    if (other && other !== reference) await expect(ready.getByText(other, { exact: true })).toHaveCount(0);
  }
}

export async function proveDevSlotBrowser(input, launch = options => chromium.launch(options)) {
  let stage = 'configuration';
  try {
    const binding = bind(input);
    stage = 'initial frontend verification';
    await verifyFrontends(binding);
    stage = 'browser launch';
    const browser = await launch({ env: {} });
    try {
      stage = 'dispatcher';
      await withAccount(browser, binding, 'dispatcher', dispatcher);
      for (const role of senders) {
        stage = role;
        await withAccount(browser, binding, role, portal);
      }
    } finally {
      await browser.close();
    }
    stage = 'tracking';
    await checkTracking(binding.origins.landing, binding.origins.kong, binding.tracking, {}, launch);
    stage = 'final frontend verification';
    await verifyFrontends(binding);
  } catch {
    // Never forward browser errors, provider responses, URLs or input values.
    throw new Error(`Synthetic DEV browser proof failed at ${stage}`);
  }
}
