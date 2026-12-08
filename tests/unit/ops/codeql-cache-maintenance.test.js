const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { hostedImageCacheInventory } = require('../../../scripts/ci-hosted/backend.cjs');
const { imageCacheKey } = require('../../../scripts/ci-hosted/images.cjs');
const { moduleCacheKey } = require('../../../scripts/ci-hosted/load-performance.cjs');
const database = require('../../../config/ci/hosted-supabase-images.json').find(pin => pin.role === 'database');
const edge = require('../../../config/ci/hosted-integration-images.json').find(pin => pin.role === 'edge-runtime');

test('CodeQL analysis uses the measured limit for its slowest language', () => {
  const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
  const { jobs } = parse(readFileSync(workflow, 'utf8'));
  const { codeql } = require('../../../.github/ci-timings.json');
  expect(codeql.run_ids).toHaveLength(codeql.runs);
  expect(codeql.run_ids[0]).toBe(codeql.first_run);
  expect(codeql.run_ids.at(-1)).toBe(codeql.last_run);
  expect(codeql.run_ids).toEqual([...new Set(codeql.run_ids)].sort((a, b) => a - b));
  expect(jobs.analyze['timeout-minutes']).toBe(Math.ceil(codeql.jobs.analyze.p95_minutes * 1.25));
});

test('cache prune runs after analysis on every main push and on the schedule', () => {
  const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
  const { on, jobs } = parse(readFileSync(workflow, 'utf8'));
  expect(on.push.branches).toEqual(['main']);
  expect(jobs['cache-maintenance'].needs).toBe('analyze');
  expect(jobs['cache-maintenance'].if).toBe(
    "always() && github.workflow == 'CodeQL' && (github.event_name == 'schedule' || github.event_name == 'push')",
  );
  expect(jobs['cache-maintenance'].steps.find(step => step.uses?.startsWith('actions/checkout@')).with)
    .toEqual({ ref: 'refs/heads/main', 'persist-credentials': false });
});

const repoRoot = resolve(__dirname, '../../..');
const pruneScript = () => {
  const { jobs } = parse(readFileSync(resolve(repoRoot, '.github/workflows/codeql.yml'), 'utf8'));
  const { run } = jobs['cache-maintenance'].steps.find(step => step.name === 'Prune oldest caches');
  const [, script] = run.match(/^python3 -I - <<'PY'\n([\s\S]+)\nPY\n?$/);
  return script;
};
const pruneCap = () => Number(pruneScript().match(/^cap = ([0-9_]+)$/m)[1].replaceAll('_', ''));

// Runs the prune script against a synthetic cache list with every GitHub call mocked.
function runPrune({ caches, mainMoved = false }) {
  const harness = `
import json
import sys
from unittest.mock import patch

fixture = json.load(sys.stdin)

def read(args, **_kwargs):
    if args == ['git', 'rev-parse', 'HEAD']:
        return 'a' * 40
    if args[0] == 'node':
        return json.dumps(fixture['inventory'])
    if '/git/ref/heads/main' in args[2]:
        return ('b' if fixture['mainMoved'] else 'a') * 40
    return json.dumps([{'total_count': len(fixture['caches']), 'actions_caches': fixture['caches']}])

status = 0
with patch('subprocess.check_output', side_effect=read), patch('subprocess.run') as delete:
    try:
        exec(sys.argv[1])
    except SystemExit as error:
        status = error.code
print(json.dumps({'status': status, 'deleted': [int(call.args[0][-1].rsplit('/', 1)[1]) for call in delete.call_args_list]}))
`;
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', harness, pruneScript()], {
    // The script reads the Detox workflow's SDK pins relative to the checkout.
    cwd: repoRoot,
    env: { ...process.env, GITHUB_REPOSITORY: 'example/cache-test' },
    input: JSON.stringify({ caches, inventory: hostedImageCacheInventory(), mainMoved }),
    encoding: 'utf8',
  });
  const lines = output.trim().split('\n');
  return { ...JSON.parse(lines.at(-1)), log: lines.slice(0, -1) };
}

// Every Android SDK archive key that the Detox workflow on main restores, resolved from its pinned env.
function pinnedSdkKeys() {
  const detox = parse(readFileSync(resolve(repoRoot, '.github/workflows/fieldops-android-detox.yml'), 'utf8'));
  return [...new Set(Object.values(detox.jobs).flatMap(job => job.steps)
    .map(step => step.with?.key).filter(key => key?.startsWith('fieldops-sdk-v1-'))
    .map(key => key.replace('${{ runner.os }}-${{ runner.arch }}-', 'Linux-X64-')
      .replace(/\$\{\{ env\.([A-Z0-9_]+) \}\}/, (_, name) => detox.env[name])))];
}

const trap = (version, language, shaChar) => `codeql-trap-1-${version}-${language}-${shaChar.repeat(40)}`;
const superseded = imageCacheKey({ ...database, digest: 'sha256:' + 'b'.repeat(64) });
// Main caches the prune may delete; every other entry in the fixture is protected.
const prunable = [2, 3, 6, 7, 8, 9, 11, 13, 15, 16, 17];

function mainCaches({ activeCreatedDay = 1, oldCreatedDay = 2, size }) {
  const cache = (id, key, createdDay) => ({
    id, key, ref: 'refs/heads/main',
    created_at: `2026-01-0${createdDay}T00:00:00Z`,
    last_accessed_at: `2026-02-${String(id).padStart(2, '0')}T00:00:00Z`,
  });
  return [
    cache(1, trap('2.27.6', 'javascript', 'c'), 3),
    cache(2, trap('2.27.6', 'javascript', 'a'), 1),
    cache(3, trap('2.27.6', 'javascript', 'b'), 2),
    cache(4, trap('2.27.5', 'javascript', 'd'), 1),
    cache(5, trap('2.27.6', 'actions', 'e'), 1),
    // Unfamiliar and malformed main keys are not protected by their exact key.
    cache(6, `unfamiliar-main-${'a'.repeat(40)}`, 1),
    cache(7, `unfamiliar-main-${'b'.repeat(40)}`, 2),
    cache(8, 'codeql-trap-1-2.27.6-javascript-manual', 1),
    cache(9, 'codeql-trap-1-2.27.6-javascript-', 1),
    cache(10, imageCacheKey(database), activeCreatedDay),
    cache(11, superseded, oldCreatedDay),
    cache(12, imageCacheKey(edge), 1),
    cache(13, 'fieldops-gradle-v1-Linux-X64-' + 'a'.repeat(64), 1),
    cache(14, 'fieldops-gradle-v1-Linux-X64-' + 'b'.repeat(64), 2),
    // A superseded SDK pin, the k6 Go modules and an older Chromium are prunable; live pins and the newest stay.
    cache(15, `fieldops-sdk-v1-Linux-X64-${'c'.repeat(40)}`, 3),
    cache(16, moduleCacheKey(), 3),
    cache(17, 'playwright-Linux-X64-1.0.0-chromium', 1),
    cache(18, 'playwright-Linux-X64-1.0.1-chromium', 2),
    ...pinnedSdkKeys().map((key, index) => cache(19 + index, key, 1)),
  ].map(entry => ({ ...entry, size_in_bytes: size(entry.id) }));
}

test('the prune fixture uses the live pins on main', () => {
  const inventory = hostedImageCacheInventory();
  expect(inventory.keys).toContain(imageCacheKey(database));
  expect(inventory.keys).not.toContain(superseded);
  expect(pinnedSdkKeys()).toHaveLength(6);
  for (const key of pinnedSdkKeys()) expect(key).toMatch(/^fieldops-sdk-v1-Linux-X64-[0-9a-f]{40}$/);
  // Delivery decision on #2156: an 8 GB cap stays under GitHub's 10 GB repository default.
  expect(pruneCap()).toBe(8_000_000_000);
});

test.each([
  { name: 'normally rotated image', activeCreatedDay: 2, oldCreatedDay: 1, mainMoved: false },
  { name: 'rollback to an older image', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: false },
  { name: 'main moves before the image deletion', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: true },
])('scheduled cache prune protects pinned and newest-family main caches above the target: $name', ({ activeCreatedDay, oldCreatedDay, mainMoved }) => {
  const cap = pruneCap();
  // Protected entries fit under the cap, and only removing the last prunable entry brings usage below it.
  const caches = mainCaches({
    activeCreatedDay, oldCreatedDay, size: id => prunable.includes(id) ? cap / 2 : cap / 20,
  });
  expect(caches.length - prunable.length).toBe(13);
  const { status, deleted } = runPrune({ caches, mainMoved });
  expect({ status, deleted }).toEqual({
    status: mainMoved ? 1 : 0,
    // The pinned-prefix check stops before the superseded image (11) when main has moved.
    deleted: mainMoved ? [2, 3, 6, 7, 8, 9] : prunable,
  });
});

test('cache prune deletes nothing and names the largest families when protected caches alone reach the cap', () => {
  const cap = pruneCap();
  const sdk = pinnedSdkKeys();
  const sizes = { 10: cap / 4, 1: cap / 8 };
  for (const [index] of sdk.entries()) sizes[19 + index] = cap / 8;
  const caches = mainCaches({ size: id => sizes[id] ?? 1_000_000 });
  const protectedTotal = caches.filter(entry => !prunable.includes(entry.id))
    .reduce((total, entry) => total + entry.size_in_bytes, 0);
  expect(protectedTotal).toBeGreaterThanOrEqual(cap);

  const { status, deleted, log } = runPrune({ caches });
  expect({ status, deleted }).toEqual({ status: 0, deleted: [] });
  expect(log.at(-1)).toBe(`::warning::Protected caches alone use ${protectedTotal} bytes, at or above the ${cap}-byte cap, `
    + 'so nothing was deleted. Largest protected families: '
    + `fieldops-sdk-v1- ${6 * cap / 8} bytes, hosted-pgtap-image- ${cap / 4 + 1_000_000} bytes, `
    + `codeql-trap-1-2.27.6-javascript- ${cap / 8} bytes, codeql-trap-1-2.27.5-javascript- 1000000 bytes, `
    + 'codeql-trap-1-2.27.6-actions- 1000000 bytes');
});
