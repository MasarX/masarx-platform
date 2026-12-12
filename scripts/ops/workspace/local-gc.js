#!/usr/bin/env node
const { spawnSync } = require('child_process');
const { computeWorkspaceId } = require('./id');
const { resolveWorkspaceProjectId } = require('./local-config');

function stopWorkspaceStack() {
  // Resolve the worktree's project directly so CLI config or ambient env cannot retarget deletion.
  const projectId = resolveWorkspaceProjectId(computeWorkspaceId());
  const args = ['--yes', 'supabase@2', 'stop', '--project-id', projectId, '--no-backup'];
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/c', 'npx', ...args], { stdio: 'inherit' })
    : spawnSync('npx', args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Supabase stop failed for ${projectId}: ${result.signal || result.status}`);
  }
}

if (require.main === module) stopWorkspaceStack();

module.exports = { stopWorkspaceStack };
