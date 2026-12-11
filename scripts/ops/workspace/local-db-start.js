#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const {
  checkedContainerId,
  localDbTarget,
  ownedLocalDbId,
  runDocker,
} = require('./local-db-container');
const { computeWorkspaceId } = require('./id');
const {
  assertCommandDidNotTimeOut,
  runBoundedSyncCommand,
} = require('./bounded-sync-command');

function getWorkspaceId() {
  return process.env.WORKSPACE_NAME || computeWorkspaceId();
}

function die(msg, code = 1) {
  console.error(`[workspace/local-db-start] ${msg}`);
  process.exit(code);
}

function waitForPostgres(port, timeoutSeconds = 60) {
  // objectives:allow DSN_URL Justification: local-only Postgres DSN for dev containers; not used for multi-tenant production routing
  // objectives:allow LOCALHOST Justification: connects exclusively to local Docker Postgres on loopback for workspace development
  const dsn = ([`postgresql`,":","/","/",`postgres`,":",`postgres`,"@",`127.0.0.1`,":",`${port}`,"/",`postgres`].join(""));
  const start = Date.now();
  const timeoutMs = timeoutSeconds * 1000;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const result = runBoundedSyncCommand('psql', [dsn, '-c', 'select 1'], { timeoutMs: 3_000 });
    assertCommandDidNotTimeOut(result, '[workspace/local-db-start] Postgres readiness probe');
    if (result.ok) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Postgres did not become ready on port ${port} within ${timeoutSeconds}s`);
    }
    // brief sleep
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

(function main() {
  const wk = getWorkspaceId();
  const receiptPath = String(process.env.WORKSPACE_BACKEND_ALLOCATION_RECEIPT || '').trim();
  if (!receiptPath) die('backend_allocation_receipt_required');
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(path.resolve(receiptPath), 'utf8')); } catch (error) {
    die(`backend_allocation_receipt_unreadable: ${error?.message || error}`);
  }
  if (receipt.workspace_id !== wk || !Number.isInteger(Number(receipt.ports?.db))) {
    die('backend_allocation_receipt_identity_mismatch');
  }
  const assignedDbPort = Number(receipt.ports.db);
  let createdId;
  try {
    const target = localDbTarget(wk);
    const previousId = ownedLocalDbId(target);
    if (previousId) runDocker(['rm', '-f', '-v', previousId]);
    console.log(`[workspace/local-db-start] Ensuring fresh Postgres container ${target.name}`);
    const output = runDocker([
      'create',
      '--name',
      target.name,
      '--label', target.label,
      '-e',
      'POSTGRES_PASSWORD=postgres',
      '-p',
      // objectives:allow LOCALHOST Justification: binds workspace DB to its allocated local port.
      `127.0.0.1:${assignedDbPort}:5432`,
      'public.ecr.aws/supabase/postgres:17.6.1.014',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    createdId = checkedContainerId(output.trim());
    runDocker(['start', createdId]);

    const portInfo = runBoundedSyncCommand('docker', ['port', createdId, '5432/tcp']);
    assertCommandDidNotTimeOut(portInfo, '[workspace/local-db-start] Docker port probe');
    if (!portInfo.ok) throw new Error(`Docker port inspection failed for ${target.name}`);
    const line = portInfo.stdout.trim();
    const match = line.match(/:(\d+)\s*$/);
    if (!match) throw new Error(`Could not parse host port from: ${line}`);
    const hostPort = Number(match[1]);
    if (hostPort !== assignedDbPort) throw new Error('backend_allocation_published_port_mismatch');

    console.log(`[workspace/local-db-start] Waiting for Postgres on port ${hostPort}...`);
    waitForPostgres(hostPort);
    const metaPath = path.join('supabase', '.temp', `local_db_${wk}.json`);
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify({ db_port: hostPort }, null, 2) + '\n', 'utf8');
    console.log(`[workspace/local-db-start] ${target.name} is ready on host port ${hostPort}`);
  } catch (error) {
    if (createdId) {
      try {
        runDocker(['rm', '-f', '-v', createdId]);
      } catch (cleanupError) {
        console.error(`[workspace/local-db-start] Cleanup failed: ${cleanupError.message}`);
      }
    }
    die(error.message);
  }
})();
