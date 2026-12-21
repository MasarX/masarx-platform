'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { coreScreens, createFixture } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');

const root = resolve(__dirname, '../../..');
const spec = readFileSync(resolve(root, 'tests/preview-sweep/signed-in.spec.cjs'), 'utf8');

function previewSweepRun() {
  const { jobs } = parse(readFileSync(resolve(root, '.github/workflows/public-ci.yml'), 'utf8'));
  return jobs.ui.steps.find(step => step.id === 'preview-sweep').run;
}

function filterPreviewLog(lines) {
  const expressions = [...previewSweepRun().matchAll(/-e '([^'\n]*)'/g)].flatMap(([, script]) => ['-e', script]);
  return execFileSync('sed', ['-u', '-nE', ...expressions], { encoding: 'utf8', input: lines.join('\n') + '\n' });
}

const literalStates = [...new Set([...spec.matchAll(/screenshot\(page, '([a-z]+)'/g)].map(([, state]) => state))];
const screens = [...new Set(Object.values(coreScreens).flat().map(({ screen }) => screen))];
const states = [...new Set([...literalStates, ...screens])];
const codes = [...new Set([...spec.matchAll(/check\((?:state|screen), '([a-z-]+)'/g)].map(([, code]) => code))];

test('captures the dashboard beside the shipment states', () => {
  expect(literalStates).toEqual(['loading', 'empty', 'error', 'denied', 'dashboard']);
  expect(spec).toContain("app + '-dashboard-ready'");
  expect(spec).toMatch(/withPage\(reader, 'dashboard', [\s\S]*?\}, '\/'\);/);
});

test('waits for dashboard hydration before opening details and checking the identity masks', () => {
  const dashboard = spec.slice(spec.indexOf("withPage(reader, 'dashboard'"));
  const click = dashboard.indexOf("-dashboard-account-details-summary').click()");
  expect(click).toBeGreaterThan(0);
  expect(dashboard.slice(0, click)).toContain(
    "await check('dashboard', 'shell-theme', () => expect(page.locator('html')).toHaveAttribute('data-theme', theme))",
  );
  expect(dashboard.slice(click)).toMatch(/dashboard-identity[\s\S]*?toBeVisible\(\)[\s\S]*?screenshot\(page, 'dashboard'/);
});

test('captures the core screens beyond Shipments for every app', () => {
  expect(Object.fromEntries(Object.entries(coreScreens).map(([app, list]) =>
    [app, list.map(({ screen, path, role }) => [screen, path, role].join(' '))]))).toEqual({
    console: [
      'dispatch /operations/routes dispatcher',
      'queue /workflows/queue dispatcher',
      'tasks /workflows/tasks dispatcher',
      'pickup-failures-empty /operations/pickups/failures dispatcher',
      'inbox-empty /operations/exceptions finance_viewer',
    ],
    'console-v2': [
      'home / dispatcher',
      'dispatch /operate/dispatch dispatcher',
      'pickups /operate/pickups dispatcher',
      'exceptions /operate/exceptions dispatcher',
      'tracking /operate/tracking-map dispatcher',
      'amend /operate/amend-cancel dispatcher',
      'plans /operate/route-plans dispatcher',
      'access /platform/access dispatcher',
      'review-queue-denied /workflows/review-queue dispatcher',
      'runs-denied /workflows/runs dispatcher',
      'templates-denied /workflows/templates dispatcher',
      'cod /finance/cod finance_viewer',
      'amend-denied /operate/amend-cancel finance_viewer',
      'plans-denied /operate/route-plans finance_viewer',
    ],
    portal: ['create /resources/shipments/new sender_user'],
  });
  // No core screen reuses a Shipments state or the dashboard name, so its fixture state and capture file stay distinct.
  expect(screens.filter(screen => literalStates.includes(screen))).toEqual([]);
  expect(spec).toContain('for (const role of new Set(coreScreens[app].map(entry => entry.role)))');
  for (const { region, phone } of Object.values(coreScreens).flat()) {
    expect(region).toMatch(/^(\.state--(empty|denied)|\.tracking-map-layout|\[data-testid="[a-z-]+"\])$/);
    if (phone) expect(phone).toMatch(/^\[data-testid="[a-z-]+"\]$/);
  }
});

test('waits for hydration, the new screen and a visible region before each core screen capture', () => {
  const block = spec.slice(spec.indexOf('for (const role of new Set(coreScreens[app]'), spec.indexOf("checkpoint('complete')"));
  const hydrated = block.indexOf(
    "await check(screen, 'shell-theme', () => expect(page.locator('html')).toHaveAttribute('data-theme', theme))",
  );
  expect(hydrated).toBeGreaterThan(0);
  expect(block.indexOf('release()')).toBeLessThan(hydrated);
  // A Console V2 history step must render the new screen before its region is checked.
  expect(block.slice(0, hydrated)).toMatch(/history\.pushState\(null, '', path\)[\s\S]*?await expect\(heading\)\.not\.toHaveText\(previous\)/);
  expect(block.slice(hydrated)).toContain("const container = main.locator(selector).filter({ visible: true }).first();");
  expect(block.slice(hydrated)).toContain('expect(page).toHaveURL(url => url.pathname === route)');
  expect(block.slice(hydrated)).toContain('const main = scope ? pageMain.locator(scope) : pageMain;');
  expect(block.slice(hydrated)).toContain('await screenshot(page, screen, container, container.locator(marker))');
  expect(block.slice(hydrated)).toMatch(/screenshot\(page, screen, container, selector\.startsWith\('\.state--'\) \? undefined : heading\)/);
  // Every non-Console V2 capture still requires the masked signed-in identity.
  expect(spec).toContain("if (!v2) await expect(page.locator('[data-evidence-mask=\"context-identity\"]')).not.toHaveCount(0);");
});

test('writes a commit-bound record beside every capture and uploads both', () => {
  expect(spec).toContain("if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error(");
  const shot = spec.indexOf("await check(state, 'screenshot'");
  const record = spec.indexOf("await check(state, 'record'");
  expect(shot).toBeGreaterThan(0);
  expect(record).toBeGreaterThan(shot);
  expect(spec.slice(record)).toMatch(
    /image: name \+ '\.png', app, route: new URL\(page\.url\(\)\)\.pathname, state, role: activeRole,\s+locale, theme, viewport, commit,/,
  );
  const { jobs } = parse(readFileSync(resolve(root, '.github/workflows/public-ci.yml'), 'utf8'));
  expect(previewSweepRun().split('\n')[0]).toBe('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  const upload = jobs.ui.steps.find(step => step.name === 'Upload signed-in preview screenshots');
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/signed-in-previews/*.png',
    '${{ runner.temp }}/signed-in-previews/*.json',
  ]);
});

test('admits every captured state and failure stage in the preview workflow log', () => {
  expect(codes.length).toBeGreaterThan(10);
  const lines = states.flatMap(state => [
    'SWEEP portal ar dark phone ' + state,
    'SWEEP-GEOM console en light desktop ' + state + ' 1440 900 0.000 12.500 1200.000 640.000 1.000000000',
    ...codes.map(code => 'SWEEP-FAIL portal ar dark phone ' + state + ' ' + code),
  ]);
  expect(filterPreviewLog(lines)).toBe(lines.join('\n') + '\n');
});

describe('dashboard fixture state', () => {
  async function rpc(role, state, name) {
    const fixture = createFixture();
    const account = fixture.session(role, state);
    const result = {};
    await fixture.handle({
      method: 'POST',
      url: '/rest/v1/rpc/' + name,
      headers: { authorization: 'Bearer ' + account.session.access_token },
    }, {
      writeHead(status) { result.status = status; },
      end(body) { result.body = JSON.parse(body); },
    });
    account.dispose();
    return result;
  }

  test('preserves route plan counts for signed-in journeys', async () => {
    await expect(rpc('dispatcher', 'journey', 'ui_dashboard_metrics_v1')).resolves.toEqual({
      status: 200, body: { metrics: [{ resource: 'route_plans', total: 0 }] },
    });
  });

  test.each(['dispatcher', 'sender_user'])('serves deterministic dashboard reads to %s', async role => {
    await expect(rpc(role, 'dashboard', 'ui_dashboard_config_v1')).resolves.toEqual({ status: 200, body: {} });
    await expect(rpc(role, 'dashboard', 'ui_dashboard_metrics_v1')).resolves.toEqual({
      status: 200, body: { metrics: [{ resource: 'shipments', total: 0 }] },
    });
  });

  test('keeps the shipment states without dashboard reads', async () => {
    for (const name of ['ui_dashboard_config_v1', 'ui_dashboard_metrics_v1']) {
      await expect(rpc('dispatcher', 'empty', name)).resolves.toEqual({
        status: 404, body: { code: 'PGRST202', message: 'Synthetic RPC unavailable' },
      });
    }
  });
});

describe('core screen fixture reads', () => {
  async function rpc(state, name, body = {}, role = 'finance_viewer') {
    const fixture = createFixture();
    const account = fixture.session(role, state);
    const result = {};
    const payload = Buffer.from(JSON.stringify(body));
    await fixture.handle({
      method: 'POST',
      url: '/rest/v1/rpc/' + name,
      headers: { authorization: 'Bearer ' + account.session.access_token },
      async *[Symbol.asyncIterator]() { yield payload; },
    }, {
      writeHead(status) { result.status = status; },
      end(text) { result.body = JSON.parse(text); },
    });
    account.dispose();
    return result;
  }

  test.each(['tracking', 'cod'])('resolves the map and COD policies for the %s screen', async state => {
    const map = await rpc(state, 'resolve_console_settings_v1', { p_category: 'map_policy' });
    expect(map.status).toBe(200);
    expect(map.body[0].value).toMatchObject({
      clustering: { grid_px: 32, min_count: 5 },
      default_viewport: { minLat: 24.62, maxLat: 24.81, minLng: 46.55, maxLng: 46.8 },
    });
    // No tile provider, so the captured map requests no external tiles.
    expect(map.body[0].value).not.toHaveProperty('tile_provider');
    const cod = await rpc(state, 'resolve_console_settings_v1', { p_category: 'cod_policy' });
    expect(cod.body[0].value).toMatchObject({ handover_sla_hours: 48, variance_tolerance_sar: 0 });
    await expect(rpc(state, 'compute_cod_payment_collection_summary_v1')).resolves.toEqual({
      status: 200, body: { expected_amount: 0, collected_amount: 0, remitted_amount: 0, variance_amount: 0 },
    });
  });

  test('resolves the route plan thresholds for the core screens', async () => {
    const thresholds = await rpc('plans', 'resolve_console_settings_v1', { p_category: 'route_plan_thresholds' });
    expect(thresholds.status).toBe(200);
    expect(thresholds.body[0].value).toEqual({ fail_count_warn: 2 });
  });

  test.each(['queue', 'tasks'])('blocks dispatcher manual review reads on %s', async screen => {
    const { role, region } = coreScreens.console.find(entry => entry.screen === screen);
    // The first screen opens the session shared by all dispatcher routes.
    const state = coreScreens.console.find(entry => entry.role === role).screen;
    await expect(rpc(state, 'ui_list_resource_v1', { p_resource: 'manual_review_tasks' }, role)).resolves.toEqual({
      status: 403, body: { code: '42501', message: 'Missing required capability: manual_review.read' },
    });
    expect(region).toBe(`[data-testid="console-manual-review-${screen}-blocked"]`);
  });

  test.each([
    ['review-queue-denied', 'tasks.read', '.page.wf-rq'],
    ['runs-denied', 'workflows.read', '.page:has(> .state--denied)'],
    ['templates-denied', 'workflows.read', '.page.wf-studio'],
  ])('captures the dispatcher denial in the V2 page for %s', async (screen, capability, scope) => {
    const screens = coreScreens['console-v2'];
    const entry = screens.find(item => item.screen === screen);
    expect(entry).toMatchObject({ role: 'dispatcher', scope, region: '.state--denied' });
    const state = screens.find(item => item.role === entry.role).screen;
    const me = await rpc(state, 'ui_me_v1', {}, entry.role);
    expect(me.status).toBe(200);
    expect(me.body.capabilities).not.toContain(capability);
  });

  test('requires an empty pickup ledger inside the ready wrapper in the shared dispatcher session', async () => {
    const entry = coreScreens.console.find(item => item.screen === 'pickup-failures-empty');
    expect(entry).toMatchObject({
      region: '[data-testid="console-pickup-failures-ready"]', marker: '[role="status"][data-state="empty"]',
    });
    const state = coreScreens.console.find(item => item.role === entry.role).screen;
    await expect(rpc(state, 'pickup_failures_list_v1', {}, entry.role)).resolves.toEqual({ status: 200, body: [] });
    await expect(rpc('journey', 'pickup_failures_list_v1', {}, entry.role)).resolves.toMatchObject({ status: 404 });
  });

  test('requires the explicit empty inbox and excludes the Shipments selector fallback', async () => {
    const entry = coreScreens.console.find(item => item.screen === 'inbox-empty');
    expect(entry).toMatchObject({
      region: '[data-testid="console-exception-inbox-ready"]',
      marker: '[data-testid="console-exception-inbox-empty"] > p:first-child',
    });
    const state = coreScreens.console.find(item => item.role === entry.role).screen;
    const me = await rpc(state, 'ui_me_v1', {}, entry.role);
    expect(me.body.capabilities).toContain('console_metadata.read');
    expect(me.body.capabilities).not.toContain('shipments.read');
    await expect(rpc(state, 'ui_navigation_v1', {}, entry.role)).resolves.toEqual({ status: 200, body: { sections: [] } });
    const dispatch = await rpc('dispatch', 'ui_navigation_v1', {}, 'dispatcher');
    expect(dispatch.body.sections[0].items[0].resource).toBe('shipments');
  });

  test('registers manual review tasks only for the core screens', async () => {
    const keys = async state => (await rpc(state, 'ui_read_registry_v1')).body.resources.map(({ key }) => key);
    await expect(keys('queue')).resolves.toEqual(['shipments', 'manual_review_tasks']);
    await expect(keys('dispatch')).resolves.toEqual(['shipments', 'manual_review_tasks']);
    for (const state of ['empty', 'denied', 'dashboard']) await expect(keys(state)).resolves.toEqual(['shipments']);
  });

  test('keeps settings and COD reads out of the shipment states and unknown categories', async () => {
    const unavailable = { status: 404, body: { code: 'PGRST202', message: 'Synthetic RPC unavailable' } };
    for (const state of ['empty', 'error', 'denied', 'dashboard']) {
      await expect(rpc(state, 'resolve_console_settings_v1', { p_category: 'map_policy' })).resolves.toEqual(unavailable);
      await expect(rpc(state, 'compute_cod_payment_collection_summary_v1')).resolves.toEqual(unavailable);
    }
    await expect(rpc('cod', 'resolve_console_settings_v1', { p_category: 'branding' })).resolves.toEqual(unavailable);
  });
});
