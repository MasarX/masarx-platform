const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { functions } = require('../../../config/edge/functions.json');

const root = path.resolve(__dirname, '../../..');
const script = path.join(root, 'scripts/edge/deploy-frozen-edge.cjs');
const projectRef = 'x'.repeat(20);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const entryPath = name => `supabase/functions/${name}/index.ts`;
let temp;
let workdir;
let cli;
let log;
let files;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-frozen-edge-'));
  workdir = path.join(temp, 'frozen ; workdir');
  cli = path.join(temp, 'stub CLI');
  log = path.join(temp, 'calls.jsonl');
  fs.writeFileSync(cli, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o700 });
  files = new Map([
    ['deno.lock', fs.readFileSync(path.join(root, 'deno.lock'))],
    ['supabase/config.toml', 'project_id = "frozen-edge"\n'],
    ...functions.filter(({ enabled }) => enabled).map(({ name }) => [
      entryPath(name), `export const name = ${JSON.stringify(name)};\n`,
    ]),
  ]);
});

afterEach(() => fs.rmSync(temp, { recursive: true }));

function freeze() {
  const sums = [];
  for (const [file, bytes] of files) {
    const destination = path.join(workdir, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
    sums.push(`${sha256(bytes)}  ${file}\n`);
  }
  const manifest = sums.join('');
  fs.writeFileSync(path.join(workdir, 'SHA256SUMS'), manifest);
  return sha256(manifest);
}

function deploy(env, manifestDigest, ...args) {
  return spawnSync(process.execPath, [
    script, '--env', env, '--workdir', workdir, '--manifest-digest', manifestDigest,
    '--project-ref', projectRef, '--supabase-cli', cli, ...args,
  ], { encoding: 'utf8' });
}

test('rejects a self-consistent frozen manifest with a drifted release lock before invoking the CLI', () => {
  files.set('deno.lock', '{}\n');
  const result = deploy('prod', freeze());
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Frozen deno\.lock digest/);
  expect(fs.existsSync(log)).toBe(false);
});

test('rejects a manifest digest mismatch before invoking the CLI', () => {
  freeze();
  const result = deploy('prod', 'f'.repeat(64));
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/SHA256SUMS digest mismatch/);
  expect(fs.existsSync(log)).toBe(false);
});

test.each(['extra', 'missing', 'tampered'])('rejects a frozen workdir with a %s file before invoking the CLI', change => {
  const digest = freeze();
  const entry = path.join(workdir, entryPath('label-renderer'));
  if (change === 'extra') fs.writeFileSync(path.join(workdir, 'extra.ts'), '');
  if (change === 'missing') fs.unlinkSync(entry);
  if (change === 'tampered') fs.appendFileSync(entry, '// tampered');
  const result = deploy('prod', digest);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/manifest verification failed/);
  expect(fs.existsSync(log)).toBe(false);
});

test('staging and production dry runs report the same manifest, entry digests and argument vectors', () => {
  const digest = freeze();
  const staging = deploy('stg', digest, '--dry-run');
  const production = deploy('prod', digest, '--dry-run');
  expect(staging.stderr).toBe('');
  expect(production.stderr).toBe('');
  expect(staging.status).toBe(0);
  expect(production.status).toBe(0);
  const plan = JSON.parse(staging.stdout);
  expect(plan.manifestDigest).toBe(digest);
  expect(JSON.parse(production.stdout)).toEqual({ ...plan, env: 'prod' });
  expect(plan.functions).toHaveLength(functions.filter(({ enabled, environments }) =>
    enabled && (!environments || environments.includes('stg'))).length);
  for (const { entry, name, digest: entryDigest } of plan.functions) {
    expect(entry).toBe(entryPath(name));
    expect(entryDigest).toBe(sha256(files.get(entry)));
  }
  expect(fs.existsSync(log)).toBe(false);
});

test('live upload uses the same argument vectors as dry run and applies the registry JWT flags', () => {
  const digest = freeze();
  const plan = JSON.parse(deploy('prod', digest, '--dry-run').stdout);
  const result = deploy('prod', digest);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const calls = fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  expect(calls).toEqual(plan.functions.map(({ args }) => args));
  expect(calls).toEqual(expect.arrayContaining([
    ['functions', 'deploy', 'api-caller', '--project-ref', projectRef, '--use-api', '--workdir', workdir],
    ['functions', 'deploy', 'webhook-receiver', '--project-ref', projectRef, '--use-api',
      '--workdir', workdir, '--no-verify-jwt'],
  ]));
  expect(calls.map(args => args[2]).sort()).toEqual(functions
    .filter(({ enabled, environments }) => enabled && (!environments || environments.includes('prod')))
    .map(({ name }) => name).sort());
});
