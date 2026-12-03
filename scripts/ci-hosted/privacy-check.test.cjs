'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');

test('screens Playwright context and stages only the selected clean text', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'privacy-artifact-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const landing = 'test-results/landing/landing-case/error-context.md';
  const consoleSeed = 'test-results/console-seed/seed-case/error-context.md';
  for (const file of [landing, consoleSeed]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), 'Synthetic failure context\n');
  }
  const trace = join(dirname(landing), 'trace.zip');
  writeFileSync(join(cwd, trace), Buffer.from([0, 255]));
  const stage = output => spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--stage-artifacts', output,
    'test-results/landing/**/error-context.md', 'test-results/console-seed/**/error-context.md',
  ], { cwd, encoding: 'utf8' });

  const clean = stage('clean');
  assert.equal(clean.status, 0, clean.stderr);
  for (const file of [landing, consoleSeed]) {
    assert.deepEqual(readFileSync(join(cwd, 'clean', file)), readFileSync(join(cwd, file)));
  }
  assert.equal(existsSync(join(cwd, 'clean', trace)), false);

  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  writeFileSync(join(cwd, landing), `Synthetic context\n${token}\n`);
  const blocked = stage('blocked');
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stderr, 'credential-shape artifact/2:2\n');
  assert.equal(existsSync(join(cwd, 'blocked')), false);
});

const webFlowCommitter = {
  GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: ['noreply', 'github.com'].join('@'),
};

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'privacy-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const email = ['fixture[bot]', 'users.noreply.github.com'].join('@');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
  };
  const git = (args, overrides = {}) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, env: { ...env, ...overrides }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  git(['init', '-q']);
  return { cwd, email, git, write, scan(base, event = 'pull_request') {
    const head = git(['rev-parse', 'HEAD']);
    return spawnSync(process.execPath, [join(__dirname, 'privacy-check.cjs'), base, head], {
      cwd, env: { ...env, GITHUB_EVENT_NAME: event, GITHUB_REF_NAME: 'ci/topic' }, encoding: 'utf8',
    });
  } };
}

test('privacy check rejects each seeded rule, including findings removed by a later commit', t => {
  const { git, scan, write } = fixture(t);
  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  const workstationPath = ['Q:', 'Users', 'fixture', 'work'].join('/');
  const privateIpv4 = [192, 168, 71, 72].join('.');
  const authorEmail = ['fixture-author', 'example.invalid'].join('@');
  const committerEmail = ['fixture-committer', 'example.invalid'].join('@');
  write('sample.txt', 'Original line\n');
  git(['add', '.']);
  git(['commit', '-qm', 'Base']);
  const base = git(['rev-parse', 'HEAD']);

  write(`binary-${privateIpv4}-file.bin`, Buffer.from([0, 1, 2]));
  write('sample.txt', `Original line\n${token}\n${workstationPath}\n`);
  git(['add', '.']);
  git(['commit', '-qm', `Seed findings\n\n${privateIpv4}\nCo-authored-by: Fixture\nGenerated with Fixture`], {
    GIT_AUTHOR_EMAIL: authorEmail, GIT_COMMITTER_EMAIL: committerEmail,
  });
  const seeded = git(['rev-parse', 'HEAD']);
  git(['revert', '--no-edit', seeded]);

  const result = scan(base);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.stderr.trim().split('\n').sort(), [
    `absolute-workstation-path sample.txt:3`,
    `author-email commit/${seeded}:1`,
    `co-author-trailer commit/${seeded}:6`,
    `committer-email commit/${seeded}:2`,
    `credential-shape sample.txt:2`,
    `private-ipv4 commit/${seeded}:5`,
    `private-ipv4 commit/${seeded}/path/1:1`,
    `tool-attribution-trailer commit/${seeded}:7`,
  ].sort());
});

test('privacy check scans only additions and accepts GitHub squash attribution on both events', t => {
  const { email, git, scan, write } = fixture(t);
  const inherited = [10, 9, 8, 7].join('.');
  write('sample.txt', `${inherited}\n`);
  git(['add', '.']);
  git(['commit', '-qm', 'Base']);
  const base = git(['rev-parse', 'HEAD']);
  const stackedBase = git(['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Stack base']);
  write('sample.txt', `${inherited}\n203.0.113.10\n`);
  git(['add', '.']);
  const footer = `Co-authored-by: Fixture <${email}>`;
  git(['commit', '-qm', `Public example\n\n${footer}`], webFlowCommitter);

  const group = scan(base, 'merge_group');
  assert.equal(group.status, 0, group.stderr);
  assert.equal(group.stderr, '');
  assert.equal(group.stdout, '');
  git(['commit', '--allow-empty', '-qm', 'Stacked change']);
  const stackedPr = scan(stackedBase);
  assert.equal(stackedPr.status, 0, stackedPr.stderr);
  assert.equal(stackedPr.stderr, '');
  assert.equal(stackedPr.stdout, '');

  git(['commit', '--allow-empty', '-qm', `Manual trailer\n\n${footer}`]);
  const pr = scan(base);
  assert.equal(pr.status, 1);
  assert.equal(pr.stderr, `co-author-trailer commit/${git(['rev-parse', 'HEAD'])}:5\n`);
});

test('privacy check rejects a different author or a non-final squash footer on pull requests', t => {
  const { email, git, scan } = fixture(t);
  const otherEmail = ['other-fixture[bot]', 'users.noreply.github.com'].join('@');
  git(['commit', '--allow-empty', '-qm', 'Base']);
  let base = git(['rev-parse', 'HEAD']);

  for (const footer of [
    `Co-authored-by: Other Fixture <${otherEmail}>`,
    `Co-authored-by: Fixture <${email}>\nAdditional text`,
  ]) {
    git(['commit', '--allow-empty', '-qm', `Candidate\n\n${footer}`], webFlowCommitter);
    const head = git(['rev-parse', 'HEAD']);
    const result = scan(base);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, `co-author-trailer commit/${head}:5\n`);
    base = head;
  }
});

test('push screening checks all new commits, including an orphan root', t => {
  const { git, scan, write } = fixture(t);
  git(['commit', '--allow-empty', '-qm', 'Default branch']);
  const base = git(['rev-parse', 'HEAD']);
  assert.equal(scan(base, 'push').status, 0);

  git(['switch', '--orphan', 'topic']);
  const privateAddress = [192, 168, 71, 72].join('.');
  write('example.txt', privateAddress + '\n');
  git(['add', '.']);
  git(['commit', '-qm', 'Synthetic root']);
  git(['rm', 'example.txt']);
  git(['commit', '-qm', 'Remove the example']);
  const result = scan(base, 'push');
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'private-ipv4 example.txt:1\n');
});

test('Git stops a denied push before the ref write and accepts a clean push', t => {
  const { cwd, git, write } = fixture(t);
  git(['commit', '--allow-empty', '-qm', 'Default branch']);
  const base = git(['rev-parse', 'HEAD']);
  git(['init', '--bare', '--initial-branch=main', 'remote.git']);
  git(['push', 'remote.git', 'HEAD:refs/heads/main']);

  mkdirSync(join(cwd, 'hooks'));
  const prePush = join(cwd, 'hooks', 'pre-push');
  copyFileSync(join(__dirname, '../ops/ci/pre-push'), prePush);
  chmodSync(prePush, 0o755);
  git(['config', 'core.hooksPath', 'hooks']);
  write('checker.py', [
    'import argparse, os, subprocess',
    'parser = argparse.ArgumentParser()',
    'for arg in ("repo", "base", "head", "text"):',
    '    parser.add_argument("--" + arg, required=True)',
    'args = parser.parse_args()',
    'env = dict(os.environ, GITHUB_EVENT_NAME="push", GITHUB_REF_NAME=args.text)',
    'raise SystemExit(subprocess.call([env["NODE"], env["SCANNER"], args.base, args.head], cwd=args.repo, env=env))',
  ].join('\n'));
  git(['config', 'masarx.privacyChecker', join(cwd, 'checker.py')]);

  const push = () => spawnSync('git', ['push', 'remote.git', 'HEAD:refs/heads/ci/topic'], {
    cwd, env: { ...process.env, NODE: process.execPath, SCANNER: join(__dirname, 'privacy-check.cjs') },
    encoding: 'utf8',
  });
  const pushedTip = () => git(['--git-dir=remote.git', 'rev-parse', 'refs/heads/ci/topic']);
  git(['commit', '--allow-empty', '-qm', 'Synthetic denied author'], {
    GIT_AUTHOR_EMAIL: ['fixture-author', 'example.invalid'].join('@'),
  });
  const denied = push();
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /author-email commit[/]/);
  assert.match(denied.stderr, /Push blocked by privacy screening/);
  assert.equal(git(['--git-dir=remote.git', 'for-each-ref', '--format=%(refname)', 'refs/heads/ci']), '');

  git(['reset', '--hard', base]);
  git(['commit', '--allow-empty', '-qm', 'Clean candidate']);
  const clean = push();
  assert.equal(clean.status, 0, clean.stderr);
  const first = git(['rev-parse', 'HEAD']);
  assert.equal(pushedTip(), first);
  git(['commit', '--allow-empty', '-qm', 'Another clean candidate']);
  const update = push();
  assert.equal(update.status, 0, update.stderr);
  assert.equal(pushedTip(), git(['rev-parse', 'HEAD']));
});
