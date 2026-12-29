'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { assertLoopbackOnly } = require('../ops/ci/cloud-pool-db-local.js');
const { ClassifiedFailure, failureClass } = require('../ci-hosted/diagnostics.cjs');
const target = require('../../config/ci/nightly-target.json');

function query(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (error) {
    if (command === 'git' && args[0] === 'config' && error.status === 1) return '';
    throw error;
  }
}

function assertFreshMain(sha, url = target.origin, run = query) {
  if (run('git', ['remote', 'get-url', 'origin']).trim() !== url) throw new Error('Nightly requires the public origin');
  if (run('git', ['config', '--name-only', '--get-regexp',
    '^(credential\\.|http\\..*extraheader$|url\\..*insteadof$|core\\.sshcommand$)']).trim()) {
    throw new Error('Nightly checkout has Git credential or URL overrides');
  }
  const clean = ['status', '--porcelain', '--ignored', '--untracked-files=normal', '--', '.'];
  if (process.env.NIGHTLY_JOB) clean.push(':(exclude,top)' + path.basename(process.env.NIGHTLY_JOB));
  if (run('git', clean).trim()) throw new Error('Nightly requires a clean checkout without ignored files');
  const row = run('git', ['-c', 'credential.helper=', 'ls-remote', '--exit-code', url, 'refs/heads/main']).trim();
  if (!/^[a-f0-9]{40}$/.test(sha) || row !== sha + '\trefs/heads/main') {
    throw new Error('Nightly checkout does not match current public main');
  }
}

function assertPortsFree(run = query) {
  const ports = new Set(target.ports.map(String));
  const listeners = run('ss', ['-H', '-ltn']).split('\n').filter(Boolean);
  if (listeners.some(line => ports.has(line.trim().split(/\s+/)[3]?.split(':').at(-1)))) {
    throw new Error('A nightly fixture port is already in use');
  }
}

function assertPublishedPorts(containers) {
  const bindings = containers.flatMap(container => Object.values(container || {}).flatMap(value => value || []));
  if (!bindings.length || bindings.some(binding =>
    binding.HostIp !== '127.0.0.1' || !/^[1-9]\d{0,4}$/.test(binding.HostPort) || +binding.HostPort > 65535)) {
    throw new Error('Supabase did not publish ports exclusively on IPv4 loopback');
  }
  return bindings.length;
}

function checkDockerBindings(project, run = query) {
  const ids = run('docker', ['ps', '--filter', 'label=com.supabase.cli.project=' + project, '--format', '{{.ID}}'])
    .trim().split(/\s+/).filter(Boolean);
  if (!ids.length || ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Supabase project containers are missing');
  const lines = run('docker', ['inspect', '--format', '{{json .NetworkSettings.Ports}}', ...ids]).trim().split('\n');
  if (lines.length !== ids.length) throw new Error('Supabase binding evidence is incomplete');
  console.log('Verified IPv4 loopback bindings: ' + assertPublishedPorts(lines.map(line => JSON.parse(line))));
}

function checkFixtureNetwork(network, run = query) {
  const driver = run('docker', ['network', 'inspect', '--format',
    '{{.Driver}} {{index .Options "com.docker.network.bridge.host_binding_ipv4"}}', network]);
  if (driver.trim() !== 'bridge 127.0.0.1') throw new Error('Nightly requires a loopback-only fixture bridge');
}

function prepareStack(workdir) {
  const source = path.resolve('supabase');
  const target = path.join(workdir, 'supabase');
  const config = fs.readFileSync(path.join(source, 'config.toml'), 'utf8');
  const project = 'nightly-' + randomBytes(8).toString('hex');
  if (!/^project_id\s*=/m.test(config) || !/^\[edge_runtime\]\r?\nenabled = false/m.test(config)) {
    throw new Error('Local Supabase configuration changed');
  }
  // Match the hosted integration stack for public Edge routes.
  const { integrationFunctionConfig } = require('../ci-hosted/integration.cjs');
  const configuredSections = new Set(config.split(/\r?\n/));
  const functionConfig = integrationFunctionConfig();
  const sections = [];
  for (let i = 0; i < functionConfig.length; i += 2) {
    if (!configuredSections.has(functionConfig[i])) sections.push(functionConfig[i], functionConfig[i + 1]);
  }
  const ingressCorsSecret = 'PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS';
  const edgeConfig = config.includes(`${ingressCorsSecret} =`)
    ? config
    : config.replace(
      /^(\[edge_runtime\.secrets\]\r?\n)/m,
      `$1${ingressCorsSecret} = "env(${ingressCorsSecret})"\n`
    );
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'config.toml'), edgeConfig
    .replace(/^project_id\s*=.*$/m, 'project_id = "' + project + '"')
    .replace(/^(\[(?:studio|inbucket)\]\r?\n)enabled = true/mg, '$1enabled = false')
    .replace(/^(\[edge_runtime\]\r?\n)enabled = false/m, '$1enabled = true')
    + '\n' + sections.join('\n') + '\n', { mode: 0o600 });
  for (const child of ['migrations', 'functions', 'templates']) {
    const input = path.join(source, child);
    if (fs.existsSync(input)) fs.symlinkSync(input, path.join(target, child), 'dir');
  }
  return project;
}

function stackEnvironment(status) {
  const values = { DATABASE_URL: status.DB_URL, DATABASE_URL_DIRECT: status.DB_URL,
    SUPABASE_URL: status.API_URL, SUPABASE_ANON_KEY: status.ANON_KEY, SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
    WEBHOOK_DB_JWT: status.SERVICE_ROLE_KEY,
    NEXT_PUBLIC_SUPABASE_URL: status.API_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY,
    EXPO_PUBLIC_SUPABASE_URL: status.API_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY,
    VITE_SUPABASE_URL: status.API_URL, VITE_SUPABASE_ANON_KEY: status.ANON_KEY };
  if (!Object.values(values).every(value => typeof value === 'string' && /^\S+$/.test(value) && value === value.trim())) {
    throw new Error('Local Supabase status is missing fixture settings');
  }
  assertLoopbackOnly(values, 'nightly local Supabase');
  const db = new URL(values.DATABASE_URL);
  const api = new URL(values.SUPABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || db.search
      || !['http:', 'https:'].includes(api.protocol) || api.username || api.password) {
    throw new Error('Invalid local Supabase status');
  }
  return values;
}

// Playwright uses email in case titles and picks the first matching scope for each app.
// Keep --list stable and give the disposable stack a fresh namespace.
// Readers come last so first-match lookups keep the full-access users; their
// policy grants only reads, so each app shows a capability-denied bulk action.
const BROWSER_READERS = ['account_manager', 'client_reader'];
const READER_CAPABILITIES = ['shipments.read', 'labels.read'];
function browserAccounts(namespace = 'list') {
  const users = [
    ['super_admin', 'platform'], ['ops_admin', 'tenant'],
    ['client_admin', 'client'], ['sender_user', 'sender'], ['account_manager', 'tenant'],
    ['client_admin', 'client', 'client_reader'],
  ].map(([user_type, scope_type, name = user_type]) => ({
    user_type, scope_type, email: name + '-' + namespace + '@example.invalid',
  }));
  return { mode: 'ephemeral', users, password: randomBytes(24).toString('base64url') + 'A1!' };
}

// The browser discovers bulk actions through navigation, even for a wildcard
// user. Keep existing entries and fill only missing routes in this disposable DB.
async function seedBrowserNavigation(db) {
  const { rows: [nav] } = await db.query(`SELECT sv.value, sv.schema_version
    FROM public.settings s JOIN public.settings_versions sv
      ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation' AND s.scope_type = 'global' AND s.scope_id IS NULL`);
  const hasRoute = (items, key) => items.some(item =>
    (item.resource === key && item.href) || hasRoute(item.items ?? [], key));
  let changed = false;
  for (const app of ['console', 'portal']) {
    const sections = nav.value.apps[app].sections;
    const items = sections.flatMap(section => section.items);
    const missing = ['shipments', 'labels'].filter(key => !hasRoute(items, key));
    if (!missing.length) continue;
    sections.push({
      id: 'nightly-records', label: 'Shipment records',
      items: missing.map(key => ({
        id: 'nightly-' + key, resource: key, label: key === 'labels' ? 'Labels' : 'Shipments',
        href: '/' + app + '/resources/' + key, capability: key + '.read',
      })),
    });
    changed = true;
  }
  if (changed) {
    await db.query(`SELECT public.upsert_settings_value_v1(
      'ui_navigation', 'global', NULL, $1::jsonb, $2::integer, 'Nightly browser resource navigation')`,
      [JSON.stringify(nav.value), nav.schema_version]);
  }
}

async function seedBrowserAccounts(status, manifest, stage = () => {}) {
  const values = stackEnvironment(status);
  const { Client } = require('pg');
  const { createClient: supabase } = require('@supabase/supabase-js');
  const { createOrganization, createClient, createSender, createUser, createLabel, withFixtureAdminContext,
    setFixtureUserPolicyCapabilities } =
    require('../../tests/integration/helpers/tenant-utils');
  const { createShipmentViaUi, listUiResource } = require('../../tests/integration/helpers/cross-surface-utils');
  const admin = supabase(values.SUPABASE_URL, values.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) }) },
  });
  const db = new Client({ connectionString: values.DATABASE_URL, connectionTimeoutMillis: 15000, query_timeout: 15000 });
  const accounts = browserAccounts(randomBytes(12).toString('hex'));
  const readers = accounts.users.filter(user => BROWSER_READERS.includes(user.email.split('-')[0]));
  const roleFor = user => readers.includes(user) ? user.scope_type + ' reader' : user.user_type;
  stage('connect to database');
  await db.connect();
  try {
    stage('create organization');
    const org = await createOrganization(db, 'Nightly browser fixture', { locale: 'en-US' });
    stage('create client');
    const client = await createClient(db, org.id, 'Nightly client');
    const senderName = 'Nightly sender';
    stage('create sender');
    const senderId = await createSender(db, client.id, senderName);
    const scopeIds = { platform: null, tenant: null, client: client.id, sender: senderId };
    for (const user of accounts.users) {
      const { email, user_type: userType, scope_type: accessScopeType } = user;
      const role = roleFor(user);
      stage('create Auth account for ' + role);
      const { data, error } = await admin.auth.admin.createUser({ email, password: accounts.password, email_confirm: true });
      if (error || !data?.user?.id) {
        throw new ClassifiedFailure('Could not provision nightly browser role', error ? failureClass(error) : 'missing user ID');
      }
      stage('create profile for ' + role);
      await createUser(db, org.id, email, {
        id: data.user.id, userType, accessScopeType, accessScopeId: scopeIds[accessScopeType],
        ...(readers.includes(user) && { provisionRbac: false }),
      });
      user.auth_user_id = data.user.id;
    }
    // The integration helpers use transaction-local authenticated roles.
    const operator = accounts.users.find(user => user.user_type === 'ops_admin');
    stage('begin fixture transaction');
    await db.query('BEGIN');
    stage('seed navigation');
    await seedBrowserNavigation(db);
    // Onboarding seeds a client roles array that replaces tenant roles during policy resolution.
    // Keep the assignment and its role together at the reader's effective scope.
    for (const reader of readers) {
      const scopeType = reader.scope_type;
      stage('assign policy for ' + roleFor(reader));
      await setFixtureUserPolicyCapabilities(db, org.id, reader.auth_user_id, READER_CAPABILITIES,
        { scopeType, scopeId: scopeIds[scopeType] ?? org.id });
    }
    stage('create shipment');
    const shipment = await createShipmentViaUi(db, {
      organizationId: org.id, clientId: client.id, senderId, userId: operator.auth_user_id,
    });
    if (shipment.result.status !== 'shipment_created' || !shipment.shipmentId || !shipment.workflowRunId) {
      throw new ClassifiedFailure('Incomplete nightly browser shipment workflow', 'incomplete workflow');
    }
    stage('create label');
    const label = await withFixtureAdminContext(db, clientDb =>
      createLabel(clientDb, { shipmentId: shipment.shipmentId }));
    // Portal links Labels only with labels.download, so its reader meets the
    // denied download on Label jobs, which needs only labels.read.
    stage('create label job');
    const { rows: [labelJob] } = await withFixtureAdminContext(db, clientDb => clientDb.query(
      "SELECT public.request_label_generation($1::uuid, 'shipping', NULL, 'nightly_browser_fixture') AS id",
      [shipment.shipmentId]));
    for (const user of accounts.users) {
      const role = roleFor(user);
      const scope = { organizationId: org.id, userId: user.auth_user_id, limit: 1 };
      stage('list shipments for ' + role);
      const sample = await listUiResource(db, { ...scope, resourceKey: 'shipments' });
      if (sample?.items?.[0]?.id !== shipment.shipmentId) {
        throw new ClassifiedFailure('Missing nightly browser shipment sample', 'missing shipment');
      }
      if (readers.includes(user)) {
        stage('check ui_me_v1 for ' + role);
        const { rows: [me] } = await db.query("SELECT public.ui_me_v1()->'capabilities' AS capabilities");
        if (!Array.isArray(me?.capabilities) || me.capabilities.length !== READER_CAPABILITIES.length ||
            !READER_CAPABILITIES.every(key => me.capabilities.includes(key))) {
          throw new ClassifiedFailure('Unexpected nightly browser reader permissions', 'unexpected capabilities');
        }
      }
      // The label registry exposes tenant and client columns, not a sender column.
      if (user.scope_type !== 'sender') {
        stage('list labels for ' + role);
        const labels = await listUiResource(db, { ...scope, resourceKey: 'labels' });
        if (labels?.items?.[0]?.id !== label.id) {
          throw new ClassifiedFailure('Missing nightly browser label sample', 'missing label');
        }
      }
      if (readers.includes(user) && user.scope_type === 'client') {
        stage('list label jobs for ' + role);
        const jobs = await listUiResource(db, { ...scope, resourceKey: 'label_jobs' });
        if (!labelJob?.id || jobs?.items?.[0]?.id !== labelJob.id) {
          throw new ClassifiedFailure('Missing nightly browser label job sample', 'missing label job');
        }
      }
    }
    stage('commit fixture');
    await db.query('COMMIT');
    accounts.organization = org;
    accounts.clients = [client];
    accounts.senders = [{ id: senderId, client_slug: client.slug, sender_name: senderName }];
    stage('write manifest');
    fs.writeFileSync(manifest, JSON.stringify(accounts), { mode: 0o600, flag: 'wx' });
    stage('close database connection');
  } finally {
    await db.end();
  }
}

async function runBrowserAccounts(status, manifest) {
  let step = 'initialize fixture';
  try {
    await seedBrowserAccounts(status, manifest, value => { step = value; });
  } catch (error) {
    // Never print provider messages, query details, generated identities or credentials.
    const cause = typeof error?.severity === 'string' && typeof error.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code)
      ? 'SQLSTATE ' + error.code : failureClass(error);
    throw new Error('Nightly browser role provisioning failed at ' + step + ': ' + cause);
  }
}

async function waitForWeb(url) {
  assertLoopbackOnly({ SUPABASE_URL: url }, 'nightly browser target');
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: 'manual' }).catch(() => null);
    if (response) {
      await response.body?.cancel();
      if (response.ok) return;
    }
    await delay(500);
  }
  throw new Error('Local browser target did not become ready');
}

if (require.main === module) {
  if (process.argv[2] === 'prepare') console.log(prepareStack(process.argv[3]));
  else if (process.argv[2] === 'fresh-main') assertFreshMain(process.argv[3]);
  else if (process.argv[2] === 'ports-free') assertPortsFree();
  else if (process.argv[2] === 'network') checkFixtureNetwork(process.argv[3]);
  else if (process.argv[2] === 'bindings') checkDockerBindings(process.argv[3]);
  else if (process.argv[2] === 'env') {
    const values = stackEnvironment(JSON.parse(fs.readFileSync(0, 'utf8')));
    for (const [key, value] of Object.entries(values)) console.log(key + '=' + value);
  } else if (['console-readiness', 'verify-exception', 'browser-accounts'].includes(process.argv[2])) {
    const { seedReadinessFixture, verifyExceptionEvent, reportFixtureFailure } = require('../ci-hosted/console-v2-readiness-fixture.cjs');
    const manifest = process.argv[3];
    if (!manifest || path.dirname(manifest) !== process.env.NIGHTLY_JOB) {
      throw new Error('Browser auth manifest must be inside the nightly job directory');
    }
    const status = { DB_URL: process.env.DATABASE_URL, API_URL: process.env.SUPABASE_URL,
      ANON_KEY: process.env.SUPABASE_ANON_KEY, SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
    if (process.argv[2] === 'browser-accounts') {
      runBrowserAccounts(status, manifest).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
      });
    } else {
      const operation = process.argv[2] === 'verify-exception' ? verifyExceptionEvent : seedReadinessFixture;
      operation(stackEnvironment(status), manifest).catch(reportFixtureFailure);
    }
  } else if (process.argv[2] === 'wait') {
    waitForWeb(process.argv[3]).catch(error => { console.error(error.message); process.exitCode = 1; });
  } else throw new Error('Unknown nightly fixture command');
}

module.exports = {
  browserAccounts, seedBrowserAccounts, runBrowserAccounts, assertFreshMain, assertPortsFree, assertPublishedPorts,
  checkDockerBindings, checkFixtureNetwork, stackEnvironment,
};
