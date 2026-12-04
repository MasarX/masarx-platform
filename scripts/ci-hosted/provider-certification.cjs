'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const suites = require('../../config/ci/provider-certification.json');

function required(env, ...names) {
  const missing = names.filter(name => !env[name]?.trim());
  if (missing.length) throw new Error('Missing environment secrets: ' + missing.join(', '));
  return names.map(name => env[name]);
}

function approvedSandboxOrigin(value, approved, name) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || value.replace(/\/$/, '') !== url.origin
    || approved.replace(/\/$/, '') !== url.origin) {
    throw new Error(`${name} must match the approved sandbox HTTPS origin`);
  }
  return url.origin;
}

function sandboxInput(provider, env) {
  if (provider === 'dialog360') {
    const [apiKey, recipient, value, approved] = required(env, 'CERT_360DIALOG_API_KEY',
      'CERT_360DIALOG_RECIPIENT', 'CERT_360DIALOG_ORIGIN', 'CERT_360DIALOG_APPROVED_ORIGIN');
    if (!/^\+?[1-9]\d{7,14}$/.test(recipient)) throw new Error('Invalid CERT_360DIALOG_RECIPIENT');
    const origin = approvedSandboxOrigin(value, approved, 'CERT_360DIALOG_ORIGIN');
    return {
      origin,
      metadata: { base_url: origin, mock: false },
      credentials: { api_key: apiKey },
      defaults: {
        messaging_product: 'whatsapp',
        default_recipient: recipient,
        whatsapp: {
          messages_path: suites.dialog360.path,
          api_key_header: 'D360-API-KEY',
          headers_template: { 'Content-Type': 'application/json' },
          text_body_template: {
            messaging_product: '{{ messaging_product }}',
            recipient_type: 'individual',
            to: '{{ recipient }}',
            type: 'text',
            text: { body: '{{ message_text }}' },
          },
        },
      },
    };
  }

  if (provider !== 'logestechs') throw new Error('Unknown certification provider');
  const [value, company, username, password, approved] = required(env, 'CERT_LOGESTECHS_ORIGIN',
    'CERT_LOGESTECHS_COMPANY_ID', 'CERT_LOGESTECHS_USERNAME', 'CERT_LOGESTECHS_PASSWORD',
    'CERT_LOGESTECHS_APPROVED_ORIGIN');
  const origin = approvedSandboxOrigin(value, approved, 'CERT_LOGESTECHS_ORIGIN');
  const companyId = Number(company);
  if (!/^[1-9]\d*$/.test(company) || !Number.isSafeInteger(companyId)) {
    throw new Error('Invalid CERT_LOGESTECHS_COMPANY_ID');
  }
  return {
    origin,
    metadata: { base_url: origin, company_id: companyId },
    credentials: { username, password },
    defaults: {
      service_type: 'STANDARD',
      shipment_type: 'REGULAR',
      integration_source: 'INTEGRATION',
      sender_name: 'QA Sender',
      sender_phone: '+12025550124',
      package_item_name: 'QA parcel',
      cod: 0,
    },
  };
}

async function seedFixture(databaseUrl, provider, { metadata, credentials, defaults }) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    // Only the three inputs read by the adapters are installed in this disposable database.
    await client.query(`
      CREATE UNLOGGED TABLE providers (id integer PRIMARY KEY, name text, metadata jsonb);
      CREATE UNLOGGED TABLE provider_auth_configs (
        id integer PRIMARY KEY, provider_id integer, marketplace_explicit_only boolean, created_at timestamptz, credentials jsonb
      );
      CREATE UNLOGGED TABLE settings (category text, scope_type text, scope_id integer, cached_value jsonb);
      CREATE FUNCTION public.get_provider_auth_credentials(integer) RETURNS jsonb
        LANGUAGE sql AS 'SELECT credentials FROM provider_auth_configs WHERE id = $1';
    `);
    await client.query('INSERT INTO providers VALUES (1, $1, $2)', [provider, metadata]);
    await client.query('INSERT INTO provider_auth_configs VALUES (1, 1, false, now(), $1)', [credentials]);
    await client.query("INSERT INTO settings VALUES ('provider_defaults', 'resource', 1, $1)", [defaults]);
  } finally {
    await client.end();
  }
}

function passedAssertions(report, file) {
  const suites = report?.testResults;
  if (report?.success !== true || report.wasInterrupted !== false || suites?.length !== 1
    || path.resolve(suites[0].name) !== path.resolve(file) || suites[0].status !== 'passed') return 0;
  const assertions = suites[0].assertionResults;
  if (!Array.isArray(assertions) || assertions.length !== report.numTotalTests
    || assertions.some(assertion => assertion.status !== 'passed')) return 0;
  return assertions.length;
}

async function certify(provider, env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || !path.isAbsolute(env.RUNNER_TEMP || '') || !['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) {
    throw new Error('Certification requires a scheduled or dispatched GitHub-hosted job');
  }
  const input = sandboxInput(provider, env);
  const suite = suites[provider];
  const directory = path.join(env.RUNNER_TEMP, 'provider-certification');
  const database = new URL('postgresql:///postgres');
  database.searchParams.set('host', directory);
  database.searchParams.set('user', 'postgres');
  await seedFixture(database.href, suite.provider, input);
  // Never replay raw Jest output. Adapter failures may include untrusted response bodies.
  const result = spawnSync(process.execPath, [
    require.resolve('jest/bin/jest'), '--config', 'config/tooling/jest.config.js', '--runInBand',
    '--json', '--silent', '--reporters=default', '--setupFiles',
    './tests/integration/helpers/provider-certification-fetch.cjs', '--runTestsByPath', '--', suite.file,
  ], {
    env: {
      PATH: env.PATH,
      RUNNER_TEMP: env.RUNNER_TEMP,
      CI: 'true',
      ENV_FILE: '/dev/null',
      DATABASE_URL: database.href,
      PROVIDER_CERTIFICATION_TARGET: input.origin + suite.path,
      [suite.flag]: 'true',
      JEST_RETRY_TIMES: '0',
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return result.status === 0 ? passedAssertions(JSON.parse(result.stdout), suite.file) : 0;
}

async function main(env) {
  const provider = env.CERTIFICATION_PROVIDER;
  if (!Object.hasOwn(suites, provider) || !path.isAbsolute(env.RUNNER_TEMP || '')) {
    throw new Error('Invalid certification job binding');
  }
  const file = path.join(env.RUNNER_TEMP, 'provider-certification', 'result.json');
  const report = {
    provider, suite: suites[provider].file, commit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT, result: 'failed', passedAssertions: 0,
  };
  try {
    sandboxInput(provider, env);
  } catch (error) {
    report.reason = error.message;
  }
  if (!report.reason) {
    try {
      report.passedAssertions = await certify(provider, env);
      if (report.passedAssertions > 0) report.result = 'passed';
      else report.reason = 'Suite failed, skipped an assertion, or produced no complete provider receipt';
    } catch {
      report.reason = 'Certification fixture or Jest report failed';
    }
  }
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  if (report.reason) {
    console.error(provider + ': ' + report.reason);
    process.exitCode = 1;
  } else {
    console.log(provider + ': certification passed');
  }
}

if (require.main === module) main(process.env).catch(() => {
  console.error('Could not write the certification result');
  process.exitCode = 1;
});

module.exports = { passedAssertions, sandboxInput };
