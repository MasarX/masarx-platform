'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { origin, startFixture } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');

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
  let fixture;
  const accounts = [];

  beforeAll(async () => {
    fixture = await startFixture({}, 0);
  });
  afterAll(async () => {
    accounts.forEach(account => account.dispose());
    await fixture?.close();
  });

  async function rpc(role, state, name) {
    const account = fixture.session(role, state);
    accounts.push(account);
    const response = await fetch(origin(fixture.port) + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + account.session.access_token, 'content-type': 'application/json' },
      body: '{}',
    });
    return { status: response.status, body: await response.json() };
  }

  test('listens on the requested port', () => {
    expect(fixture.port).toBeGreaterThan(0);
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
