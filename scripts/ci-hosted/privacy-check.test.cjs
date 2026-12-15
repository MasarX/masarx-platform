'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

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

const publicCi = readFileSync(join(__dirname, '../../.github/workflows/public-ci.yml'), 'utf8');
const scannerExtraction = /^ {6}- name: Check candidate commits and added content\r?\n(?: {8}[^\r\n]*\r?\n)*? {10}for file in ([\w-]+\.cjs(?: [\w-]+\.cjs)*); do\r?\n {12}git show "\$PRIVACY_BASE:scripts\/ci-hosted\/\$file" > "\$scanner\/\$file"\r?\n {10}done\r?$/m;

function fixture(t, workflow = publicCi) {
  const root = mkdtempSync(join(tmpdir(), 'privacy-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const scanner = join(root, 'scanner');
  mkdirSync(cwd);
  mkdirSync(scanner);
  const extraction = scannerExtraction.exec(workflow);
  assert.ok(extraction, 'Public CI must declare the target-base scanner extraction');
  for (const file of extraction[1].split(' ')) {
    copyFileSync(join(__dirname, file), join(scanner, file));
  }
  const email = ['fixture[bot]', 'users.noreply.github.com'].join('@');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
    GIT_AUTHOR_DATE: '1710000000 +0000', GIT_COMMITTER_DATE: '1710000000 +0000',
  };
  const gitResult = (args, overrides = {}) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, env: { ...env, ...overrides }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const git = (args, overrides) => {
    const result = gitResult(args, overrides);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  git(['init', '-q']);
  return { cwd, root, email, git, gitResult, write, scan(base, event = 'pull_request') {
    const head = git(['rev-parse', 'HEAD']);
    return spawnSync(process.execPath, [join(scanner, 'privacy-check.cjs'), base, head], {
      cwd, env: { ...env, GITHUB_EVENT_NAME: event, NODE_PATH: '' }, encoding: 'utf8',
    });
  } };
}

test('a scanner dependency missing from the workflow extraction fails in isolation', t => {
  const drifted = publicCi.replace(scannerExtraction, (step, files) =>
    step.replace(files, files.split(' ').filter(file => file !== 'target-policy.cjs').join(' ')));
  const { git, scan } = fixture(t, drifted);
  git(['commit', '--allow-empty', '-qm', 'Base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Candidate']);
  const result = scan(base);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot find module '\.\/target-policy\.cjs'/);
});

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

test('the pinned target excludes inherited history while candidate commits are still screened', t => {
  const { git, scan, write } = fixture(t);
  git(['commit', '--allow-empty', '-qm', 'Original PR base']);
  const originalBase = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Already published on the target'], {
    GIT_AUTHOR_EMAIL: ['published-fixture', 'example.invalid'].join('@'),
  });
  const pinnedBase = git(['rev-parse', 'HEAD']);
  write('candidate.txt', 'Synthetic change\n');
  git(['add', '--', 'candidate.txt']);
  git(['commit', '-qm', 'Candidate']);
  const pinned = scan(pinnedBase);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(scan(originalBase).stderr, 'author-email commit/' + pinnedBase + ':1\n');

  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  write('candidate.txt', token + '\n');
  git(['add', '--', 'candidate.txt']);
  git(['commit', '-qm', 'Transient candidate change']);
  git(['revert', '--no-edit', 'HEAD']);
  const blocked = scan(pinnedBase);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stderr, 'credential-shape candidate.txt:1\n');
});

const zero = '0'.repeat(40);
const topicRef = 'refs/heads/topic';
const hookInstaller = join(__dirname, 'install-privacy-hook.cjs');

for (const [role, offset] of [['author', '+0300'], ['committer', '-0500']]) {
  test(`the installed hook and PR scanner reject a non-UTC ${role} at or before the tip`, t => {
    const { cwd, root, git, gitResult, scan } = fixture(t);
    const commit = (message, overrides) => {
      git(['commit', '--allow-empty', '-qm', message], overrides);
      return git(['rev-parse', 'HEAD']);
    };
    git(['init', '--bare', '--initial-branch=main', join(root, 'remote')]);
    git(['remote', 'add', 'origin', join(root, 'remote')]);
    const dates = { [`GIT_${role.toUpperCase()}_DATE`]: `1710000000 ${offset}` };
    commit('Published history', dates);
    const base = commit('Published base');
    git(['push', 'origin', 'HEAD:refs/heads/main']);
    for (const args of [[], ['--verify']]) {
      const install = spawnSync(process.execPath, [hookInstaller, ...args], { cwd, encoding: 'utf8' });
      assert.equal(install.status, 0, install.stderr);
    }

    commit('First UTC commit');
    assert.equal(scan(base).status, 0);
    git(['push', 'origin', `HEAD:${topicRef}`]);
    const second = commit('Second UTC commit');
    assert.equal(scan(base).status, 0);
    git(['push', 'origin', 'HEAD:refs/heads/clean']);
    const refs = () => git(['ls-remote', '--heads', 'origin']);
    const published = refs();
    const bad = commit('One non-UTC offset', dates);
    const finding = `non-utc-${role}-offset commit/${bad.slice(0, 12)}:${role === 'author' ? 1 : 2}`;
    const assertRefused = ref => {
      const pr = scan(base);
      assert.equal(pr.status, 1);
      assert.equal(pr.stderr, finding + '\n');
      const push = gitResult(['push', 'origin', `${second}:refs/heads/also-clean`, `HEAD:${ref}`]);
      assert.equal(push.status, 1);
      assert.ok(push.stderr.includes(finding), push.stderr);
      assert.equal(refs(), published);
    };
    assertRefused('refs/heads/new');
    commit('UTC tip');
    assertRefused(topicRef);
  });
}

test('checks the stored offset even when Git formats negative zero as UTC', t => {
  const { git, scan, write } = fixture(t);
  git(['commit', '--allow-empty', '-qm', 'Base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Candidate']);
  const raw = git(['cat-file', 'commit', 'HEAD']);
  write('object', raw.replace(' +0000\n', ' -0000\n') + '\n');
  const bad = git(['hash-object', '-t', 'commit', '-w', 'object']);
  git(['switch', '--detach', bad]);
  const result = scan(base);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, `non-utc-author-offset commit/${bad.slice(0, 12)}:1\n`);
});

test('checks the exact push range, including branch creation, orphan roots, and force updates', t => {
  const { cwd, git, write } = fixture(t);
  const scan = (before, after, base, ref = topicRef) => spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--push', before, after, ref, base,
  ], { cwd, encoding: 'utf8' });
  git(['commit', '--allow-empty', '-qm', 'Published default']);
  const base = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Clean branch tip']);
  const clean = git(['rev-parse', 'HEAD']);
  for (const before of [zero, base, clean]) assert.equal(scan(before, clean, base).status, 0);

  git(['switch', '--orphan', 'separate-root']);
  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  write('sample.txt', token + '\n');
  git(['add', 'sample.txt']);
  git(['commit', '-qm', 'Introduced at a root']);
  const denied = git(['rev-parse', 'HEAD']);
  git(['rm', 'sample.txt']);
  git(['commit', '-qm', 'Removed at the tip']);
  const tip = git(['rev-parse', 'HEAD']);
  for (const before of [zero, base, clean]) {
    const result = scan(before, tip, base);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'credential-shape sample.txt:1\n');
  }
  assert.equal(scan(denied, tip, base).status, 0, 'a removal in this push does not re-screen the previous tip');
  assert.equal(scan(zero, tip, zero, 'refs/heads/main').status, 1, 'initial default-branch push screens from root');
  assert.equal(scan(zero, tip, zero, 'refs/heads/main').stderr, 'credential-shape sample.txt:1\n');
  assert.equal(scan(base, clean, base, `refs/heads/${token}`).stderr, 'credential-shape ref:1\n');
  for (const result of [
    scan('invalid', clean, base), scan('a'.repeat(40), clean, base),
    scan(base, 'b'.repeat(40), base), scan(base, clean, zero), scan(base, clean, 'a'.repeat(40), 'refs/tags/invalid'),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'privacy-range range:1\n');
  }
});

test('installed hook blocks an entire push from a linked worktree and accepts clean updates', t => {
  const { cwd, root, git, gitResult, write } = fixture(t);
  const install = (...args) => spawnSync(process.execPath, [hookInstaller, ...args], { cwd, encoding: 'utf8' });
  const remote = join(root, 'remote');
  const lane = join(root, 'linked lane');
  git(['init', '--bare', '--initial-branch=main', remote]);
  git(['remote', 'add', 'origin', remote]);
  git(['commit', '--allow-empty', '-qm', 'Published default']);
  const base = git(['rev-parse', 'HEAD']);
  assert.equal(install('--verify').status, 1);
  assert.equal(install().status, 0);
  assert.equal(install('--verify').status, 0);
  // An empty remote has no default tip. Git still calls the installed hook for the first ref.
  git(['push', 'origin', 'HEAD:refs/heads/main']);

  const privateIp = [10, 42, 27, 13].join('.');
  write('sample.txt', privateIp + '\n');
  git(['add', 'sample.txt']);
  git(['commit', '-qm', 'Denied data']);
  const denied = git(['rev-parse', 'HEAD']);
  git(['worktree', 'add', '--detach', lane, base]);
  const push = (...refspecs) => gitResult(['-C', lane, 'push', 'origin', ...refspecs]);
  const refs = () => git(['ls-remote', '--heads', 'origin']);
  assert.equal(spawnSync(process.execPath, [hookInstaller, '--verify'], { cwd: lane }).status, 0);

  const blocked = push('HEAD:refs/heads/clean', `${denied}:${topicRef}`);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /private-ipv4 sample\.txt:1/);
  assert.ok(!blocked.stderr.includes(privateIp));
  assert.equal(refs(), `${base}\trefs/heads/main`);

  assert.equal(push(`HEAD:${topicRef}`).status, 0);
  git(['-C', lane, 'commit', '--allow-empty', '-qm', 'Clean update']);
  const clean = git(['-C', lane, 'rev-parse', 'HEAD']);
  assert.equal(push(`HEAD:${topicRef}`).status, 0);
  assert.equal(refs(), `${base}\trefs/heads/main\n${clean}\t${topicRef}`);

  const installed = git(['config', '--get', 'core.hooksPath']);
  writeFileSync(join(installed, 'privacy-check.cjs'), '');
  assert.equal(install('--verify').status, 1);
  assert.equal(push('HEAD:refs/heads/unwritten').status, 1);
  rmSync(join(installed, 'privacy-check.cjs'));
  assert.equal(push('HEAD:refs/heads/unwritten').status, 1);
  assert.equal(install().status, 0);
  assert.equal(push('HEAD:refs/heads/unwritten').status, 0);
  assert.equal(push(':refs/heads/unwritten').status, 0);
  assert.ok(!refs().includes('unwritten'));
});

test('hook installation preserves a custom hooks path, and push screening refuses shallow history', t => {
  const { cwd, root, git } = fixture(t);
  git(['commit', '--allow-empty', '-qm', 'Base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Update']);
  const head = git(['rev-parse', 'HEAD']);
  git(['config', '--local', 'core.hooksPath', 'custom-hooks']);
  const install = spawnSync(process.execPath, [hookInstaller], { cwd, encoding: 'utf8' });
  assert.equal(install.status, 1);
  assert.match(install.stderr, /existing hooks directory/);
  assert.equal(git(['config', '--get', 'core.hooksPath']), 'custom-hooks');

  const shallow = join(root, 'shallow');
  git(['clone', '--depth=1', pathToFileURL(cwd).href, shallow]);
  const scan = spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--push', head, head, topicRef, base,
  ], { cwd: shallow, encoding: 'utf8' });
  assert.equal(scan.status, 1);
  assert.equal(scan.stderr, 'privacy-range range:1\n');
});

test('push and pre-push screening ignore .gitattributes -diff and binary rules from earlier branch commits', t => {
  const { cwd, root, git, gitResult, write } = fixture(t);
  const remote = join(root, 'remote');
  const lane = join(root, 'lane');
  git(['init', '--bare', '--initial-branch=main', remote]);
  git(['remote', 'add', 'origin', remote]);
  git(['commit', '--allow-empty', '-qm', 'Published default']);
  const mainTip = git(['rev-parse', 'HEAD']);
  assert.equal(spawnSync(process.execPath, [hookInstaller], { cwd, encoding: 'utf8' }).status, 0);
  git(['push', 'origin', 'HEAD:refs/heads/main']);

  git(['worktree', 'add', '-b', 'topic', lane, mainTip]);
  writeFileSync(join(lane, '.gitattributes'), '*.txt -diff\n*.dat binary\n');
  git(['-C', lane, 'add', '.gitattributes']);
  git(['-C', lane, 'commit', '-qm', 'Disable diff on text and dat files']);
  const before = git(['-C', lane, 'rev-parse', 'HEAD']);
  assert.equal(gitResult(['-C', lane, 'push', 'origin', `HEAD:${topicRef}`]).status, 0);

  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  const privateIp = [10, 42, 27, 13].join('.');
  writeFileSync(join(lane, 'secret.txt'), `${token}\n`);
  writeFileSync(join(lane, 'secret.dat'), `${privateIp}\n`);
  git(['-C', lane, 'add', 'secret.txt', 'secret.dat']);
  git(['-C', lane, 'commit', '-qm', 'Add findings under -diff and binary attributes']);
  const after = git(['-C', lane, 'rev-parse', 'HEAD']);

  const pushScan = spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--push', before, after, topicRef, mainTip,
  ], { cwd: lane, encoding: 'utf8' });
  assert.equal(pushScan.status, 1);
  assert.deepEqual(pushScan.stderr.trim().split('\n').sort(), [
    'credential-shape secret.txt:1',
    'private-ipv4 secret.dat:1',
  ]);

  const hookPush = gitResult(['-C', lane, 'push', 'origin', `HEAD:${topicRef}`]);
  assert.equal(hookPush.status, 1);
  assert.match(hookPush.stderr, /credential-shape secret\.txt:1/);
  assert.match(hookPush.stderr, /private-ipv4 secret\.dat:1/);
  assert.equal(git(['ls-remote', '--heads', 'origin', topicRef]), `${before}\t${topicRef}`);
  // Also verify working-tree .gitattributes edits do not affect --push when invoked from cwd.
  write('.gitattributes', '*.txt -diff\n');
  const cwdScan = spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--push', before, after, topicRef, mainTip,
  ], { cwd, encoding: 'utf8' });
  assert.equal(cwdScan.status, 1);
  assert.match(cwdScan.stderr, /credential-shape secret\.txt:1/);
});

test('push screening validates defaultBase on non-zero updates and excludes published default history on merges', t => {
  const { cwd, root, git, gitResult, write } = fixture(t);
  const remote = join(root, 'remote');
  git(['init', '--bare', '--initial-branch=main', remote]);
  git(['remote', 'add', 'origin', remote]);
  git(['checkout', '-B', 'main']);
  write('shared.txt', 'base\n');
  git(['add', 'shared.txt']);
  git(['commit', '-qm', 'Initial main']);
  const base = git(['rev-parse', 'HEAD']);

  // Create a topic branch from base and push its initial clean commit.
  git(['switch', '-c', 'topic', base]);
  write('topic.txt', 'clean topic work\n');
  git(['add', 'topic.txt']);
  git(['commit', '-qm', 'Clean topic commit']);
  const before = git(['rev-parse', 'HEAD']);

  // Advance main with an inherited commit that would fail screening if re-walked, plus another commit after it.
  git(['switch', 'main']);
  const inheritedIp = [10, 99, 88, 77].join('.');
  write('inherited.txt', `${inheritedIp}\n`);
  git(['add', 'inherited.txt']);
  git(['commit', '-qm', 'Already published on main'], {
    GIT_AUTHOR_EMAIL: ['published-fixture', 'example.invalid'].join('@'),
  });
  const mainWithInherited = git(['rev-parse', 'HEAD']);
  git(['commit', '--allow-empty', '-qm', 'Later main commit']);
  const laterMain = git(['rev-parse', 'HEAD']);
  // Publish main and initial topic tip to remote before installing the hook (simulating existing history).
  git(['push', 'origin', 'main:refs/heads/main', `${before}:${topicRef}`]);
  assert.equal(spawnSync(process.execPath, [hookInstaller], { cwd, encoding: 'utf8' }).status, 0);

  // Merge mainWithInherited cleanly into topic.
  git(['switch', 'topic']);
  git(['merge', '--no-edit', mainWithInherited]);
  const cleanMerge = git(['rev-parse', 'HEAD']);

  const scan = (oldSha, newSha, defaultSha) => spawnSync(process.execPath, [
    join(__dirname, 'privacy-check.cjs'), '--push', oldSha, newSha, topicRef, defaultSha,
  ], { cwd, encoding: 'utf8' });

  // Unreachable or non-commit defaultBase must fail closed even when before is non-zero.
  const treeSha = git(['rev-parse', `${mainWithInherited}^{tree}`]);
  for (const invalidDefault of ['a'.repeat(40), treeSha]) {
    const rejected = scan(before, cleanMerge, invalidDefault);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stderr, 'privacy-range range:1\n');
  }

  // Clean merge of published main history passes both at exact defaultBase and when defaultBase has moved ahead.
  assert.equal(scan(before, cleanMerge, mainWithInherited).status, 0);
  assert.equal(scan(before, cleanMerge, laterMain).status, 0);

  // A merge commit that introduces a finding in its resolution is still caught without flagging inherited main commits.
  git(['switch', '--detach', before]);
  git(['merge', '--no-commit', '--no-ff', mainWithInherited]);
  const token = ['gh', 'p_', randomBytes(18).toString('hex')].join('');
  write('conflict.txt', `${token}\n`);
  git(['add', 'conflict.txt']);
  git(['commit', '-qm', 'Merge main with finding in conflict resolution']);
  const dirtyMerge = git(['rev-parse', 'HEAD']);

  for (const defaultSha of [mainWithInherited, laterMain]) {
    const blocked = scan(before, dirtyMerge, defaultSha);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stderr, 'credential-shape conflict.txt:1\n');
  }

  // Installed pre-push hook rejects the dirty merge and accepts the clean merge without re-screening main.
  const hookBlocked = gitResult(['push', 'origin', `${dirtyMerge}:${topicRef}`]);
  assert.equal(hookBlocked.status, 1);
  assert.match(hookBlocked.stderr, /credential-shape conflict\.txt:1/);
  assert.doesNotMatch(hookBlocked.stderr, /author-email|private-ipv4/);
  assert.equal(git(['ls-remote', '--heads', 'origin', topicRef]), `${before}\t${topicRef}`);

  const hookClean = gitResult(['push', 'origin', `${cleanMerge}:${topicRef}`]);
  assert.equal(hookClean.status, 0, hookClean.stderr);
  assert.equal(git(['ls-remote', '--heads', 'origin', topicRef]), `${cleanMerge}\t${topicRef}`);
});
