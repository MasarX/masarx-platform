const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_CONFIG_PATH, runLint } = require('../../../scripts/tooling/docs-ssot-lint');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLAUDE_POINTER = ['@', 'AGENTS.md'].join('');

function createGitFixture({ agentsContent = '# Agents\n\nInitial baseline rules.\n', claudeContent = `${CLAUDE_POINTER}\n`, agentsMaxBytes = 200 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-context-budget-'));
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '--template=', '--object-format=sha1', '--initial-branch=main']);
  git(['config', 'user.name', 'Synthetic Fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);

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
      files: ['AGENTS.md', 'CLAUDE.md'],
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
  git(['add', '.']);
  git(['commit', '-m', 'Base commit']);
  const baseSha = git(['rev-parse', 'HEAD']).trim();
  return { root, baseSha };
}

function writeEvent(dir, payload) {
  const eventPath = path.join(dir, 'pr-event.json');
  fs.writeFileSync(eventPath, JSON.stringify(payload));
  return eventPath;
}

describe('docs SSOT context-budget gate', () => {
  test('tracks AGENTS.md and CLAUDE.md in the committed registry', () => {
    const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DEFAULT_CONFIG_PATH), 'utf8'));
    expect(config.contextBudget).toEqual({
      increaseLabel: 'context-increase',
      files: ['AGENTS.md', 'CLAUDE.md'],
    });
    expect(config.docs.some(entry => entry.path === 'CLAUDE.md')).toBe(true);
    expect(runLint({ rootDir: REPO_ROOT, env: {} }).issues).toEqual([]);
  });

  test('passes when AGENTS.md and CLAUDE.md are unchanged or shrunk on pull_request', () => {
    const { root, baseSha } = createGitFixture();
    try {
      const eventPath = writeEvent(root, { pull_request: { base: { sha: baseSha }, labels: [] } });
      const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, LOCAL_GATE_BASE_SHA: baseSha };

      expect(runLint({ rootDir: root, env }).issues).toEqual([]);

      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), CLAUDE_POINTER);
      expect(runLint({ rootDir: root, env }).issues).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed when AGENTS.md grows in UTF-8 bytes without context-increase label', () => {
    const { root, baseSha } = createGitFixture({ agentsContent: '# Agents\n\nRule.\n' });
    try {
      const eventPath = writeEvent(root, {
        pull_request: { base: { sha: baseSha }, labels: [{ name: 'documentation' }] },
      });
      const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, LOCAL_GATE_BASE_SHA: baseSha };

      // Same character count, +1 UTF-8 byte via accented character.
      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nR\u00fble.\n');
      const result = runLint({ rootDir: root, env });
      expect(result.issues).toEqual([
        'AGENTS.md: UTF-8 byte size grew from 16 to 17 bytes (+1); trim AGENTS.md or add the "context-increase" pull request label',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed when CLAUDE.md grows without context-increase label', () => {
    const { root, baseSha } = createGitFixture({ claudeContent: `${CLAUDE_POINTER}\n` });
    try {
      const eventPath = writeEvent(root, { pull_request: { base: { sha: baseSha }, labels: [] } });
      const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, LOCAL_GATE_BASE_SHA: baseSha };

      fs.writeFileSync(path.join(root, 'CLAUDE.md'), `${CLAUDE_POINTER}\nExtra guidance.\n`);
      const result = runLint({ rootDir: root, env });
      expect(result.issues).toEqual([
        'CLAUDE.md: UTF-8 byte size grew from 11 to 27 bytes (+16); trim CLAUDE.md or add the "context-increase" pull request label',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('passes when AGENTS.md or CLAUDE.md grows with context-increase label', () => {
    const { root, baseSha } = createGitFixture({ agentsMaxBytes: 200 });
    try {
      const eventPath = writeEvent(root, {
        pull_request: { base: { sha: baseSha }, labels: [{ name: 'Context-Increase' }] },
      });
      const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, LOCAL_GATE_BASE_SHA: baseSha };

      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nInitial baseline rules plus approved context.\n');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), `${CLAUDE_POINTER}\r\n`);
      expect(runLint({ rootDir: root, env }).issues).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('still enforces agentsMaxBytes ceiling even when context-increase label is present', () => {
    const { root, baseSha } = createGitFixture({ agentsMaxBytes: 40 });
    try {
      const eventPath = writeEvent(root, {
        pull_request: { base: { sha: baseSha }, labels: [{ name: 'context-increase' }] },
      });
      const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, LOCAL_GATE_BASE_SHA: baseSha };

      fs.writeFileSync(path.join(root, 'AGENTS.md'), 'x'.repeat(45));
      expect(runLint({ rootDir: root, env }).issues).toEqual([
        'AGENTS.md: 45 bytes exceeds the 40-byte limit',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('passes cleanly on merge_group, push, schedule, and local runs without PR label context', () => {
    const { root, baseSha } = createGitFixture();
    try {
      fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n\nInitial baseline rules plus approved growth.\n');
      for (const env of [
        {},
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

  test('fails closed on pull_request when label metadata or base commit is missing or unreadable', () => {
    const { root, baseSha } = createGitFixture();
    try {
      expect(runLint({
        rootDir: root,
        env: { GITHUB_EVENT_NAME: 'pull_request', LOCAL_GATE_BASE_SHA: baseSha },
      }).issues).toEqual([
        'contextBudget: missing GITHUB_EVENT_PATH to verify pull request labels',
      ]);

      const badLabelsPath = writeEvent(root, { pull_request: { base: { sha: baseSha } } });
      expect(runLint({
        rootDir: root,
        env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: badLabelsPath, LOCAL_GATE_BASE_SHA: baseSha },
      }).issues).toEqual([
        'contextBudget: pull_request.labels is missing or invalid in GITHUB_EVENT_PATH',
      ]);

      const missingBasePath = writeEvent(root, { pull_request: { labels: [] } });
      expect(runLint({
        rootDir: root,
        env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: missingBasePath },
      }).issues).toEqual([
        'contextBudget: missing base commit reference for pull request growth check',
      ]);

      const unknownBasePath = writeEvent(root, { pull_request: { labels: [] } });
      expect(runLint({
        rootDir: root,
        env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: unknownBasePath, LOCAL_GATE_BASE_SHA: 'f'.repeat(40) },
      }).issues).toEqual([
        `contextBudget: base commit "${'f'.repeat(40)}" is not available in git history`,
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
