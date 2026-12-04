'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'checkout-tree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'source');
  mkdirSync(cwd);
  const options = {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_WORKSPACE: cwd, RUNNER_TEMP: root, GITHUB_EVENT_NAME: 'pull_request' },
  };
  const git = (...args) => execFileSync('git', args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, value) => writeFileSync(join(cwd, file), value);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', ['fixture[bot]', 'users.noreply.github.com'].join('@'));
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, 'nested'));
  write('tracked.txt', 'initial\n');
  write('nested/tracked.txt', 'original nested copy\n');
  git('add', '.');
  git('commit', '-qm', 'Initial tree');
  git('switch', '-qc', 'side');
  write('side.txt', 'side\n');
  git('add', 'side.txt');
  git('commit', '-qm', 'Side changes');
  const patch = join(root, 'side.patch');
  writeFileSync(patch, execFileSync('git', ['format-patch', '-1', '--stdout', 'side'], options));
  git('switch', '-q', 'main');
  write('main.txt', 'main\n');
  git('add', 'main.txt');
  git('commit', '-qm', 'Main changes');
  write('tracked.txt', 'stashed\n');
  git('stash', 'push', '-q');

  const script = join(__dirname, 'checkout-tree.sh');
  const child = join(root, 'mutate.sh');
  writeFileSync(child, 'git "$@"\n');
  execFileSync('bash', [script, 'record', '.'], options);

  return {
    git,
    patch,
    child,
    options,
    verify: () => spawnSync('bash', [join(root, 'checkout-tree/guard.sh'), 'verify', '.'], options),
  };
}

test('passes with an unchanged checkout, index and worktree', t => {
  const result = fixture(t).verify();
  assert.equal(result.status, 0, result.stderr);
});

test('rejects a checkout away and back to the recorded commit', t => {
  const { git, verify } = fixture(t);
  git('switch', '-q', 'side');
  git('switch', '-q', 'main');
  const result = verify();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /HEAD or its reflog changed/);
});

test('rejects an index change while worktree files still match HEAD', t => {
  const { git, verify } = fixture(t);
  const blob = git('rev-parse', 'HEAD:main.txt');
  git('update-index', '--cacheinfo', '100644', blob, 'tracked.txt');
  const result = verify();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Tracked files or the index changed/);
});

const launchers = {
  variable: () => ['bash', ['-c', 'tool=git; "$tool" "$@"', 'git-fixture']],
  quoted: () => ['bash', ['-c', '"git" "$@"', 'git-fixture']],
  'Python subprocess': () => ['python3', ['-c', 'import subprocess, sys; subprocess.run(sys.argv[1:], check=True)', 'git']],
  'child script': ({ child }) => ['bash', [child]],
};

const mutations = {
  checkout: () => ['checkout', '-q', 'side'],
  reset: () => ['reset', '--hard', 'side'],
  rebase: () => ['rebase', 'side'],
  'cherry-pick': () => ['cherry-pick', 'side'],
  am: ({ patch }) => ['am', patch],
  'stash pop': () => ['stash', 'pop'],
  'checkout-index': () => ['checkout-index', '--force', '--prefix=nested/', 'tracked.txt'],
};

for (const [operation, args] of Object.entries(mutations)) {
  for (const [label, launcher] of Object.entries(launchers)) {
    test('rejects ' + operation + ' via ' + label, t => {
      const repo = fixture(t);
      const [program, prefix] = launcher(repo);
      const changed = spawnSync(program, [...prefix, ...args(repo)], repo.options);
      assert.equal(changed.status, 0, changed.stderr);
      const result = repo.verify();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /HEAD or its reflog changed|Tracked files or the index changed/);
    });
  }
}
