const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { reason } = require('./fieldops-fixture.cjs');

const policyScopes = new Set(['tenant', 'global', 'client', 'sender', 'source', 'resource']);
const proofRefusal = 'fieldops_handover_mode_invalid';
const proofMethods = ['scan', 'photo', 'sig'];
const safeValues = new Set([
  'visible', 'hidden', 'attached', 'detached', 'enabled', 'disabled', 'pending', 'scanned', 'missing', 'damaged',
  'absent', 'system', 'light', 'dark', 'unexpected', 'unknown',
  'stop_parcel', 'scanner', 'manual_entry', '23514', '42501', reason, ...policyScopes,
  'done', 'delivered', 'completed', 'failed', 'recipient_unavailable', proofRefusal, ...proofMethods,
]);
const safeKeys = [
  'id', 'actor_user_id', 'route_stop_id', 'route_run_id', 'shipment_id', 'driver_user_id',
  'code', 'status', 'barcode', 'mode', 'reason', 'sample', 'scope_type', 'scope_id', 'settings_id', 'settings_version_id',
  'devices', 'sessions', 'active_shift', 'locations', 'route_location', 'scans', 'parcel_scan',
  'titleWidth', 'codeWidth', 'codeFullyVisible', 'leadingIconOnRight', 'codeDirection',
  'key', 'stop_id', 'decision_log_id', 'task_id', 'task_event_id', 'workflow_run_id', 'shipment_action_id',
  'artifact_ids', 'signature_artifact_id', 'state', 'outcome', 'task_status', 'shipment_status', 'details', 'proof',
  'failed_delivery', 'reason_code', 'reattempt', ...proofMethods,
];
const sqlCode = /^(?:[A-Z0-9]{5}|PGRST[0-9]{3})$/;
const opaqueId = /^(?:stop:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function assertionValue(value, drivers, depth = 0) {
  if (value === undefined) return '[unavailable]';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    for (const driver of drivers) {
      if (value === driver.trackingNumber) return { kind: 'tracking-number', driverId: driver.id };
      const parcel = driver.parcels.find(item => item.barcode === value);
      if (parcel) return parcel.id;
    }
    return safeValues.has(value) || opaqueId.test(value) ? value : '[redacted]';
  }
  if (depth >= 4 || typeof value !== 'object') return '[redacted]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => assertionValue(item, drivers, depth + 1));
  return Object.fromEntries(safeKeys.filter(key => Object.hasOwn(value, key))
    .map(key => [key, assertionValue(value[key], drivers, depth + 1)]));
}

function failureEvidence(error, drivers, checkpoint = {}) {
  const { code, matcherResult, name, stack, message } = Object(error);
  const detailText = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
  const source = typeof stack === 'string' ? stack : detailText;
  const line = /(?:fieldops-driver-smoke\.spec\.ts|(?:smoke|fixture)\.e2e\.js):(\d+):\d+/.exec(source)?.[1];
  const details = { ...checkpoint, line, code: typeof code === 'string' && sqlCode.test(code) ? code : undefined };
  if (matcherResult) {
    const matcher = /^to(?:Be|BeVisible|BeEnabled|BeGreaterThanOrEqual|ContainEqual|ContainText|Equal|HaveCount|HaveText|Match|MatchObject)$/
      .test(matcherResult.name ?? '') ? matcherResult.name : 'expect';
    return { ...details, kind: 'assertion', matcher, expected: assertionValue(matcherResult.expected, drivers),
      received: assertionValue(matcherResult.actual, drivers) };
  }
  const timeout = /(\d+(?:\.\d+)?)sec timeout expired/.exec(detailText);
  if (timeout || name === 'TimeoutError') {
    return { ...details, kind: 'timeout', ...(timeout && { timeoutSeconds: Number(timeout[1]) }) };
  }
  const duplicate = /matches (\d+) views in the hierarchy/.exec(detailText);
  if (duplicate) return { ...details, kind: 'assertion', expected: 1, received: Number(duplicate[1]) };
  return { ...details, kind: 'error' };
}

function recordCase(directory, project, name, result, blockedBy, diagnostics, role = 'driver') {
  const commit = process.env.GITHUB_SHA || '';
  const prHead = process.env.FIELDOPS_PR_HEAD || commit;
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.match(prHead, /^[a-f0-9]{40}$/);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, project + '-' + name + '.json'),
    JSON.stringify({ commit, prHead, project, role, case: name, result, blockedBy, diagnostics }) + '\n');
  console.log('FIELDOPS_CASE ' + project + ' ' + name + ' ' + result);
}

module.exports = { assertionValue, failureEvidence, opaqueId, policyScopes, proofMethods, proofRefusal, recordCase, sqlCode };
