const fs = require('node:fs');
const path = require('node:path');
const spec = require('../../../config/ops/service-slos.json');
const edge = require('../../../config/edge/functions.json');
const { scenarios } = require('../../../config/ci/load-performance.json');
const bundleBudgets = require('../../../config/tooling/bundle-budgets.json');
const { lintDocEntry } = require('../../../scripts/tooling/docs-ssot-lint.js');

const root = path.resolve(__dirname, '../../..');
const runbookPath = 'docs/ops/incident-runbook.md';
const runbook = fs.readFileSync(path.join(root, runbookPath), 'utf8');

const coreFunctions = ['api-gateway', 'webhook-receiver', 'label-renderer', 'api-caller', 'public-shipment-tracking'];
const webSurfaces = ['console-v2', 'portal', 'console', 'landing'];
const coreServices = ['api-ingress', 'supabase-auth', 'supabase-db', ...webSurfaces,
  ...coreFunctions.map(name => `edge-${name}`)];

const requiredFields = ['id', 'surface', 'depends_on', 'health_probe', 'availability_slo_pct', 'latency_p95_ms',
  'latency_p99_ms', 'error_budget_window_days', 'burn_rate_alerts', 'uptime_check_interval_s', 'runbook_anchor'];
const optionalFields = ['load_scenario', 'web_vitals_p75'];
const probeFields = {
  http: { required: ['kind', 'method', 'path', 'expected_status', 'timeout_ms'],
    optional: ['auth', 'origin', 'expected_json', 'follow_same_origin_redirects'] },
  postgres: { required: ['kind', 'connection', 'port', 'query', 'timeout_ms'], optional: [] },
};

// Headings in this runbook are plain words, so lower-case and hyphenate is their whole GitHub slug.
const anchors = new Set([...runbook.matchAll(/^## ([A-Za-z ]+)$/gm)]
  .map(([, heading]) => heading.toLowerCase().replaceAll(' ', '-')));

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function fieldProblems(value, required, optional, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${label}: not an object`];
  return [
    ...required.filter(field => !Object.hasOwn(value, field)).map(field => `${label}: missing ${field}`),
    ...Object.keys(value).filter(field => ![...required, ...optional].includes(field))
      .map(field => `${label}: unknown ${field}`),
  ];
}

function probeProblems(probe) {
  const fields = Object.hasOwn(probeFields, probe?.kind) ? probeFields[probe.kind] : null;
  if (!fields) return ['health_probe: unknown kind'];
  const problems = fieldProblems(probe, fields.required, fields.optional, 'health_probe');
  if (!positiveInteger(probe.timeout_ms) || probe.timeout_ms > 10_000) problems.push('health_probe: bad timeout_ms');
  if (probe.kind === 'postgres') {
    if (probe.query !== 'SELECT 1' || !positiveInteger(probe.port)) problems.push('health_probe: bad query or port');
    return problems;
  }
  if (!['GET', 'POST'].includes(probe.method)) problems.push('health_probe: bad method');
  if (typeof probe.path !== 'string' || !/^\/[a-z0-9/-]*$/.test(probe.path)) problems.push('health_probe: bad path');
  if (!Number.isInteger(probe.expected_status) || probe.expected_status < 200 || probe.expected_status >= 500) {
    problems.push('health_probe: bad expected_status');
  }
  return problems;
}

function serviceProblems(service) {
  const problems = [
    ...fieldProblems(service, requiredFields, optionalFields, 'service'),
    ...probeProblems(service.health_probe),
  ];
  const slo = service.availability_slo_pct;
  if (!(Number.isFinite(slo) && slo >= 99 && slo < 100)) problems.push('bad availability_slo_pct');
  if (!positiveInteger(service.latency_p95_ms) || !positiveInteger(service.latency_p99_ms) ||
      service.latency_p95_ms > service.latency_p99_ms) problems.push('bad latency');
  if (service.error_budget_window_days !== 30) problems.push('bad error_budget_window_days');
  if (!positiveInteger(service.uptime_check_interval_s) || service.uptime_check_interval_s > 300) {
    problems.push('bad uptime_check_interval_s');
  }

  const alerts = service.burn_rate_alerts;
  problems.push(...fieldProblems(alerts, ['fast_page', 'slow_ticket'], [], 'burn_rate_alerts'));
  for (const name of ['fast_page', 'slow_ticket']) {
    const alert = alerts?.[name];
    problems.push(...fieldProblems(alert, ['burn_rate', 'long_window_minutes', 'short_window_minutes'], [], name));
    if (!(alert?.burn_rate >= 1) || !positiveInteger(alert?.short_window_minutes) ||
        !(alert.short_window_minutes < alert.long_window_minutes)) problems.push(`${name}: bad thresholds`);
  }
  if (!(alerts?.fast_page?.burn_rate > alerts?.slow_ticket?.burn_rate)) problems.push('fast_page must burn faster');
  // One failed probe must stay below the paging threshold, or every network blip pages someone.
  const oneFailure = service.uptime_check_interval_s / (alerts?.fast_page?.long_window_minutes * 60);
  if (!(oneFailure < alerts?.fast_page?.burn_rate * (1 - slo / 100))) problems.push('one failed probe would page');

  const [file, anchor] = String(service.runbook_anchor).split('#');
  if (file !== runbookPath || !anchors.has(anchor)) problems.push('bad runbook_anchor');
  return problems;
}

function specProblems({ services }) {
  const ids = services.map(service => service.id);
  return [
    ...coreServices.filter(id => !ids.includes(id)).map(id => `missing service ${id}`),
    ...ids.filter((id, index) => ids.indexOf(id) !== index).map(id => `duplicate service ${id}`),
    ...services.flatMap(service => serviceProblems(service).map(problem => `${service.id}: ${problem}`)),
    ...services.flatMap(service => (service.depends_on ?? [])
      .filter(id => !ids.includes(id) || id === service.id).map(id => `${service.id}: bad dependency ${id}`)),
    ...services.flatMap(service => services
      .filter(({ id, availability_slo_pct: slo }) => service.depends_on?.includes(id) && service.availability_slo_pct > slo)
      .map(({ id }) => `${service.id}: promises more than ${id}`)),
  ];
}

const byId = id => spec.services.find(service => service.id === id);

test('the service objectives are complete and valid', () => {
  expect(specProblems(spec)).toEqual([]);
});

test.each([
  ['a missing field', service => { delete service.latency_p99_ms; }, 'service: missing latency_p99_ms'],
  ['an unknown field', service => { service.latency_p90_ms = 1; }, 'service: unknown latency_p90_ms'],
  ['an SLO of 100%', service => { service.availability_slo_pct = 100; }, 'bad availability_slo_pct'],
  ['an SLO written as a fraction', service => { service.availability_slo_pct = 0.999; }, 'bad availability_slo_pct'],
  ['p95 above p99', service => { service.latency_p95_ms = service.latency_p99_ms + 1; }, 'bad latency'],
  ['a missing probe', service => { delete service.health_probe; }, 'health_probe: unknown kind'],
  ['a missing probe path', service => { delete service.health_probe.path; }, 'health_probe: missing path'],
  ['an absolute probe URL', service => { service.health_probe.path = 'https://example.invalid/'; }, 'health_probe: bad path'],
  ['a missing alert', service => { delete service.burn_rate_alerts.slow_ticket; }, 'burn_rate_alerts: missing slow_ticket'],
  ['a probe too rare to page safely', service => { service.uptime_check_interval_s = 60; }, 'one failed probe would page'],
  ['a runbook heading that does not exist', service => { service.runbook_anchor = `${runbookPath}#missing`; }, 'bad runbook_anchor'],
])('refuses %s', (_name, change, problem) => {
  const changed = structuredClone(spec);
  change(changed.services.find(service => service.id === 'api-ingress'));
  expect(specProblems(changed)).toContain(`api-ingress: ${problem}`);
});

test('refuses a service that promises more than its dependency', () => {
  const changed = structuredClone(spec);
  changed.services.find(service => service.id === 'supabase-db').availability_slo_pct = 99.5;
  expect(specProblems(changed)).toContain('supabase-auth: promises more than supabase-db');
});

test.each(coreServices)('refuses a specification without %s', id => {
  const services = spec.services.filter(service => service.id !== id);
  expect(specProblems({ services })).toContain(`missing service ${id}`);
});

test.each(coreFunctions)('%s uses the same probe as the deploy smoke', name => {
  const { auth_mode: authMode, enabled } = edge.functions.find(entry => entry.name === name);
  const smoke = edge.dev_smoke[name];
  const probe = byId(`edge-${name}`).health_probe;
  expect(enabled).toBe(true);
  expect(probe).toMatchObject({
    method: smoke.method,
    path: `/functions/v1/${name}${smoke.route ? `/${smoke.route}` : ''}`,
    expected_status: smoke.status,
  });
  expect(probe.origin).toBe(smoke.origin);
  expect(probe.auth).toBe(authMode === 'supabase_jwt' ? 'public_api_key' : undefined);
});

test('latency objectives are no looser than the load-test limits', () => {
  const covered = spec.services.filter(service => service.load_scenario);
  expect(covered.map(service => service.id)).toEqual(['edge-api-gateway', 'edge-webhook-receiver', 'edge-label-renderer']);
  for (const service of covered) {
    expect(service.latency_p95_ms).toBeLessThanOrEqual(scenarios[service.load_scenario].limits.http_req_duration);
  }
});

test('web surfaces carry the page speed budgets', () => {
  expect(webSurfaces).toEqual(expect.arrayContaining(Object.keys(bundleBudgets.apps)));
  for (const id of webSurfaces) expect(byId(id).web_vitals_p75).toEqual({ lcp_ms: 2500, inp_ms: 200 });
});

test('runbook links resolve and every service is listed in its alert table', () => {
  expect(lintDocEntry(root, { path: runbookPath, checkLinks: true })).toEqual([]);
  const rows = runbook.split('\n').filter(line => line.startsWith('| `') && line.includes('](#'));
  for (const { id, runbook_anchor: anchor } of spec.services) {
    const row = rows.find(line => line.includes(`\`${id}\``));
    expect(row).toContain(`(#${anchor.split('#')[1]})`);
  }
});

test('FieldOps targets match tenant rollup indicators and stay separate from uptime probes', () => {
  const mobile = spec.fieldops_mobile;
  expect(mobile.source).toBe('api.read_fieldops_mobile_telemetry_rollups_v1');
  expect(mobile.window_days).toBe(30);
  for (const rate of [mobile.sync_success_rate, mobile.outbox_success_rate]) {
    expect(rate).toBeGreaterThanOrEqual(0.99);
    expect(rate).toBeLessThan(1);
  }
  expect(positiveInteger(mobile.sync_avg_duration_ms) && positiveInteger(mobile.outbox_depth_max)).toBe(true);
  expect(anchors.has(mobile.runbook_anchor.split('#')[1])).toBe(true);
  expect(spec.services.some(service => service.surface === 'fieldops-mobile')).toBe(false);
});
