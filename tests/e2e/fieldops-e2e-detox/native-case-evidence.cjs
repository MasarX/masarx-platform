const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { failureEvidence, recordCase } = require('../../../scripts/ci-hosted/fieldops-case-evidence.cjs');
const { fixtureDirectory } = require('../../../scripts/ci-hosted/fieldops-fixture.cjs');

const observedRpcs = new Set([
  'ui_context_v1', 'resolve_mobile_shell_policy', 'ui_navigation_v1', 'resolve_fieldops_tasks_v1',
  'resolve_fieldops_tasks_v2',
  'resolve_fieldops_stop_detail_v1', 'ui_route_run_execution_manifest_v1',
  'register_user_device_v1', 'open_ops_session_v1', 'record_location_ping_v1', 'record_scan_event_v1',
]);

function rpcEvidence(driver, since) {
  if (!driver) return { rpcs: [] };
  let project;
  try {
    project = readFileSync(join(fixtureDirectory(), 'project'), 'utf8');
  } catch {
    return { rpcs: [], rpcCapture: 'unavailable' };
  }
  if (!/^journey-[a-f0-9]{16}$/.test(project)) return { rpcs: [], rpcCapture: 'unavailable' };
  const logs = spawnSync('docker', ['logs', '--since', since, 'supabase_kong_' + project], {
    encoding: 'utf8', timeout: 10000,
  });
  if (logs.status !== 0) return { rpcs: [], rpcCapture: 'unavailable' };
  // Keep only allowlisted RPC names and numeric HTTP outcomes from the fixture gateway.
  const accessLog = /"POST \/rest\/v1\/rpc\/([a-z0-9_]+)(?:\?[^"\s]*)? HTTP\/\d(?:\.\d+)?" ([1-5]\d{2})\b/g;
  const rpcs = [...(logs.stdout + '\n' + logs.stderr).matchAll(accessLog)]
    .filter(([, name]) => observedRpcs.has(name))
    .map(([, name, status]) => ({ name, driver, status: Number(status) }));
  return { rpcs };
}

async function nativeCase(project, name, action, { driver, drivers = [] } = {}) {
  const raw = process.env.FIELDOPS_DETOX_RAW;
  const since = new Date().toISOString();
  const diagnostics = {};
  let capturedRpcs;
  const readRpcs = () => (capturedRpcs ??= rpcEvidence(driver, since));
  let checkpoint = { stage: 'setup' };
  const stage = (name, matcher, testId, theme) => { checkpoint = { stage: name, matcher, testId, theme }; };
  try {
    await action(stage, diagnostics, readRpcs);
  } catch (error) {
    if (raw) recordCase(join(raw, 'case-evidence'), project, name, 'FAIL', undefined, {
      ...diagnostics, ...readRpcs(), failure: failureEvidence(error, drivers, checkpoint),
    });
    throw error;
  }
  if (raw) recordCase(join(raw, 'case-evidence'), project, name, 'PASS', undefined,
    { ...diagnostics, ...readRpcs(), ...checkpoint });
}

module.exports = { nativeCase };
