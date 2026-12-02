const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');

test('cache prune runs after analysis on every main push and on the schedule', () => {
  const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
  const { on, jobs } = parse(readFileSync(workflow, 'utf8'));
  expect(on.push.branches).toEqual(['main']);
  expect(jobs['cache-maintenance'].needs).toBe('analyze');
  expect(jobs['cache-maintenance'].if).toBe(
    "always() && (github.event_name == 'schedule' || github.event_name == 'push')",
  );
});

test('scheduled cache prune deletes only superseded main TRAP and pgTAP image caches above the target', () => {
  const workflow = resolve(__dirname, '../../../.github/workflows/codeql.yml');
  const { jobs } = parse(readFileSync(workflow, 'utf8'));
  const [{ run }] = jobs['cache-maintenance'].steps;
  const [, script] = run.match(/^python3 -I - <<'PY'\n([\s\S]+)\nPY\n?$/);

  const cache = (id, key, createdDay) => ({
    id, key, ref: 'refs/heads/main',
    created_at: `2026-01-0${createdDay}T00:00:00Z`,
    last_accessed_at: `2026-02-${String(id).padStart(2, '0')}T00:00:00Z`,
    size_in_bytes: 2_000_000_000,
  });
  const trap = (version, language, shaChar) => `codeql-trap-1-${version}-${language}-${shaChar.repeat(40)}`;
  const image = (role, hash) => `hosted-pgtap-image-v1-linux-amd64-${role}-sha256-${hash.repeat(64)}`;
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
    cache(10, image('database', 'a'), 2),
    cache(11, image('database', 'b'), 1),
    cache(12, image('edge-runtime', 'c'), 1),
  ];

  const harness = `
import json
import sys
from unittest.mock import patch

with patch('subprocess.check_output', return_value=sys.stdin.read()), patch('subprocess.run') as delete:
    exec(sys.argv[1])
print(json.dumps([call.args[0][-1] for call in delete.call_args_list]))
`;
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', harness, script], {
    env: { ...process.env, GITHUB_REPOSITORY: 'example/cache-test' },
    input: JSON.stringify([{ total_count: caches.length, actions_caches: caches }]),
    encoding: 'utf8',
  });
  expect(JSON.parse(output.trim().split('\n').at(-1))).toEqual([
    'repos/example/cache-test/actions/caches/2',
    'repos/example/cache-test/actions/caches/3',
    'repos/example/cache-test/actions/caches/11',
  ]);
});
