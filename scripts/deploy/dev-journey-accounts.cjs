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

function journeyAccounts(projectRef, secret) {
  let passwords;
  try {
    passwords = JSON.parse(secret);
  } catch {
    throw new Error('Invalid DEV sweep journey passwords');
  }
  if (!passwords || Object.keys(passwords).length !== accountKeys.length ||
      accountKeys.some(key => typeof passwords[key] !== 'string' || !/^[\x21-\x7e]{32,72}$/.test(passwords[key])) ||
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

module.exports = { journeyAccounts, sweepEmail, sweepFixtureKeys };
