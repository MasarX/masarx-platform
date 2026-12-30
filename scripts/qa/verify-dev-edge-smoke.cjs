'use strict';

const assert = require('node:assert/strict');
const registry = require('../../config/edge/functions.json');
const { functionsForDeploy } = require('../edge/functions-registry');
const { devFunctionsUrl } = require('./verify-dev-edge-startup.cjs');

async function verifySmoke(projectRef, anonKey, origins, probe = fetch, { functions, dev_smoke } = registry) {
  const baseUrl = devFunctionsUrl(projectRef, anonKey);
  const entries = functionsForDeploy(functions, 'dev');
  assert(entries.length && new Set(entries.map(entry => entry.name)).size === entries.length,
    'DEV Edge inventory is empty or has duplicate names');
  assert(dev_smoke && typeof dev_smoke === 'object' && !Array.isArray(dev_smoke), 'Declare the DEV Edge smoke inventory');

  // Validate the entire plan before sending any requests.
  const plan = entries.map(({ name, auth_mode }) => {
    assert(typeof name === 'string' && /^[a-z0-9-]+$/.test(name), 'Invalid DEV Edge function name');
    assert(['supabase_jwt', 'public_no_jwt'].includes(auth_mode), `${name}: invalid gateway auth mode`);
    const smoke = dev_smoke[name];
    assert(Object.hasOwn(dev_smoke, name) && smoke && typeof smoke === 'object' && !Array.isArray(smoke),
      `${name}: declare a DEV smoke request or exclusion`);
    if (Object.hasOwn(smoke, 'excluded')) {
      assert(typeof smoke.excluded === 'string' && smoke.excluded.trim() && Object.keys(smoke).length === 1,
        `${name}: an excluded smoke needs only a reason`);
      return { name, excluded: smoke.excluded };
    }

    const { method, status, field, value, origin, route, body } = smoke;
    assert(['GET', 'POST'].includes(method) && Number.isInteger(status) && status >= 200 && status < 500 &&
      ['ok', 'error', 'error.code', 'code', 'scimType'].includes(field) &&
      (field === 'ok' ? value === true : typeof value === 'string' && value.trim()) &&
      (route === undefined || (typeof route === 'string' && /^[a-z0-9-]+$/.test(route))) &&
      (body === undefined || (method === 'POST' && typeof body === 'string')),
      `${name}: invalid DEV smoke request or response expectation`);

    const headers = auth_mode === 'supabase_jwt' ? { authorization: `Bearer ${anonKey}` } : {};
    if (origin !== undefined) {
      assert(typeof origin === 'string' && Object.hasOwn(origins, origin), `${name}: unknown DEV smoke origin`);
      const configured = origins[origin]?.split(',')[0];
      const url = URL.parse(configured ?? '');
      assert(url?.protocol === 'https:' && url.origin === configured, `${name}: DEV smoke origin must be an HTTPS origin`);
      headers.origin = configured;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    return { name, status, field, value, url: `${baseUrl}/${name}${route ? `/${route}` : ''}`,
      request: { method, headers, body, redirect: 'error' } };
  });
  assert(Object.keys(dev_smoke).length === entries.length, 'DEV smoke declarations include a function outside the enabled inventory');

  const results = [];
  for (let offset = 0; offset < plan.length; offset += 4) {
    const batch = await Promise.all(plan.slice(offset, offset + 4).map(async entry => {
      if (entry.excluded) return { name: entry.name, outcome: 'EXCLUDED', reason: entry.excluded };
      const started = performance.now();
      let status = 'unavailable';
      let reason = 'request-failed';
      try {
        const response = await probe(entry.url, { ...entry.request, signal: AbortSignal.timeout(10_000) });
        status = response.status;
        if (response.headers.has('sb-error-code')) reason = 'platform-error';
        else if (status !== entry.status) reason = `expected-status-${entry.status}`;
        else {
          reason = 'unexpected-body';
          const payload = await response.json();
          const marker = entry.field === 'error.code' ? payload?.error?.code : payload?.[entry.field];
          if (marker === entry.value) reason = undefined;
        }
        if (reason && !response.bodyUsed) await response.body?.cancel();
      } catch (error) {
        // The status and reason are sufficient without exposing the URL or response.
        if (error?.name === 'TimeoutError') reason = 'timeout';
      }
      return { name: entry.name, status, durationMs: Math.round(performance.now() - started),
        outcome: reason ? 'FAIL' : 'PASS', ...(reason && { reason }) };
    }));
    results.push(...batch);
  }
  return results;
}

if (require.main === module) {
  const { SUPABASE_PROJECT_REF, NEXT_PUBLIC_SUPABASE_ANON_KEY, LANDING_CORS_ALLOW_ORIGINS,
    PUBLIC_TRACKING_CORS_ALLOW_ORIGINS } = process.env;
  verifySmoke(SUPABASE_PROJECT_REF, NEXT_PUBLIC_SUPABASE_ANON_KEY, {
    landing: LANDING_CORS_ALLOW_ORIGINS, tracking: PUBLIC_TRACKING_CORS_ALLOW_ORIGINS,
  }).then(results => {
    for (const result of results) console.log(JSON.stringify(result));
    if (results.some(result => result.outcome === 'FAIL')) process.exitCode = 1;
  }).catch(error => {
    console.error(error instanceof assert.AssertionError ? error.message : 'DEV Edge smoke could not run');
    process.exitCode = 1;
  });
}

module.exports = { verifySmoke };
