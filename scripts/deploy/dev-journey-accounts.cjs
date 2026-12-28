'use strict';

const { createHash } = require('node:crypto');
const roles = require('../../config/dev/sweep-roles.json');

const portalAccounts = ['sender_user', 'sender_user_other', 'sender_user_empty'];
const accountKeys = [...Object.keys(roles), ...portalAccounts.slice(1)];

function formatUuid(key) {
  return key.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function sweepFixtureKeys(projectRef) {
  const digest = createHash('sha256').update('dev-design-sweep:' + projectRef).digest('hex');
  const shipmentKey = createHash('sha256').update('dev-design-sweep-shipment:' + projectRef).digest('hex').slice(0, 32);
  const organizationKey = digest.slice(0, 32);
  return {
    suffix: digest.slice(0, 16), organizationKey, organizationId: formatUuid(organizationKey),
    senderKey: digest.slice(32), shipmentKey,
  };
}

function sweepEmail(key, suffix) {
  return key + '-' + suffix + '@' + ['sweep', 'invalid'].join('.');
}

function isSweepPassword(value) {
  return typeof value === 'string' && /^[\x21-\x7e]{32,72}$/.test(value);
}

function isDevDispatcherWorkflow(env) {
  // Reusable workflows receive the caller's workflow ref and event.
  const isNightly = env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/.github/workflows/nightly.yml@${env.GITHUB_REF}`
    && ['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  const isMainTrain = env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/.github/workflows/main.yml@${env.GITHUB_REF}`
    && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  return env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted'
    && env.GITHUB_REPOSITORY === 'MasarX/masarx-platform' && env.GITHUB_REF === 'refs/heads/main'
    && (isNightly || isMainTrain)
    && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '') && env.DEPLOY_ENV === 'dev';
}

function journeyAccounts(projectRef, secret) {
  let passwords;
  try {
    passwords = JSON.parse(secret);
  } catch {
    throw new Error('Invalid DEV sweep journey passwords');
  }
  if (!passwords || Object.keys(passwords).length !== accountKeys.length ||
      accountKeys.some(key => !isSweepPassword(passwords[key])) ||
      new Set(Object.values(passwords)).size !== accountKeys.length) {
    throw new Error('Invalid DEV sweep journey passwords');
  }

  const { suffix, senderKey, shipmentKey } = sweepFixtureKeys(projectRef);
  const scopedKey = (kind, key) => createHash('sha256')
    .update('dev-design-sweep:' + projectRef + ':' + kind + ':' + key).digest('hex').slice(0, 32);
  return Object.fromEntries(accountKeys.map(key => {
    const account = { email: sweepEmail(key, suffix), password: passwords[key] };
    if (!portalAccounts.includes(key)) return [key, account];

    const primary = key === 'sender_user';
    const scopeKey = primary ? senderKey : scopedKey('sender', key);
    const scopeId = formatUuid(scopeKey);
    if (key === 'sender_user_empty') return [key, { ...account, scopeId }];

    const reference = (primary ? shipmentKey : scopedKey('shipment', key)).toUpperCase();
    return [key, { ...account, scopeId, shipment: { tracking_number: reference } }];
  }));
}

if (require.main === module) {
  const { appendFileSync } = require('node:fs');
  const { isCanonicalSupabaseProjectRef } = require('../ops/workspace/supabase-api');
  const { mask, requireFixture } = require('./dev-synthetic-fixture.cjs');
  const env = process.env;
  try {
    requireFixture(isDevDispatcherWorkflow(env) && env.GITHUB_OUTPUT
      && isCanonicalSupabaseProjectRef(env.SUPABASE_PROJECT_REF), 'dispatcher credentials');
    const passwords = JSON.parse(env.DEV_SWEEP_JOURNEY_PASSWORDS);
    const password = passwords?.dispatcher;
    requireFixture(isSweepPassword(password) && !Object.entries(passwords).some(([role, value]) =>
      role !== 'dispatcher' && value === password), 'dispatcher credentials');
    mask(password, 'dispatcher credentials');
    appendFileSync(env.GITHUB_OUTPUT, 'password=' + password + '\n');
  } catch {
    console.error('The DEV dispatcher did not render a shipment from the live API. Stage: sweep dispatcher credentials (DEV_DISPATCHER_UNVERIFIED, check failed).');
    process.exitCode = 1;
  }
}

module.exports = { accountKeys, isDevDispatcherWorkflow, isSweepPassword, journeyAccounts, sweepEmail, sweepFixtureKeys };
