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

test.each([
  { name: 'normally rotated image', activeCreatedDay: 2, oldCreatedDay: 1, mainMoved: false },
  { name: 'rollback to an older image', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: false },
  { name: 'main moves before the image deletion', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: true },
])('scheduled cache prune protects pinned and newest-family main caches above the target: $name', ({ activeCreatedDay, oldCreatedDay, mainMoved }) => {
  const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
  const { jobs } = parse(readFileSync(workflow, 'utf8'));
  const { run } = jobs['cache-maintenance'].steps.find(step => step.name === 'Prune oldest caches');
  const [, script] = run.match(/^python3 -I - <<'PY'\n([\s\S]+)\nPY\n?$/);

  const cache = (id, key, createdDay) => ({
    id, key, ref: 'refs/heads/main',
    created_at: `2026-01-0${createdDay}T00:00:00Z`,
    last_accessed_at: `2026-02-${String(id).padStart(2, '0')}T00:00:00Z`,
    size_in_bytes: 2_000_000_000,
  });
  const trap = (version, language, shaChar) => `codeql-trap-1-${version}-${language}-${shaChar.repeat(40)}`;
  const inventory = hostedImageCacheInventory();
  const active = imageCacheKey(database);
  const superseded = imageCacheKey({ ...database, digest: 'sha256:' + 'b'.repeat(64) });
  expect(inventory.keys).toContain(active);
  expect(inventory.keys).not.toContain(superseded);
  // Every Android SDK archive key that the Detox workflow on main restores, resolved from its pinned env.
  const detox = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/fieldops-android-detox.yml'), 'utf8'));
  const sdkKeys = [...new Set(Object.values(detox.jobs).flatMap(job => job.steps)
    .map(step => step.with?.key).filter(key => key?.startsWith('fieldops-sdk-v1-'))
    .map(key => key.replace('${{ runner.os }}-${{ runner.arch }}-', 'Linux-X64-')
      .replace(/\$\{\{ env\.([A-Z0-9_]+) \}\}/, (_, name) => detox.env[name])))];
  expect(sdkKeys).toHaveLength(6);
  for (const key of sdkKeys) expect(key).toMatch(/^fieldops-sdk-v1-Linux-X64-[0-9a-f]{40}$/);
  const caches = [
    cache(1, trap('2.27.6', 'javascript', 'c'), 3),
    cache(2, trap('2.27.6', 'javascript', 'a'), 1),
    cache(3, trap('2.27.6', 'javascript', 'b'), 2),
    cache(4, trap('2.27.5', 'javascript', 'd'), 1),
    cache(5, trap('2.27.6', 'actions', 'e'), 1),
    cache(6, `unfamiliar-main-${'a'.repeat(40)}`, 1),
    cache(7, `unfamiliar-main-${'b'.repeat(40)}`, 2),
    cache(8, 'codeql-trap-1-2.27.6-javascript-manual', 1),
    cache(9, 'codeql-trap-1-2.27.6-javascript-', 1),
    cache(10, active, activeCreatedDay),
    cache(11, superseded, oldCreatedDay),
    cache(12, imageCacheKey(edge), 1),
    cache(13, "fieldops-gradle-v1-Linux-X64-" + "a".repeat(64), 1),
    cache(14, "fieldops-gradle-v1-Linux-X64-" + "b".repeat(64), 2),
    // A superseded SDK pin, the k6 Go modules and an older Chromium are prunable; live pins and the newest stay.
    cache(15, `fieldops-sdk-v1-Linux-X64-${'c'.repeat(40)}`, 3),
    cache(16, moduleCacheKey(), 3),
    cache(17, 'playwright-Linux-X64-1.0.0-chromium', 1),
    cache(18, 'playwright-Linux-X64-1.0.1-chromium', 2),
    ...sdkKeys.map((key, index) => cache(19 + index, key, 1)),
  ];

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
print(json.dumps({'status': status, 'deleted': [call.args[0][-1] for call in delete.call_args_list]}))
`;
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', harness, script], {
    env: { ...process.env, GITHUB_REPOSITORY: 'example/cache-test' },
    input: JSON.stringify({ caches, inventory, mainMoved }),
    encoding: 'utf8',
  });
  expect(JSON.parse(output.trim().split('\n').at(-1))).toEqual({
    status: mainMoved ? 1 : 0,
    // Unfamiliar and malformed main keys (6 to 9) are no longer protected by their exact key.
    deleted: [2, 3, 6, 7, 8, 9, ...(mainMoved ? [] : [11, 13, 15, 16, 17])]
      .map(id => `repos/example/cache-test/actions/caches/${id}`),
  });
});
