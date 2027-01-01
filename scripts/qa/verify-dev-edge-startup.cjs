'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { functionsForDeploy } = require('../edge/functions-registry');
const { functions } = require('../../config/edge/functions.json');

// OPTIONS stops in the handlers before request processing. A few handlers reject it or return a no-op status.
const expectedStatus = {
  'api-caller': [405],
  'outbound-wake': [202],
  'webhook-receiver': [403],
  'label-renderer': [204],
  'label-designer-assets': [204],
  'organization-profile': [204],
  'support-case-files': [204],
  'ui-resource-download': [204],
  'metrics-echo-test': [403, 404],
  'outbound-probe-ack': [200],
  'api-gateway': [403],
  'marketing-lead-intake': [403],
  'driver-signup-intake': [403],
  'driver-application-documents': [403],
  'driver-application-status': [403],
  'marketplace-participant-review': [405],
  'public-shipment-tracking': [403],
  'resource-import-studio': [204],
  'tenant-signup-intake': [403],
  'tenant-signup-review': [204],
  'fieldops-reassignment-request': [204],
  'fieldops-android-integrity-submit': [405],
  'fieldops-android-integrity-verify': [405],
  'contactless-pod-intake': [403],
  'tenant-signup-console-request': [204],
  'tenant-user-invite': [204],
  'user-password-reset': [204],
  'integration-plugin-studio': [204],
  'integration-connection-oauth': [204],
  // healthz is public and accepts the verifier's read-only OPTIONS probe.
  'healthz': [200],
};

const maxAttempts = 3;
const transientStatuses = [502, 503, 504];
const traceId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function devFunctionsUrl(projectRef, anonKey) {
  assert(/^[a-z]{20}$/.test(projectRef), 'DEV project reference is missing or invalid');
  const jwt = typeof anonKey === 'string' && anonKey.match(/^([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  let claims;
  try {
    if (jwt) claims = JSON.parse(Buffer.from(jwt[2], 'base64url').toString('utf8'));
  } catch {
    // Report only the configuration error below.
  }
  assert(claims?.role === 'anon' && claims.ref === projectRef, 'A DEV legacy anon JWT is required');
  return `https://${projectRef}.supabase.co/functions/v1`;
}

async function requestPreflight(url, headers, probe) {
  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      response = await probe(url, {
        method: 'OPTIONS',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      response = undefined;
    }
    await response?.body?.cancel();
    if (response && (response.headers.has('sb-error-code') || !transientStatuses.includes(response.status))) break;
    if (attempt < maxAttempts) await delay(250 * 2 ** (attempt - 1));
  }
  return response;
}

async function verifyStartup(projectRef, anonKey, probe = fetch, environment = 'dev') {
  assert(['dev', 'stg'].includes(environment), 'Unsupported Edge startup target');
  const baseUrl = devFunctionsUrl(projectRef, anonKey);
  assert.deepEqual(functionsForDeploy(functions, 'dev').map(entry => entry.name).sort(), Object.keys(expectedStatus).sort(),
    'Define a read-only startup response for each enabled DEV function');
  const entries = functionsForDeploy(functions, environment);
  assert(entries.length && entries.every(({ name }) => Object.hasOwn(expectedStatus, name)),
    'Define a read-only startup response for each deployed function');

  const results = [];
  for (let i = 0; i < entries.length; i += 4) {
    const batch = await Promise.all(entries.slice(i, i + 4).map(async ({ name, auth_mode }) => {
      try {
        const headers = auth_mode === 'supabase_jwt' ? { authorization: `Bearer ${anonKey}` } : {};
        const response = await requestPreflight(`${baseUrl}/${name}`, headers, probe);
        if (response) {
          const tracePresent = traceId.test(response.headers.get('x-deno-execution-id') ?? '');
          const passed = tracePresent && !response.headers.has('sb-error-code') && expectedStatus[name].includes(response.status);
          return { name, status: response.status, tracePresent, passed };
        }
      } catch {
        // Report request and response cleanup errors without exposing details.
      }
      return { name, status: 'unavailable', tracePresent: false, passed: false };
    }));
    results.push(...batch);
  }
  return results;
}

if (require.main === module) {
  verifyStartup(process.env.SUPABASE_PROJECT_REF, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, fetch,
    process.argv[2]).then(results => {
    for (const { name, status, tracePresent, passed } of results) {
      console.log(`${name} status=${status} trace=${tracePresent ? 'present' : 'missing'} outcome=${passed ? 'PASS' : 'FAIL'}`);
    }
    if (results.some(result => !result.passed)) process.exitCode = 1;
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { devFunctionsUrl, verifyStartup };
