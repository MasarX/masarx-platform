const { spawnSync } = require('child_process');
const { resolveWorkspaceRuntimeIdentity } = require('./local-config');
const { assertCommandDidNotTimeOut, runBoundedSyncCommand } = require('./bounded-sync-command');

const CONTAINER_ID = /^[a-f0-9]{64}$/;

function localDbTarget(workspaceId) {
  const identity = resolveWorkspaceRuntimeIdentity(workspaceId);
  return {
    name: `masarx_db_${identity.project_id}`,
    label: `io.masarx.workspace.local-db=${identity.owner_id}`,
  };
}

function ownedLocalDbId({ name, label }) {
  const result = runBoundedSyncCommand('docker', [
    'ps', '--all', '--no-trunc', '--filter', `label=${label}`, '--format', '{{.ID}} {{.Names}}',
  ]);
  assertCommandDidNotTimeOut(result, '[workspace/local-db] Docker ownership probe');
  if (!result.ok) throw new Error('Could not list database containers for this workspace');

  const [id] = result.stdout.split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .find(([, containerName]) => containerName === name) || [];
  return id === undefined ? null : checkedContainerId(id);
}

function checkedContainerId(id) {
  if (!CONTAINER_ID.test(id)) throw new Error('Docker did not return a full database container ID');
  return id;
}

function runDocker(args, options = {}) {
  const result = spawnSync('docker', args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.signal || result.status}`);
  return result.stdout;
}

module.exports = { checkedContainerId, localDbTarget, ownedLocalDbId, runDocker };
