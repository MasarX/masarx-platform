const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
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
const maintenance = () => parse(readFileSync(resolve(repoRoot, '.github/workflows/codeql.yml'), 'utf8'))
  .jobs['cache-maintenance'];
const pruneScript = () => {
  const { run } = maintenance().steps.find(step => step.name === 'Prune oldest caches');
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
        return json.dumps(fixture['pins'])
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
  const temp = mkdtempSync(join(tmpdir(), 'cache-prune-'));
  try {
    const githubOutput = join(temp, 'github-output');
    writeFileSync(githubOutput, '');
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', harness, pruneScript()], {
      // The script reads the Detox workflow's SDK pins relative to the checkout.
      cwd: repoRoot,
      env: { ...process.env, GITHUB_REPOSITORY: 'example/cache-test', GITHUB_OUTPUT: githubOutput },
      input: JSON.stringify({ caches, pins: { images: hostedImageCacheInventory(), k6: moduleCacheKey() }, mainMoved }),
      encoding: 'utf8',
    });
    const lines = output.trim().split('\n');
    return { ...JSON.parse(lines.at(-1)), log: lines.slice(0, -1), githubOutput: readFileSync(githubOutput, 'utf8') };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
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
// Obsolete caches in least-recently-used order; every other entry in the fixture is live and protected.
const prunable = [2, 3, 6, 7, 8, 9, 11, 13, 15, 16, 17, 28];

function mainCaches({ activeCreatedDay = 1, oldCreatedDay = 2, size }) {
  // Access order follows the ID unless a case sets it, so the least recently used entry goes first.
  const cache = (id, key, createdDay, accessedMinute = id) => ({
    id, key, ref: 'refs/heads/main',
    created_at: `2026-01-0${createdDay}T00:00:00Z`,
    last_accessed_at: `2026-02-01T00:${String(accessedMinute).padStart(2, '0')}:00Z`,
  });
  return [
    // The newest TRAP save is the one CodeQL restores and the most recently used.
    cache(1, trap('2.27.6', 'javascript', 'c'), 3, 50),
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
    // Superseded SDK and k6 pins and an older Chromium are obsolete.
    cache(15, `fieldops-sdk-v1-Linux-X64-${'c'.repeat(40)}`, 3),
    cache(16, `k6-go-modules-${'d'.repeat(64)}`, 3),
    cache(17, 'playwright-Linux-X64-1.0.0-chromium', 1),
    cache(18, 'playwright-Linux-X64-1.0.1-chromium', 2),
    ...pinnedSdkKeys().map((key, index) => cache(19 + index, key, 1)),
    // The current k6 key is live even when it is the least recently used entry.
    cache(25, moduleCacheKey(), 1, 1),
    // After a rollback, main restores an older Deno key: it is the most recently used, so it stays.
    cache(26, 'deno-Linux-X64-' + 'a'.repeat(64), 1, 55),
    cache(27, 'deno-Linux-X64-' + 'b'.repeat(64), 3),
    cache(28, 'deno-Linux-X64-' + 'c'.repeat(64), 2),
  ].map(entry => ({ ...entry, size_in_bytes: size(entry.id) }));
}

test('the prune fixture uses the live pins on main', () => {
  const inventory = hostedImageCacheInventory();
  expect(inventory.keys).toContain(imageCacheKey(database));
  expect(inventory.keys).not.toContain(superseded);
  expect(pinnedSdkKeys()).toHaveLength(6);
  for (const key of pinnedSdkKeys()) expect(key).toMatch(/^fieldops-sdk-v1-Linux-X64-[0-9a-f]{40}$/);
  expect(moduleCacheKey()).toMatch(/^k6-go-modules-[0-9a-f]{64}$/);
  // Delivery decision on #2156: an 8 GB cap stays under GitHub's 10 GB repository default.
  expect(pruneCap()).toBe(8_000_000_000);
  // A live-only overflow fails the job loudly, while transient prune errors stay non-blocking.
  const steps = maintenance().steps;
  const prune = steps.find(step => step.name === 'Prune oldest caches');
  expect(prune).toMatchObject({ id: 'prune', 'continue-on-error': true });
  expect(steps.at(-1)).toEqual({
    name: 'Fail when live caches alone exceed the cap',
    if: "steps.prune.outputs.overflow == 'true'",
    run: expect.stringMatching(/::error::[\s\S]*\nexit 1\n$/),
  });
});

test.each([
  { name: 'normally rotated image', activeCreatedDay: 2, oldCreatedDay: 1, mainMoved: false },
  { name: 'rollback to an older image', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: false },
  { name: 'main moves before the image deletion', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: true },
])('cache prune deletes only obsolete caches, least recently used first: $name', ({ activeCreatedDay, oldCreatedDay, mainMoved }) => {
  const cap = pruneCap();
  // Live entries fit under the cap, and only removing the last obsolete entry brings usage below it.
  const caches = mainCaches({
    activeCreatedDay, oldCreatedDay, size: id => prunable.includes(id) ? cap / 2 : cap / 20,
  });
  expect(caches.length - prunable.length).toBe(16);
  const { status, deleted, githubOutput } = runPrune({ caches, mainMoved });
  expect({ status, deleted, githubOutput }).toEqual({
    status: mainMoved ? 1 : 0,
    // The pinned-prefix check stops before the superseded image (11) when main has moved.
    deleted: mainMoved ? [2, 3, 6, 7, 8, 9] : prunable,
    githubOutput: '',
  });
});

test('cache prune deletes every obsolete cache, keeps live ones and flags the overflow when live caches reach the cap', () => {
  const cap = pruneCap();
  const sizes = { 1: cap / 8, 10: cap / 4 };
  for (const [index] of pinnedSdkKeys().entries()) sizes[19 + index] = cap / 8;
  const caches = mainCaches({ size: id => sizes[id] ?? 1_000_000 });
  const liveTotal = caches.filter(entry => !prunable.includes(entry.id))
    .reduce((total, entry) => total + entry.size_in_bytes, 0);
  expect(liveTotal).toBeGreaterThanOrEqual(cap);

  const { status, deleted, log, githubOutput } = runPrune({ caches });
  expect({ status, deleted, githubOutput }).toEqual({ status: 0, deleted: prunable, githubOutput: 'overflow=true\n' });
  expect(log.at(-1)).toBe(`::error::Live caches use ${liveTotal} bytes after every obsolete entry was deleted, `
    + `at or above the ${cap}-byte cap. Largest live families: `
    + `fieldops-sdk-v1- ${6 * cap / 8} bytes, hosted-pgtap-image- ${cap / 4 + 1_000_000} bytes, `
    + `codeql-trap-1-2.27.6-javascript- ${cap / 8} bytes, deno- 2000000 bytes, `
    + 'codeql-trap-1-2.27.5-javascript- 1000000 bytes');
});
