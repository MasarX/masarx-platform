'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { createFixture } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');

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

const states = [...new Set([...spec.matchAll(/screenshot\(page, '([a-z]+)'/g)].map(([, state]) => state))];
const codes = [...new Set([...spec.matchAll(/check\(state, '([a-z-]+)'/g)].map(([, code]) => code))];

test('captures the dashboard beside the shipment states', () => {
  expect(states).toEqual(['loading', 'empty', 'error', 'denied', 'dashboard']);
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
