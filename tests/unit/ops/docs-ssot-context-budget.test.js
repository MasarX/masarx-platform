const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_CONFIG_PATH, runLint } = require('../../../scripts/tooling/docs-ssot-lint');
const {
  enforce,
  gitObjects,
  githubClient,
  parseSubjectPrNumber,
  readConfig,
  readEvent,
} = require('../../../scripts/ci-hosted/context-budget-check.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLAUDE_POINTER = ['@', 'AGENTS.md'].join('');

function initRepo(dir) {
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '--template=', '--object-format=sha1', '--initial-branch=main']);
  git(['config', 'user.name', 'Synthetic Fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  return git;
}

function createLintFixture({
  agentsContent = '# Agents\n\nInitial baseline rules.\n',
  claudeContent = `${CLAUDE_POINTER}\n`,
  agentsMaxBytes = 200,
  trackedFiles = ['AGENTS.md', 'CLAUDE.md'],
  extraFiles = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-context-budget-'));
  const git = initRepo(root);

  const docs = [
    { path: 'AGENTS.md', checkLinks: true },
    { path: 'CLAUDE.md', checkLinks: false },
    { path: 'DELIVERY.md', checkLinks: true },
    { path: 'DESIGN.md', checkLinks: true },
    { path: 'docs/guides/TESTING_GUIDE.md', checkLinks: true },
    { path: 'docs/guides/LOCAL_SETUP.md', checkLinks: true },
  ];
  const registry = {
    maxAgeDays: 120,
    agentsMaxBytes,
    contextBudget: {
      increaseLabel: 'context-increase',
      files: trackedFiles,
    },
    docs,
  };
  const registryPath = path.join(root, DEFAULT_CONFIG_PATH);
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');

  for (const entry of docs) {
    const file = path.join(root, entry.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (entry.path === 'AGENTS.md') {
      fs.writeFileSync(file, agentsContent);
    } else if (entry.path === 'CLAUDE.md') {
      fs.writeFileSync(file, claudeContent);
    } else {
      fs.writeFileSync(file, '# Fixture\n');
    }
  }
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const file = path.join(root, relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  git(['add', '.']);
  git(['commit', '-m', 'Base commit']);
  const baseSha = git(['rev-parse', 'HEAD']).trim();
  return { root, baseSha };
}

describe('docs SSOT lint context-budget checks', () => {
  test('tracks AGENTS.md and CLAUDE.md in the committed registry', () => {
    const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DEFAULT_CONFIG_PATH), 'utf8'));
    expect(config.contextBudget).toEqual({
      increaseLabel: 'context-increase',
      files: ['AGENTS.md', 'CLAUDE.md'],
    });
    expect(config.docs.some(entry => entry.path === 'CLAUDE.md')).toBe(true);
    expect(runLint({ rootDir: REPO_ROOT, env: {} }).issues).toEqual([]);
  });

  test('passes when AGENTS.md and CLAUDE.md are unchanged or shrunk against explicit baseRef', () => {
    const { root, baseSha } = createLintFixture();
    try {
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: [], env: {} }).issues).toEqual([]);

      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), CLAUDE_POINTER);
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: [], env: {} }).issues).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed when AGENTS.md or CLAUDE.md grows in UTF-8 bytes without context-increase label', () => {
    const { root, baseSha } = createLintFixture({ agentsContent: '# Agents\n\nRule.\n' });
    try {
      // Same character count, +1 UTF-8 byte via accented character.
      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nR\u00fble.\n');
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['documentation'], env: {} }).issues).toEqual([
        'AGENTS.md: UTF-8 byte size grew from 16 to 17 bytes (+1); trim AGENTS.md or add the "context-increase" pull request label',
      ]);

      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nRule.\n');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), `${CLAUDE_POINTER}\nExtra guidance.\n`);
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: [], env: {} }).issues).toEqual([
        'CLAUDE.md: UTF-8 byte size grew from 11 to 27 bytes (+16); trim CLAUDE.md or add the "context-increase" pull request label',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('passes when AGENTS.md or CLAUDE.md grows with context-increase label, while still enforcing agentsMaxBytes', () => {
    const { root, baseSha } = createLintFixture({ agentsMaxBytes: 80 });
    try {
      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nInitial baseline rules plus approved context.\n');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), `${CLAUDE_POINTER}\r\n`);
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['Context-Increase'], env: {} }).issues).toEqual([]);

      fs.writeFileSync(path.join(root, 'AGENTS.md'), 'x'.repeat(85));
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['context-increase'], env: {} }).issues).toEqual([
        'AGENTS.md: 85 bytes exceeds the 80-byte limit',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('handles newly added tracked file absent on base, deleted tracked file, and candidate symlinks', () => {
    const { root, baseSha } = createLintFixture({
      trackedFiles: ['AGENTS.md', 'CLAUDE.md'],
    });
    try {
      // (a) Newly added tracked file absent on base: fails without label, passes with label.
      const registryPath = path.join(root, DEFAULT_CONFIG_PATH);
      const config = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      config.contextBudget.files.push('EXTRA_CONTEXT.md');
      fs.writeFileSync(registryPath, JSON.stringify(config, null, 2) + '\n');
      fs.writeFileSync(path.join(root, 'EXTRA_CONTEXT.md'), 'New context\n');
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: [], env: {} }).issues).toEqual([
        'EXTRA_CONTEXT.md: UTF-8 byte size grew from 0 to 12 bytes (+12); trim EXTRA_CONTEXT.md or add the "context-increase" pull request label',
      ]);
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['context-increase'], env: {} }).issues).toEqual([]);

      // (b) Deleted tracked file reports file_missing.
      fs.rmSync(path.join(root, 'EXTRA_CONTEXT.md'));
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['context-increase'], env: {} }).issues).toEqual([
        'EXTRA_CONTEXT.md: file_missing',
      ]);

      // (c) Symlink for tracked context file is rejected via lstatSync.
      fs.symlinkSync('AGENTS.md', path.join(root, 'EXTRA_CONTEXT.md'));
      expect(runLint({ rootDir: root, baseRef: baseSha, prLabels: ['context-increase'], env: {} }).issues).toEqual([
        'EXTRA_CONTEXT.md: symlinks and non-regular files are not allowed for tracked context-budget files',
      ]);
      // Even without baseRef (e.g. Run lint in CI), candidate symlinks are rejected.
      expect(runLint({ rootDir: root, env: {} }).issues).toEqual([
        'EXTRA_CONTEXT.md: symlinks and non-regular files are not allowed for tracked context-budget files',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('does not depend on stale GITHUB_EVENT_PATH labels when run without explicit baseRef', () => {
    const { root, baseSha } = createLintFixture();
    try {
      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nInitial baseline rules plus approved growth.\n');
      for (const env of [
        {},
        { GITHUB_EVENT_NAME: 'pull_request', LOCAL_GATE_BASE_SHA: baseSha },
        { GITHUB_EVENT_NAME: 'merge_group', LOCAL_GATE_BASE_SHA: baseSha },
        { GITHUB_EVENT_NAME: 'push', LOCAL_GATE_BASE_SHA: baseSha },
        { GITHUB_EVENT_NAME: 'schedule' },
      ]) {
        expect(runLint({ rootDir: root, env }).issues).toEqual([]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ci-gate live context-budget-check.cjs', () => {
  test('the context-budget helper self-check passes', () => {
    const helper = path.resolve(REPO_ROOT, 'scripts/ci-hosted/context-budget-check.cjs');
    const output = execFileSync(process.execPath, [helper, '--self-check'], { encoding: 'utf8' });
    expect(output.trim()).toBe('Context-budget self-checks passed');
  });

  test('enforces live PR labels on pull_request (add label -> rerun passes; TOCTOU removal -> fails; new file & API failure)', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'context-budget-pr-'));
    try {
      const source = path.join(temp, 'source');
      const checkout = path.join(temp, 'checkout');
      fs.mkdirSync(source);
      const git = initRepo(source);
      const stage = (file, content) => {
        fs.writeFileSync(path.join(source, file), content);
        git(['add', '--', file]);
      };
      const commit = msg => {
        git(['commit', '-m', msg]);
        return git(['rev-parse', 'HEAD']).trim();
      };

      stage('AGENTS.md', '# Agents\n\nBaseline.\n');
      stage('CLAUDE.md', `${CLAUDE_POINTER}\n`);
      const base = commit('Base');

      git(['switch', '--detach', base]);
      stage('AGENTS.md', '# Agents\n\nBaseline with growth.\n');
      const headGrew = commit('Grow AGENTS');
      git(['switch', '--detach', base]);
      git(['merge', '--no-ff', '-m', 'Merge grow', headGrew]);
      const mergeGrew = git(['rev-parse', 'HEAD']).trim();
      git(['branch', 'pr-grow', mergeGrew]);

      git(['switch', '--detach', base]);
      stage('EXTRA_CONTEXT.md', 'New always-loaded file\n');
      const headNew = commit('Add tracked file');
      git(['switch', '--detach', base]);
      git(['merge', '--no-ff', '-m', 'Merge new file', headNew]);
      const mergeNew = git(['rev-parse', 'HEAD']).trim();
      git(['branch', 'pr-new', mergeNew]);

      execFileSync('git', ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'main', source, checkout], {
        cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const objects = gitObjects(checkout);
      const config = readConfig({
        agentsMaxBytes: 200,
        contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md', 'CLAUDE.md'] },
      });

      // Simulate label added AFTER first failure (same event/head SHA, live API returns updated labels).
      let liveLabels = [];
      const api = {
        async get(endpoint) {
          expect(endpoint).toBe('/pulls/42');
          return { number: 42, state: 'open', head: { sha: headGrew }, labels: liveLabels.map(name => ({ name })) };
        },
        async list() { return []; },
      };
      const event = {
        ...readEvent('pull_request', { pull_request: { number: 42, base: { sha: base }, head: { sha: headGrew } } }),
        merge: mergeGrew,
      };
      await expect(enforce(event, config, api, objects)).rejects.toThrow(/AGENTS\.md: UTF-8 byte size grew.*re-run failed jobs/);

      liveLabels = ['context-increase'];
      await expect(enforce(event, config, api, objects)).resolves.toMatch(/approved by live "context-increase" label/);

      // Simulate TOCTOU: label present on first read, removed before second read.
      let calls = 0;
      const toctouApi = {
        async get() {
          calls += 1;
          return {
            number: 42,
            state: 'open',
            head: { sha: headGrew },
            labels: calls === 1 ? [{ name: 'context-increase' }] : [],
          };
        },
        async list() { return []; },
      };
      await expect(enforce(event, config, toctouApi, objects)).rejects.toThrow(/changed during context-budget check/);

      // Newly added tracked file absent on base: fails without label, passes with label.
      const extraConfig = readConfig({
        agentsMaxBytes: 200,
        contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md', 'CLAUDE.md', 'EXTRA_CONTEXT.md'] },
      });
      const newFileEvent = {
        ...readEvent('pull_request', { pull_request: { number: 43, base: { sha: base }, head: { sha: headNew } } }),
        merge: mergeNew,
      };
      const makePr43Api = labels => ({
        async get() {
          return { number: 43, state: 'open', head: { sha: headNew }, labels: labels.map(name => ({ name })) };
        },
        async list() { return []; },
      });
      await expect(enforce(newFileEvent, extraConfig, makePr43Api([]), objects)).rejects.toThrow(
        /EXTRA_CONTEXT\.md: UTF-8 byte size grew from 0 to 23 bytes \(\+23\)/,
      );
      await expect(enforce(newFileEvent, extraConfig, makePr43Api(['context-increase']), objects)).resolves.toMatch(
        /approved by live "context-increase" label/,
      );

      // GitHub API failure fails closed.
      const brokenApi = githubClient('example/repo', 'synthetic-token', async () => ({ ok: false, status: 503 }));
      await expect(enforce(event, config, brokenApi, objects)).rejects.toThrow(/HTTP 503/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('enforces live PR labels on merge_group when label is removed before merge or in stacked queues', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'context-budget-mg-'));
    try {
      const source = path.join(temp, 'source');
      const checkout = path.join(temp, 'checkout');
      fs.mkdirSync(source);
      const git = initRepo(source);
      const stage = (file, content) => {
        fs.writeFileSync(path.join(source, file), content);
        git(['add', '--', file]);
      };
      const commit = msg => {
        git(['commit', '-m', msg]);
        return git(['rev-parse', 'HEAD']).trim();
      };

      stage('AGENTS.md', '# Agents\n\nBaseline.\n');
      stage('CLAUDE.md', `${CLAUDE_POINTER}\n`);
      stage('note.txt', 'v1\n');
      const base = commit('Base');

      // Single-PR merge group where PR #201 grew CLAUDE.md.
      git(['switch', '--detach', base]);
      stage('CLAUDE.md', `${CLAUDE_POINTER}\nAdditional pointer.\n`);
      const singleHead = commit('Grow CLAUDE (#201)');
      git(['branch', 'mg-single', singleHead]);

      // Stacked merge group where earlier commit has no PR in subject AND no /commits/{sha}/pulls match.
      git(['switch', '--detach', base]);
      stage('AGENTS.md', '# Agents\n\nUnattributed growth.\n');
      commit('Unattributed commit without PR number');
      stage('note.txt', 'v2\n');
      const unattributedTip = commit('Unrelated tip (#202)');
      git(['branch', 'mg-unattributed', unattributedTip]);

      // Stacked merge group where /commits/{sha}/pulls identifies PR #203 cleanly.
      git(['switch', '--detach', base]);
      stage('AGENTS.md', '# Agents\n\nAPI-linked growth.\n');
      const apiLinkedCommit = commit('Growth without subject suffix');
      stage('note.txt', 'v3\n');
      const apiLinkedTip = commit('Second queued PR (#204)');
      git(['branch', 'mg-api-linked', apiLinkedTip]);

      execFileSync('git', ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'main', source, checkout], {
        cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const objects = gitObjects(checkout);
      const config = readConfig({
        agentsMaxBytes: 200,
        contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md', 'CLAUDE.md'] },
      });

      // Single PR merge_group: fails closed if context-increase label was removed before merge.
      const singleEvent = readEvent('merge_group', {
        merge_group: { base_sha: base, head_sha: singleHead, head_ref: `refs/heads/gh-readonly-queue/main/pr-201-${singleHead}` },
      });
      const singleRemovedApi = {
        async get() { return { number: 201, state: 'open', labels: [] }; },
        async list() { return []; },
      };
      await expect(enforce(singleEvent, config, singleRemovedApi, objects)).rejects.toThrow(
        /CLAUDE\.md: UTF-8 byte size grew.*PR #201 without the live "context-increase" label/,
      );

      const singleApprovedApi = {
        async get() { return { number: 201, state: 'open', labels: [{ name: 'context-increase' }] }; },
        async list() { return []; },
      };
      await expect(enforce(singleEvent, config, singleApprovedApi, objects)).resolves.toMatch(
        /Merge-group context-budget growth verified/,
      );

      // Stacked merge group with unattributable growing commit fails closed.
      const unattributedEvent = readEvent('merge_group', {
        merge_group: {
          base_sha: base,
          head_sha: unattributedTip,
          head_ref: `refs/heads/gh-readonly-queue/main/pr-202-${unattributedTip}`,
        },
      });
      const emptyApi = {
        async get() { return { number: 202, state: 'open', labels: [] }; },
        async list() { return []; },
      };
      await expect(enforce(unattributedEvent, config, emptyApi, objects)).rejects.toThrow(
        /Cannot identify pull request for merge-group commit/,
      );

      // Stacked merge group resolved via /commits/{sha}/pulls.
      const apiLinkedEvent = readEvent('merge_group', {
        merge_group: {
          base_sha: base,
          head_sha: apiLinkedTip,
          head_ref: `refs/heads/gh-readonly-queue/main/pr-204-${apiLinkedTip}`,
        },
      });
      const apiLinked = labels203 => ({
        async get(endpoint) {
          if (endpoint === '/pulls/203') {
            return { number: 203, state: 'open', labels: labels203.map(name => ({ name })) };
          }
          return { number: 204, state: 'open', labels: [] };
        },
        async list(endpoint) {
          if (endpoint === `/commits/${apiLinkedCommit}/pulls`) return [{ number: 203 }];
          return [];
        },
      });
      await expect(enforce(apiLinkedEvent, config, apiLinked([]), objects)).rejects.toThrow(
        /PR #203 without the live "context-increase" label/,
      );
      await expect(enforce(apiLinkedEvent, config, apiLinked(['context-increase']), objects)).resolves.toMatch(
        /Merge-group context-budget growth verified/,
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('executes cleanly when copied outside the git repo (simulating $RUNNER_TEMP first-rollout fallback)', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'context-budget-runner-temp-'));
    try {
      const source = path.join(temp, 'source');
      const checkout = path.join(temp, 'checkout');
      const runnerTemp = path.join(temp, 'runner-temp');
      fs.mkdirSync(source);
      fs.mkdirSync(runnerTemp);

      const git = initRepo(source);
      const stage = (file, content) => {
        fs.writeFileSync(path.join(source, file), content);
        git(['add', '--', file]);
      };
      const commit = msg => {
        git(['commit', '-m', msg]);
        return git(['rev-parse', 'HEAD']).trim();
      };

      stage('AGENTS.md', '# Agents\n\nBaseline.\n');
      stage('CLAUDE.md', `${CLAUDE_POINTER}\n`);
      const base = commit('Base');

      git(['switch', '--detach', base]);
      stage('AGENTS.md', '# Agents\n\nBaseline with rollout growth.\n');
      const prHead = commit('Grow AGENTS');
      git(['switch', '--detach', base]);
      git(['merge', '--no-ff', '-m', 'Merge PR #88', prHead]);
      const prMerge = git(['rev-parse', 'HEAD']).trim();
      git(['branch', 'pr-88', prMerge]);

      execFileSync('git', ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'main', source, checkout], {
        cwd: temp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });

      const copiedHelper = path.join(runnerTemp, 'context-budget-check.cjs');
      fs.copyFileSync(path.resolve(REPO_ROOT, 'scripts/ci-hosted/context-budget-check.cjs'), copiedHelper);
      const copiedConfig = path.join(runnerTemp, 'ssot-critical-docs.json');
      fs.writeFileSync(copiedConfig, JSON.stringify({
        agentsMaxBytes: 200,
        contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md', 'CLAUDE.md'] },
      }));
      const eventPath = path.join(runnerTemp, 'event.json');
      fs.writeFileSync(eventPath, JSON.stringify({
        pull_request: { number: 88, base: { sha: base }, head: { sha: prHead }, labels: [] },
      }));
      const fetchMock = path.join(runnerTemp, 'mock-fetch.cjs');
      fs.writeFileSync(fetchMock, [
        'globalThis.fetch = async url => {',
        '  const labels = JSON.parse(process.env.MOCK_PR_LABELS || "[]");',
        '  return new Response(JSON.stringify({',
        '    number: 88, state: "open", head: { sha: process.env.MOCK_PR_HEAD },',
        '    labels: labels.map(name => ({ name })),',
        '  }), { status: 200, headers: { "content-type": "application/json" } });',
        '};',
      ].join('\n'));

      const baseEnv = {
        ...process.env,
        CONTEXT_BUDGET_CONFIG: copiedConfig,
        CONTEXT_BUDGET_BASE: base,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'example/repo',
        GITHUB_TOKEN: 'synthetic-token',
        GITHUB_SHA: prMerge,
        MOCK_PR_HEAD: prHead,
      };

      const rejected = spawnSync(process.execPath, ['-r', fetchMock, copiedHelper], {
        cwd: checkout,
        encoding: 'utf8',
        env: { ...baseEnv, MOCK_PR_LABELS: '[]' },
      });
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain('AGENTS.md: UTF-8 byte size grew');
      expect(rejected.stderr).not.toContain('not a git repository');

      const approved = spawnSync(process.execPath, ['-r', fetchMock, copiedHelper], {
        cwd: checkout,
        encoding: 'utf8',
        env: { ...baseEnv, MOCK_PR_LABELS: '["context-increase"]' },
      });
      expect(approved.status).toBe(0);
      expect(approved.stdout).toContain('approved by live "context-increase" label on PR #88');

      // Trailing whitespace in commit subjects is trimmed before matching PR number.
      expect(parseSubjectPrNumber('Update docs (#123)   \t')).toBe(123);
      expect(parseSubjectPrNumber('No PR suffix')).toBeNull();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
