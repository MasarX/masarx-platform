const { spawnSync } = require('node:child_process');
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const workspace = resolve(__dirname, '../../../scripts/ops/workspace');
let directory;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'verify-cloud-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function runScript(script, env, args = []) {
  const envFile = join(directory, 'cloud.env');
  writeFileSync(envFile, 'SUPABASE_PROJECT_ID=synthetic\nSUPABASE_URL=https://project.example.invalid\n');
  return spawnSync(process.execPath, [...args, join(workspace, script)], {
    cwd: directory, encoding: 'utf8', timeout: 9_000,
    env: { PATH: process.env.PATH, ENV_FILE: envFile, ...env },
  });
}

test.each([
  ['the exact schema refusal', 406, { code: 'PGRST106', message: 'Invalid schema: graphql_public' }, 0],
  ['an enabled endpoint', 200, { data: {} }, 1],
  ['a server error', 503, { code: 'PGRST002' }, 1],
])('the hardener process exits correctly on %s', (_case, status, body, exitCode) => {
  // The preload replaces the network, so this checks the command and not only the probe function.
  const preload = join(directory, 'fetch.cjs');
  writeFileSync(preload, `
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    globalThis.fetch = async url => {
      if (String(url).endsWith('/graphql/v1')) return reply(${status}, ${JSON.stringify(body)});
      if (String(url).includes('/rest/v1/')) return reply(406, { code: 'PGRST106' });
      return reply(200, { db_schema: 'api', db_extra_search_path: 'extensions' });
    };
  `);
  const result = runScript('harden-data-api.js', {
    SUPABASE_ACCESS_TOKEN: 'synthetic', SUPABASE_ANON_KEY: 'synthetic',
  }, ['--require', preload]);
  expect(result.status).toBe(exitCode);
  expect(result.stdout.includes('[harden-data-api] OK.')).toBe(exitCode === 0);
  if (exitCode) expect(result.stderr).toContain(`status=${status}`);
});

test.each([
  ['stops before any suite if the hardener fails', '1', 1],
  ['requires the Edge smoke after the hardener passes', '0', 0],
])('cloud verification %s', (_case, hardenerExit, exitCode) => {
  const calls = join(directory, 'calls');
  for (const [name, script] of [
    ['node', 'echo "node $1" >> "$CALLS"\ncase "$1" in *harden-data-api.js) exit "$HARDENER_EXIT" ;; esac\n'],
    ['npm', 'echo "npm $2 smoke-required=${EDGE_SMOKE_REQUIRED:-0}" >> "$CALLS"\n'],
  ]) {
    writeFileSync(join(directory, name), `#!/bin/sh\n${script}`);
    chmodSync(join(directory, name), 0o755);
  }
  const result = runScript('verify-cloud.js', {
    PATH: `${directory}:${process.env.PATH}`, CALLS: calls, HARDENER_EXIT: hardenerExit,
  });
  expect(result.status).toBe(exitCode);
  expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
    'node scripts/ops/assert-cloud-env.js',
    'node scripts/ops/workspace/harden-data-api.js',
    ...(exitCode ? [] : [
      'npm test:pgtap smoke-required=0', 'npm test:integration smoke-required=0', 'npm test:edge-smoke smoke-required=1',
    ]),
  ]);
  expect(existsSync(join(directory, 'tmp'))).toBe(exitCode === 0);
});
