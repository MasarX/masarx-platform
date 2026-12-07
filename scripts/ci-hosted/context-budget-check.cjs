'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const SHA_RE = /^[a-f0-9]{40}$/;
const REQUIRED_CONTEXT_BUDGET_FILES = ['AGENTS.md', 'CLAUDE.md'];

const numericId = value => Number.isSafeInteger(value) && value > 0;

function isValidRelativeRepoPath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  return value.split('/').every(part => part && part !== '.' && part !== '..');
}

function readConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid docs SSOT config');
  }
  const { agentsMaxBytes, contextBudget } = raw;
  if (!Number.isSafeInteger(agentsMaxBytes) || agentsMaxBytes < 1) {
    throw new Error('Invalid agentsMaxBytes in docs SSOT config');
  }
  if (!contextBudget || typeof contextBudget !== 'object' || Array.isArray(contextBudget)) {
    throw new Error('Missing or invalid contextBudget in docs SSOT config');
  }
  const increaseLabel = typeof contextBudget.increaseLabel === 'string' ? contextBudget.increaseLabel.trim() : '';
  if (!increaseLabel) {
    throw new Error('Invalid contextBudget.increaseLabel in docs SSOT config');
  }
  const files = contextBudget.files;
  if (!Array.isArray(files) || files.length === 0 || !files.every(isValidRelativeRepoPath) ||
    new Set(files).size !== files.length) {
    throw new Error('Invalid contextBudget.files in docs SSOT config');
  }
  for (const requiredFile of REQUIRED_CONTEXT_BUDGET_FILES) {
    if (!files.includes(requiredFile)) {
      throw new Error(`contextBudget.files must include "${requiredFile}"`);
    }
  }
  return { agentsMaxBytes, increaseLabel, files };
}

function readEvent(eventName, event, baseOverride) {
  if (eventName === 'pull_request') {
    const pr = event?.pull_request;
    const base = baseOverride || pr?.base?.sha;
    if (!numericId(pr?.number) || !SHA_RE.test(base) || !SHA_RE.test(pr?.head?.sha)) {
      throw new Error('Cannot identify PR from pull_request event');
    }
    return { kind: 'pull_request', number: pr.number, base, eventHead: pr.head.sha };
  }
  if (eventName === 'merge_group') {
    const group = event?.merge_group;
    const match = /^refs\/heads\/gh-readonly-queue\/.+\/pr-([1-9]\d*)-[a-f0-9]{40}$/.exec(group?.head_ref);
    const number = Number(match?.[1]);
    const base = baseOverride || group?.base_sha;
    if (!numericId(number) || !SHA_RE.test(base) || !SHA_RE.test(group?.head_sha)) {
      throw new Error('Cannot identify PR or commits from merge_group event');
    }
    return { kind: 'merge_group', number, base, head: group.head_sha };
  }
  throw new Error(`Unsupported event for context-budget check: ${eventName || 'unknown'}`);
}

function githubClient(repository, token, send = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !token) {
    throw new Error('Missing GitHub API identity for context-budget label check');
  }

  async function request(endpoint) {
    const response = await send('https://api.github.com/repos/' + repository + endpoint, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + token,
        'x-github-api-version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`GitHub API returned HTTP ${response.status} for ${endpoint}`);
    }
    return { data: await response.json(), next: /rel="next"/.test(response.headers.get('link') || '') };
  }

  return {
    async get(endpoint) {
      return (await request(endpoint)).data;
    },
    async list(endpoint) {
      const rows = [];
      for (let page = 1; ; page++) {
        const separator = endpoint.includes('?') ? '&' : '?';
        const { data, next } = await request(`${endpoint}${separator}per_page=100&page=${page}`);
        if (!Array.isArray(data) || (next && data.length !== 100)) {
          throw new Error(`Incomplete GitHub API page for ${endpoint}`);
        }
        rows.push(...data);
        if (!next) return rows;
      }
    },
  };
}

function gitAt(root, args) {
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitObjects(root) {
  const git = args => gitAt(root, args);

  function commitParents(commit) {
    const [headers] = git(['cat-file', 'commit', commit]).split('\n\n', 1);
    return headers.split('\n')
      .filter(line => line.startsWith('parent '))
      .map(line => line.slice('parent '.length).trim());
  }

  function isAncestor(ancestor, descendant) {
    try {
      git(['merge-base', '--is-ancestor', ancestor, descendant]);
      return true;
    } catch {
      return false;
    }
  }

  function fetchMergeGroupRange(base, head) {
    // A merge group has at most max_entries_to_merge commits on top of base; fetch bounded depth first.
    git(['fetch', '--no-tags', '--depth=20', 'origin', head]);
    if (!isAncestor(base, head)) {
      try {
        git(['fetch', '--no-tags', '--unshallow', 'origin', head]);
      } catch {
        git(['fetch', '--no-tags', '--deepen=100', 'origin', head]);
      }
    }
    if (!isAncestor(base, head)) {
      throw new Error(`Merge group base ${base} is not an ancestor of ${head}`);
    }
  }

  return {
    checkout: () => git(['rev-parse', 'HEAD']).trim(),
    fetchShallow: (...commits) => git(['fetch', '--no-tags', '--depth=1', 'origin', ...new Set(commits)]),
    fetchMergeGroupRange,
    verifyMergeParents(base, head, merge) {
      const parents = commitParents(merge);
      if (parents.length !== 2 || parents[0] !== base || parents[1] !== head) {
        throw new Error('Context-budget merge parents do not match pinned target and PR head');
      }
    },
    firstParentCommits(base, head) {
      const raw = git(['rev-list', '--first-parent', '--reverse', `${base}..${head}`]).trim();
      return raw ? raw.split('\n') : [];
    },
    firstParent(commit) {
      const parents = commitParents(commit);
      if (parents.length < 1 || !SHA_RE.test(parents[0])) {
        throw new Error(`Commit ${commit} has no first parent`);
      }
      return parents[0];
    },
    commitSubject: commit => git(['show', '-s', '--format=%s', commit]).trim(),
    fileInfo(commit, relPath) {
      const entry = git(['--literal-pathspecs', 'ls-tree', '-z', commit, '--', relPath]);
      if (!entry) return { exists: false, regular: true, size: 0 };
      const match = /^(100(?:644|755)|[0-7]{6}) (blob|tree|commit) ([a-f0-9]{40})\t/.exec(entry);
      if (!match) {
        throw new Error(`Unexpected git ls-tree output for "${relPath}" at ${commit}`);
      }
      const [, mode, type, oid] = match;
      if ((mode !== '100644' && mode !== '100755') || type !== 'blob') {
        return { exists: true, regular: false, mode, size: 0 };
      }
      const rawSize = git(['cat-file', '-s', oid]).trim();
      const size = Number(rawSize);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Unexpected blob size "${rawSize}" for "${relPath}" at ${commit}`);
      }
      return { exists: true, regular: true, size };
    },
  };
}

function extractLabels(pr) {
  if (!pr || !Array.isArray(pr.labels)) {
    throw new Error('GitHub pull request response is missing a valid labels array');
  }
  const names = [];
  for (const label of pr.labels) {
    if (typeof label?.name !== 'string') {
      throw new Error('GitHub pull request label entry is invalid');
    }
    names.push(label.name.trim().toLowerCase());
  }
  return names;
}

function inspectCandidateTree(objects, config, commit) {
  const issues = [];
  for (const relPath of config.files) {
    const info = objects.fileInfo(commit, relPath);
    if (!info.exists) {
      issues.push(`${relPath}: file_missing`);
    } else if (!info.regular) {
      issues.push(`${relPath}: non-regular file mode ${info.mode} is not allowed for tracked context-budget files`);
    } else if (relPath === 'AGENTS.md' && info.size > config.agentsMaxBytes) {
      issues.push(`AGENTS.md: ${info.size} bytes exceeds the ${config.agentsMaxBytes}-byte limit`);
    }
  }
  return issues;
}

function findGrowth(objects, config, beforeCommit, afterCommit) {
  const grown = [];
  for (const relPath of config.files) {
    const before = objects.fileInfo(beforeCommit, relPath);
    if (before.exists && !before.regular) {
      throw new Error(`Base entry for "${relPath}" at ${beforeCommit} is not a regular file (${before.mode})`);
    }
    const after = objects.fileInfo(afterCommit, relPath);
    if (!after.exists || !after.regular) continue;
    if (after.size > before.size) {
      grown.push({ file: relPath, before: before.size, after: after.size, delta: after.size - before.size });
    }
  }
  return grown;
}

function parseSubjectPrNumber(subject) {
  const match = /\(#([1-9]\d*)\)$/.exec(String(subject || '').trimEnd());
  return match ? Number(match[1]) : null;
}

async function resolveCommitPrNumbers(api, objects, commit, tipNumber, isTip) {
  if (isTip) return [tipNumber];
  const associated = await api.list(`/commits/${commit}/pulls`);
  const numbers = [...new Set(
    associated.map(item => item?.number).filter(numericId),
  )];
  if (numbers.length > 0) return numbers;
  const fromSubject = parseSubjectPrNumber(objects.commitSubject(commit));
  if (numericId(fromSubject)) return [fromSubject];
  throw new Error(`Cannot identify pull request for merge-group commit ${commit.slice(0, 12)} that increased context budget`);
}

async function enforce(event, config, api, objects) {
  if (objects.checkout() !== event.base) {
    throw new Error('Context-budget policy checkout does not match event base');
  }
  const targetLabel = config.increaseLabel.toLowerCase();

  if (event.kind === 'pull_request') {
    if (!SHA_RE.test(event.merge || '')) {
      throw new Error('Cannot identify tested PR merge SHA for context-budget check');
    }
    const endpoint = `/pulls/${event.number}`;
    const pr = await api.get(endpoint);
    if (pr?.number !== event.number || pr.state !== 'open' || pr.head?.sha !== event.eventHead) {
      throw new Error('Cannot verify live PR head or state for context-budget check');
    }
    const liveLabels = extractLabels(pr);
    const hasLabel = liveLabels.includes(targetLabel);

    objects.fetchShallow(event.merge);
    objects.verifyMergeParents(event.base, event.eventHead, event.merge);

    const treeIssues = inspectCandidateTree(objects, config, event.merge);
    if (treeIssues.length > 0) {
      throw new Error(treeIssues.join('; '));
    }

    const grown = findGrowth(objects, config, event.base, event.merge);
    if (grown.length > 0 && !hasLabel) {
      const details = grown.map(g =>
        `${g.file}: UTF-8 byte size grew from ${g.before} to ${g.after} bytes (+${g.delta}); `
        + `trim ${g.file} or add the "${config.increaseLabel}" pull request label and re-run failed jobs`,
      );
      throw new Error(details.join('; '));
    }

    // Re-read PR to prevent TOCTOU label removal or head change during check.
    const current = await api.get(endpoint);
    const currentHasLabel = extractLabels(current).includes(targetLabel);
    if (current?.head?.sha !== event.eventHead || current.state !== 'open' ||
      (grown.length > 0 && !currentHasLabel)) {
      throw new Error('PR head, state, or context-increase label changed during context-budget check');
    }

    return grown.length > 0
      ? `Context-budget growth approved by live "${config.increaseLabel}" label on PR #${event.number}`
      : 'Context-budget files unchanged or reduced';
  }

  // merge_group
  objects.fetchMergeGroupRange(event.base, event.head);
  const treeIssues = inspectCandidateTree(objects, config, event.head);
  if (treeIssues.length > 0) {
    throw new Error(treeIssues.join('; '));
  }

  const commits = objects.firstParentCommits(event.base, event.head);
  const netGrowth = findGrowth(objects, config, event.base, event.head);
  if (commits.length === 0 && netGrowth.length > 0) {
    throw new Error('Context-budget grew in merge group with empty commit range');
  }

  const prLabelCache = new Map();
  async function prHasIncreaseLabel(prNumber) {
    if (!prLabelCache.has(prNumber)) {
      const pr = await api.get(`/pulls/${prNumber}`);
      if (pr?.number !== prNumber) {
        throw new Error(`GitHub returned mismatched PR for #${prNumber}`);
      }
      prLabelCache.set(prNumber, extractLabels(pr).includes(targetLabel));
    }
    return prLabelCache.get(prNumber);
  }

  let checkedGrowth = false;
  for (const commit of commits) {
    const parent = objects.firstParent(commit);
    const grown = findGrowth(objects, config, parent, commit);
    if (grown.length === 0) continue;
    checkedGrowth = true;
    const prNumbers = await resolveCommitPrNumbers(api, objects, commit, event.number, commit === event.head);
    const labeled = [];
    for (const num of prNumbers) {
      labeled.push({ num, hasLabel: await prHasIncreaseLabel(num) });
    }
    if (!labeled.some(entry => entry.hasLabel)) {
      const prList = prNumbers.map(num => `#${num}`).join(', ');
      const details = grown.map(g =>
        `${g.file}: UTF-8 byte size grew from ${g.before} to ${g.after} bytes (+${g.delta}) in PR ${prList} `
        + `without the live "${config.increaseLabel}" label`,
      );
      throw new Error(details.join('; '));
    }
  }

  if (netGrowth.length > 0 && !checkedGrowth) {
    throw new Error('Context-budget net growth detected in merge group without an attributed growing commit');
  }

  return checkedGrowth
    ? `Merge-group context-budget growth verified against live "${config.increaseLabel}" PR labels`
    : 'Merge-group context-budget files unchanged or reduced';
}

async function runSelfCheck(root) {
  const realConfig = readConfig(JSON.parse(readFileSync(path.join(root, 'config/docs/ssot-critical-docs.json'), 'utf8')));
  assert.ok(realConfig.files.includes('AGENTS.md') && realConfig.files.includes('CLAUDE.md'));

  const temp = mkdtempSync(path.join(tmpdir(), 'context-budget-selfcheck-'));
  try {
    const source = path.join(temp, 'source');
    const checkout = path.join(temp, 'checkout');
    mkdirSync(source);
    const git = args => gitAt(source, args);
    const pointer = ['@', 'AGENTS.md'].join('');
    git(['init', '--template=', '--object-format=sha1', '--initial-branch=main']);
    git(['config', 'user.name', 'Synthetic Fixture']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['config', 'commit.gpgsign', 'false']);

    const stage = (file, content) => {
      writeFileSync(path.join(source, file), content);
      git(['add', '--', file]);
    };
    const commit = msg => {
      git(['commit', '-m', msg]);
      return git(['rev-parse', 'HEAD']).trim();
    };

    stage('AGENTS.md', '# Agents\n\nBaseline.\n');
    stage('CLAUDE.md', `${pointer}\n`);
    stage('README.txt', 'synthetic\n');
    const base = commit('Base');

    function makePrCase(name, edit) {
      git(['switch', '--detach', base]);
      edit();
      const head = commit(name);
      git(['switch', '--detach', base]);
      git(['merge', '--no-ff', '-m', `Merge ${name}`, head]);
      const merge = git(['rev-parse', 'HEAD']).trim();
      git(['branch', `case-${name}`, merge]);
      return { head, merge };
    }

    const shrunk = makePrCase('shrunk', () => stage('AGENTS.md', '# Agents\n'));
    const grewAgents = makePrCase('grew-agents', () => stage('AGENTS.md', '# Agents\n\nBaseline plus more text.\n'));
    const grewClaude = makePrCase('grew-claude', () => stage('CLAUDE.md', `${pointer}\nExtra.\n`));
    const overCap = makePrCase('over-cap', () => stage('AGENTS.md', 'x'.repeat(101)));
    const deletedClaude = makePrCase('deleted-claude', () => git(['rm', '--', 'CLAUDE.md']));
    const symlinkClaude = makePrCase('symlink-claude', () => {
      rmSync(path.join(source, 'CLAUDE.md'));
      symlinkSync('AGENTS.md', path.join(source, 'CLAUDE.md'));
      git(['add', '--', 'CLAUDE.md']);
    });

    // Multi-commit merge group on top of base: PR #101 grows AGENTS.md, PR #102 touches README.txt.
    git(['switch', '--detach', base]);
    stage('AGENTS.md', '# Agents\n\nBaseline plus queued growth.\n');
    const mgFirst = commit('Grow agents (#101)');
    stage('README.txt', 'updated\n');
    const mgTip = commit('Update readme (#102)');
    git(['branch', 'mg-tip', mgTip]);

    gitAt(temp, ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'main', source, checkout]);
    const objects = gitObjects(checkout);
    const config = readConfig({
      agentsMaxBytes: 100,
      contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md', 'CLAUDE.md'] },
    });

    const makeApi = (prsByNumber, commitPulls = {}) => ({
      async get(endpoint) {
        const match = /^\/pulls\/(\d+)$/.exec(endpoint);
        if (!match) throw new Error(`Unexpected GET ${endpoint}`);
        const num = Number(match[1]);
        if (!prsByNumber[num]) throw new Error(`Missing fixture PR #${num}`);
        return prsByNumber[num];
      },
      async list(endpoint) {
        const match = /^\/commits\/([a-f0-9]{40})\/pulls$/.exec(endpoint);
        if (!match) throw new Error(`Unexpected LIST ${endpoint}`);
        return commitPulls[match[1]] ?? [];
      },
    });

    const prReq = (prCase, number = 17) => ({ kind: 'pull_request', number, base, eventHead: prCase.head, merge: prCase.merge });
    const openPr = (number, head, labels) => ({
      number, state: 'open', head: { sha: head }, labels: labels.map(name => ({ name })),
    });

    // pull_request checks
    assert.match(await enforce(prReq(shrunk), config, makeApi({ 17: openPr(17, shrunk.head, []) }), objects), /unchanged or reduced/);
    await assert.rejects(
      enforce(prReq(grewAgents), config, makeApi({ 17: openPr(17, grewAgents.head, []) }), objects),
      /AGENTS\.md: UTF-8 byte size grew.*context-increase/,
    );
    assert.match(
      await enforce(prReq(grewAgents), config, makeApi({ 17: openPr(17, grewAgents.head, ['context-increase']) }), objects),
      /approved by live "context-increase" label/,
    );
    await assert.rejects(
      enforce(prReq(grewClaude), config, makeApi({ 17: openPr(17, grewClaude.head, []) }), objects),
      /CLAUDE\.md: UTF-8 byte size grew.*context-increase/,
    );
    assert.match(
      await enforce(prReq(grewClaude), config, makeApi({ 17: openPr(17, grewClaude.head, ['Context-Increase']) }), objects),
      /approved by live "context-increase" label/,
    );
    await assert.rejects(
      enforce(prReq(overCap), config, makeApi({ 17: openPr(17, overCap.head, ['context-increase']) }), objects),
      /exceeds the 100-byte limit/,
    );
    await assert.rejects(
      enforce(prReq(deletedClaude), config, makeApi({ 17: openPr(17, deletedClaude.head, ['context-increase']) }), objects),
      /CLAUDE\.md: file_missing/,
    );
    await assert.rejects(
      enforce(prReq(symlinkClaude), config, makeApi({ 17: openPr(17, symlinkClaude.head, ['context-increase']) }), objects),
      /non-regular file mode 120000/,
    );

    // merge_group checks (stacked queue: PR #101 grew AGENTS.md, PR #102 did not)
    const mgEvent = readEvent('merge_group', {
      merge_group: { base_sha: base, head_sha: mgTip, head_ref: `refs/heads/gh-readonly-queue/main/pr-102-${mgTip}` },
    });
    await assert.rejects(
      enforce(mgEvent, config, makeApi({ 101: openPr(101, mgFirst, []), 102: openPr(102, mgTip, []) }), objects),
      /PR #101 without the live "context-increase" label/,
    );
    assert.match(
      await enforce(mgEvent, config, makeApi({ 101: openPr(101, mgFirst, ['context-increase']), 102: openPr(102, mgTip, []) }), objects),
      /Merge-group context-budget growth verified/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log('Context-budget self-checks passed');
}

async function main(env) {
  if (process.argv[2] === '--self-check') {
    const selfCheckRoot = existsSync(path.join(process.cwd(), 'config/docs/ssot-critical-docs.json'))
      ? process.cwd()
      : path.resolve(__dirname, '../..');
    return runSelfCheck(selfCheckRoot);
  }
  const root = process.cwd();
  const configPath = env.CONTEXT_BUDGET_CONFIG || path.join(root, 'config/docs/ssot-critical-docs.json');
  const config = readConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  const eventPayload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const event = readEvent(env.GITHUB_EVENT_NAME, eventPayload, env.CONTEXT_BUDGET_BASE);
  if (event.kind === 'pull_request') {
    if (!SHA_RE.test(env.GITHUB_SHA || '')) throw new Error('Cannot identify tested PR merge SHA');
    event.merge = env.GITHUB_SHA;
  }
  const api = githubClient(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
  console.log(await enforce(event, config, api, gitObjects(root)));
}

if (require.main === module) {
  main(process.env).catch(error => {
    console.error(`Context-budget check failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  enforce,
  findGrowth,
  gitObjects,
  githubClient,
  inspectCandidateTree,
  parseSubjectPrNumber,
  readConfig,
  readEvent,
};
