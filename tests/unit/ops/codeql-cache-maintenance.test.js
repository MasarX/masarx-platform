const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { hostedImageCacheInventory } = require('../../../scripts/ci-hosted/backend.cjs');
const { imageCacheKey } = require('../../../scripts/ci-hosted/images.cjs');
const database = require('../../../config/ci/hosted-supabase-images.json').find(pin => pin.role === 'database');
const edge = require('../../../config/ci/hosted-integration-images.json').find(pin => pin.role === 'edge-runtime');

const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
const { on, jobs } = parse(readFileSync(workflow, 'utf8'));

test('cache prune runs after analysis on every main push and on the schedule', () => {
  expect(on.push.branches).toEqual(['main']);
  expect(jobs['cache-maintenance'].needs).toBe('analyze');
  expect(jobs['cache-maintenance'].if).toBe(
    "always() && (github.event_name == 'schedule' || github.event_name == 'push')",
  );
  expect(jobs['cache-maintenance'].steps.find(step => step.uses?.startsWith('actions/checkout@')).with)
    .toEqual({ ref: 'refs/heads/main', 'persist-credentials': false });
});

test('JavaScript overlays use the same checkout, queries and SARIF category as full scans', () => {
  const { steps } = jobs.analyze;
  expect(steps.find(step => step.uses?.startsWith('actions/checkout@')).with)
    .toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(steps.find(step => step.uses?.startsWith('github/codeql-action/init@')).with)
    .toEqual({ languages: '${{ matrix.language }}', 'build-mode': 'none' });
  expect(steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@')).with)
    .toEqual({ category: '/language:${{ matrix.language }}' });
});

const mainCache = (id, key, createdDay, size = 2_000_000_000) => ({
  id, key, ref: 'refs/heads/main',
  created_at: `2026-01-0${createdDay}T00:00:00Z`,
  last_accessed_at: `2026-02-${String(id).padStart(2, '0')}T00:00:00Z`,
  size_in_bytes: size,
});

const overlayCache = (language, version, id, day) => mainCache(id,
    `codeql-overlay-base-database-1-${'e'.repeat(16)}-${language}-${version}-${'a'.repeat(40)}-${id}-1`,
  day, 100_000_000);

function prune(caches, inventory, mainMoved = false) {
  const { run } = jobs['cache-maintenance'].steps.find(step => step.name === 'Prune oldest caches');
  const [, script] = run.match(/^python3 -I - <<'PY'\n([\s\S]+)\nPY\n?$/);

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
  return JSON.parse(output.trim().split('\n').at(-1));
}

test('cache prune keeps only the newest main JavaScript base below the byte cap', () => {
  const caches = [
    overlayCache('javascript', '2.27.5', 1, 1),
    overlayCache('javascript', '2.27.6', 2, 2),
    overlayCache('javascript', '2.27.6', 3, 2),
    { ...overlayCache('javascript', '2.27.6', 4, 3), ref: 'refs/pull/5/merge' },
    overlayCache('actions_javascript', '2.27.6', 5, 3),
  ];
  expect(prune(caches, hostedImageCacheInventory())).toEqual({
    status: 0,
    deleted: ['repos/example/cache-test/actions/caches/1', 'repos/example/cache-test/actions/caches/2'],
  });
});

test.each([
  { name: 'normally rotated image', activeCreatedDay: 2, oldCreatedDay: 1, mainMoved: false },
  { name: 'rollback to an older image', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: false },
  { name: 'main moves before the image deletion', activeCreatedDay: 1, oldCreatedDay: 2, mainMoved: true },
])('scheduled cache prune protects pinned main caches above the target: $name', ({ activeCreatedDay, oldCreatedDay, mainMoved }) => {
  const trap = (version, language, shaChar) => `codeql-trap-1-${version}-${language}-${shaChar.repeat(40)}`;
  const inventory = hostedImageCacheInventory();
  const active = imageCacheKey(database);
  const superseded = imageCacheKey({ ...database, digest: 'sha256:' + 'b'.repeat(64) });
  expect(inventory.keys).toContain(active);
  expect(inventory.keys).not.toContain(superseded);
  const caches = [
    mainCache(1, trap('2.27.6', 'javascript', 'c'), 3),
    mainCache(2, trap('2.27.6', 'javascript', 'a'), 1),
    mainCache(3, trap('2.27.6', 'javascript', 'b'), 2),
    mainCache(4, trap('2.27.5', 'javascript', 'd'), 1),
    mainCache(5, trap('2.27.6', 'actions', 'e'), 1),
    mainCache(6, `unfamiliar-main-${'a'.repeat(40)}`, 1),
    mainCache(7, `unfamiliar-main-${'b'.repeat(40)}`, 2),
    mainCache(8, 'codeql-trap-1-2.27.6-javascript-manual', 1),
    mainCache(9, 'codeql-trap-1-2.27.6-javascript-', 1),
    mainCache(10, active, activeCreatedDay),
    mainCache(11, superseded, oldCreatedDay),
    mainCache(12, imageCacheKey(edge), 1),
    overlayCache('javascript', '2.27.6', 13, 2),
  ];

  expect(prune(caches, inventory, mainMoved)).toEqual({
    status: mainMoved ? 1 : 0,
    deleted: [
      'repos/example/cache-test/actions/caches/2',
      'repos/example/cache-test/actions/caches/3',
      ...(mainMoved ? [] : ['repos/example/cache-test/actions/caches/11']),
    ],
  });
});
