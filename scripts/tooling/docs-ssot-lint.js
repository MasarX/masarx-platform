#!/usr/bin/env node
/* eslint-disable no-console */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_PATH = 'config/docs/ssot-critical-docs.json';
const REQUIRED_DOCS = [
  'AGENTS.md',
  'DELIVERY.md',
  'DESIGN.md',
  'docs/guides/TESTING_GUIDE.md',
  'docs/guides/LOCAL_SETUP.md',
];
const REQUIRED_CONTEXT_BUDGET_FILES = ['AGENTS.md', 'CLAUDE.md'];
const DAY_MS = 24 * 60 * 60 * 1000;
const MARKDOWN_INLINE_PARTS = /(?<comment><!--.*?(?:-->|$))|(?<tag><[^<>]*>)|(?<text>[^<]+|<)/g;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseLastUpdated(content) {
  const match = String(content || '').match(/^\s*>\s*\*\*Last Updated:\*\*\s*(.+)\s*$/m);
  if (!match) {
    return { value: '', date: null, error: 'missing_last_updated' };
  }
  const value = String(match[1] || '').trim();
  if (!value) {
    return { value, date: null, error: 'missing_last_updated_value' };
  }

  let date = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    date = new Date(`${value}T00:00:00Z`);
  } else {
    const parsed = new Date(`${value} UTC`);
    if (!Number.isNaN(parsed.getTime())) {
      date = parsed;
    }
  }
  if (!date || Number.isNaN(date.getTime())) {
    return { value, date: null, error: 'invalid_last_updated_value' };
  }
  return { value, date, error: '' };
}

function normalizeLinkTarget(rawTarget) {
  const trimmed = String(rawTarget || '').trim().replace(/^<|>$/g, '');
  if (!trimmed) return '';
  // Drop optional markdown title (`path "title"`).
  const parts = trimmed.split(/\s+/);
  return parts[0] || '';
}

function isExternalLink(target) {
  return /^(https?:\/\/|mailto:|tel:|data:)/i.test(target);
}

function extractMarkdownLinks(content) {
  const links = [];
  const regex = /\[[^\]]+\]\(([^)]+)\)/g;
  let match = regex.exec(content);
  while (match) {
    links.push(String(match[1] || ''));
    match = regex.exec(content);
  }
  return links;
}

function resolveLocalLink(rootDir, sourceFile, rawTarget) {
  const target = normalizeLinkTarget(rawTarget);
  if (!target || isExternalLink(target)) return null;
  if (target.startsWith('#')) return sourceFile;
  const [pathPart] = target.split('#', 1);
  if (!pathPart) return null;

  const withoutQuery = pathPart.split('?', 1)[0];
  const cleaned = decodeURIComponent(withoutQuery);
  if (!cleaned) return null;

  if (cleaned.startsWith('/')) {
    return path.resolve(rootDir, `.${cleaned}`);
  }
  return path.resolve(path.dirname(sourceFile), cleaned);
}

function isPathInside(rootDir, target) {
  const relative = path.relative(rootDir, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function localLinkIssue(rootDir, realRoot, sourceFile, rawTarget, sourceContent) {
  const resolved = resolveLocalLink(rootDir, sourceFile, rawTarget);
  if (!resolved) return '';
  if (!isPathInside(rootDir, resolved)) return 'local_link_outside_repo';

  // Preserve the extensionless Markdown fallback and check the file it selects.
  const target = !path.extname(resolved) && !fs.existsSync(resolved) ? `${resolved}.md` : resolved;
  if (!fs.existsSync(target)) return 'broken_local_link';
  const realTarget = fs.realpathSync(target);
  if (!isPathInside(realRoot, realTarget)) return 'local_link_outside_repo';

  const fragment = normalizeLinkTarget(rawTarget).split('#', 2)[1];
  if (!fragment) return '';
  if (/^L\d/.test(fragment)) {
    return validLineRange(realTarget, fragment) ? '' : 'broken_line_link';
  }
  if (/\.md$/i.test(target) && fs.statSync(realTarget, { throwIfNoEntry: false })?.isFile()) {
    const markdown = target === sourceFile ? sourceContent : fs.readFileSync(realTarget, 'utf8');
    if (!markdownAnchors(markdown).has(decodeURIComponent(fragment))) return 'broken_section_link';
  }
  return '';
}

function markdownAnchors(content) {
  const anchors = new Set();
  const headings = new Set();
  let fence = '';
  let inComment = false;
  // shortcut: top-level ATX headings and named anchors, use a GFM parser for nested or Setext headings.
  for (let line of content.split(/\r?\n/)) {
    if (inComment) {
      const commentEnd = line.indexOf('-->');
      if (commentEnd === -1) continue;
      inComment = false;
      line = line.slice(commentEnd + 3);
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) {
        fence = '';
      }
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }

    for (const { groups: { comment, tag } } of line.matchAll(MARKDOWN_INLINE_PARTS)) {
      if (comment) inComment = !comment.endsWith('-->');
      const name = tag && /^<a\s+[^>]*?\bname=(["'])([^"']+)\1/i.exec(tag)?.[2];
      if (name) anchors.add(name);
    }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1];
    if (!heading) continue;

    const headingParts = heading.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').matchAll(MARKDOWN_INLINE_PARTS);
    const slug = Array.from(headingParts, ({ groups: { text } }) => text || '')
      .join('')
      .replace(/(^|\W)(_+)([^_]+)\2(?=\W|$)/g, '$1$3')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-');
    let anchor = slug;
    for (let occurrence = 1; headings.has(anchor); occurrence++) {
      anchor = `${slug}-${occurrence}`;
    }
    headings.add(anchor);
    anchors.add(anchor);
  }
  return anchors;
}

function lintDocEntry(rootDir, docEntry, options = {}) {
  const now = options.now || new Date();
  const maxAgeDays = Number.isFinite(options.maxAgeDays)
    ? options.maxAgeDays
    : Number.MAX_SAFE_INTEGER;
  const issues = [];

  const relPath = docEntry.path;
  const fullPath = path.resolve(rootDir, relPath);
  if (!fs.existsSync(fullPath)) {
    issues.push(`${relPath}: file_missing`);
    return issues;
  }

  const content = fs.readFileSync(fullPath, 'utf8');

  for (const patternText of docEntry.requiredPatterns || []) {
    const pattern = new RegExp(patternText, 'm');
    if (!pattern.test(content)) {
      issues.push(`${relPath}: missing_required_pattern "${patternText}"`);
    }
  }

  for (const patternText of docEntry.forbiddenPatterns || []) {
    const pattern = new RegExp(patternText, 'm');
    if (pattern.test(content)) {
      issues.push(`${relPath}: matched_forbidden_pattern "${patternText}"`);
    }
  }

  if (docEntry.enforceFreshness) {
    const parsed = parseLastUpdated(content);
    if (parsed.error) {
      issues.push(`${relPath}: ${parsed.error}`);
    } else {
      const ageDays = Math.floor((now.getTime() - parsed.date.getTime()) / DAY_MS);
      if (ageDays > maxAgeDays) {
        issues.push(`${relPath}: stale_last_updated age_days=${ageDays} max_age_days=${maxAgeDays}`);
      }
    }
  }

  if (docEntry.checkLinks) {
    const realRoot = fs.realpathSync(rootDir);
    for (const rawTarget of extractMarkdownLinks(content)) {
      const issue = localLinkIssue(rootDir, realRoot, fullPath, rawTarget, content);
      if (issue) issues.push(`${relPath}: ${issue} "${rawTarget}"`);
    }
  }

  return issues;
}

function validLineRange(target, fragment) {
  // shortcut: check bounds only. Pin a revision when the link must identify the same code.
  const range = /^L(\d+)(?:-L(\d+))?$/.exec(fragment);
  if (!range || !fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return false;
  const start = Number(range[1]);
  const end = Number(range[2] ?? range[1]);
  if (start < 1 || start > end) return false;

  const content = fs.readFileSync(target, 'utf8');
  if (!content) return false;
  const lines = content.split(/\r\n|\n|\r/);
  const count = lines.length - Number(lines.at(-1) === '');
  return end <= count;
}

function isValidRelativeRepoPath(value) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return false;
  }
  return value.split('/').every(part => part && part !== '.' && part !== '..');
}

function validateContextBudgetConfig(contextBudget, defaultRegistry) {
  const issues = [];
  if (!contextBudget || typeof contextBudget !== 'object' || Array.isArray(contextBudget)) {
    return { issues: ['contextBudget: expected an object with increaseLabel and files'], valid: false };
  }
  const increaseLabel = typeof contextBudget.increaseLabel === 'string' ? contextBudget.increaseLabel.trim() : '';
  if (!increaseLabel) {
    issues.push('contextBudget.increaseLabel: expected a non-empty string');
  }
  const files = contextBudget.files;
  if (!Array.isArray(files) || files.length === 0 || !files.every(isValidRelativeRepoPath)) {
    issues.push('contextBudget.files: expected a non-empty array of relative repository paths');
  } else {
    if (new Set(files).size !== files.length) {
      issues.push('contextBudget.files: duplicate file paths are not allowed');
    }
    if (defaultRegistry) {
      for (const requiredFile of REQUIRED_CONTEXT_BUDGET_FILES) {
        if (!files.includes(requiredFile)) {
          issues.push(`contextBudget.files: missing required tracked file "${requiredFile}"`);
        }
      }
    }
  }
  return { issues, valid: issues.length === 0, increaseLabel, files: Array.isArray(files) ? files : [] };
}

function readGitBlobSize(rootDir, baseRef, relPath) {
  const entry = execFileSync(
    'git',
    ['--literal-pathspecs', 'ls-tree', '-z', baseRef, '--', relPath],
    { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 },
  );
  if (!entry) return 0;
  const match = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry);
  if (!match) {
    throw new Error(`base entry for "${relPath}" at "${baseRef}" is not a regular file`);
  }
  const rawSize = execFileSync(
    'git',
    ['cat-file', '-s', match[1]],
    { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 },
  ).trim();
  const size = Number(rawSize);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`unexpected blob size "${rawSize}" for "${relPath}" at "${baseRef}"`);
  }
  return size;
}

function readPullRequestLabels(opts, env, eventName) {
  if (Array.isArray(opts.prLabels)) {
    if (!opts.prLabels.every(label => typeof label === 'string')) {
      return { error: 'contextBudget: prLabels must contain strings', labels: [] };
    }
    return { error: '', labels: opts.prLabels, payload: null };
  }
  const eventPath = opts.eventPath ?? env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    if (eventName === 'pull_request') {
      return { error: 'contextBudget: missing GITHUB_EVENT_PATH to verify pull request labels', labels: [] };
    }
    return { error: '', labels: [], payload: null };
  }
  let payload;
  try {
    payload = readJson(eventPath);
  } catch {
    return { error: 'contextBudget: unable to read pull request event payload for label verification', labels: [] };
  }
  const rawLabels = payload?.pull_request?.labels;
  if (!Array.isArray(rawLabels)) {
    if (eventName === 'pull_request') {
      return { error: 'contextBudget: pull_request.labels is missing or invalid in GITHUB_EVENT_PATH', labels: [] };
    }
    return { error: '', labels: [], payload };
  }
  const labels = [];
  for (const item of rawLabels) {
    const name = typeof item === 'string' ? item : item?.name;
    if (typeof name !== 'string') {
      return { error: 'contextBudget: invalid label entry in pull_request.labels', labels: [] };
    }
    labels.push(name);
  }
  return { error: '', labels, payload };
}

function checkContextBudgetGrowth(rootDir, budgetConfig, opts = {}) {
  const env = opts.env || process.env;
  const explicitBaseRef = typeof opts.baseRef === 'string' ? opts.baseRef.trim() : '';
  // Live pull_request and merge_group enforcement runs in ci-gate via scripts/ci-hosted/context-budget-check.cjs.
  // docs-ssot-lint.js runs explicit local/CLI growth checks only when baseRef is supplied.
  if (!explicitBaseRef) return [];

  const issues = [];
  const labelResult = readPullRequestLabels(opts, env, opts.eventName ?? '');
  if (labelResult.error) {
    return [labelResult.error];
  }
  const baseRef = explicitBaseRef;
  if (baseRef.startsWith('-')) {
    return ['contextBudget: missing base commit reference for pull request growth check'];
  }

  try {
    execFileSync(
      'git',
      ['cat-file', '-e', `${baseRef}^{commit}`],
      { cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 },
    );
  } catch {
    return [`contextBudget: base commit "${baseRef}" is not available in git history`];
  }

  const targetLabel = budgetConfig.increaseLabel.toLowerCase();
  const hasIncreaseLabel = labelResult.labels.some(label => label.trim().toLowerCase() === targetLabel);

  for (const relPath of budgetConfig.files) {
    const fullPath = path.resolve(rootDir, relPath);
    const lstat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    if (!lstat) continue;
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      issues.push(`${relPath}: symlinks and non-regular files are not allowed for tracked context-budget files`);
      continue;
    }
    let baseBytes;
    try {
      baseBytes = readGitBlobSize(rootDir, baseRef, relPath);
    } catch (error) {
      issues.push(`contextBudget: unable to read base byte size for "${relPath}" (${error.message})`);
      continue;
    }
    const candidateBytes = lstat.size;
    if (candidateBytes > baseBytes && !hasIncreaseLabel) {
      const delta = candidateBytes - baseBytes;
      issues.push(
        `${relPath}: UTF-8 byte size grew from ${baseBytes} to ${candidateBytes} bytes (+${delta}); `
        + `trim ${relPath} or add the "${budgetConfig.increaseLabel}" pull request label`,
      );
    }
  }
  return issues;
}

function runLint(opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const configPath = path.resolve(rootDir, opts.configPath || DEFAULT_CONFIG_PATH);
  const config = readJson(configPath);
  const maxAgeDays = Number(config.maxAgeDays || 0);
  const now = opts.now || new Date();

  const issues = [];
  const docs = config.docs;
  if (!Array.isArray(docs) || docs.length === 0) {
    return { issues: ['critical_docs_registry_empty'], configPath };
  }
  const defaultRegistry = configPath === path.resolve(rootDir, DEFAULT_CONFIG_PATH);
  if (defaultRegistry) {
    for (const requiredDoc of REQUIRED_DOCS) {
      if (!docs.some(entry => entry?.path === requiredDoc && entry.checkLinks === true)) {
        issues.push(`missing_required_link_check "${requiredDoc}"`);
      }
    }
  }
  if (defaultRegistry || Object.hasOwn(config, 'agentsMaxBytes')) {
    const { agentsMaxBytes } = config;
    if (!Number.isSafeInteger(agentsMaxBytes) || agentsMaxBytes < 1) {
      issues.push('agentsMaxBytes: expected a positive integer');
    } else {
      // CI checks out the candidate tree (PR merge ref or merge group), so this is the file that would land.
      const lstat = fs.lstatSync(path.join(rootDir, 'AGENTS.md'), { throwIfNoEntry: false });
      if (lstat && (lstat.isSymbolicLink() || !lstat.isFile())) {
        if (!defaultRegistry && !Object.hasOwn(config, 'contextBudget')) {
          issues.push('AGENTS.md: symlinks and non-regular files are not allowed for tracked context-budget files');
        }
      } else if (lstat && lstat.size > agentsMaxBytes) {
        issues.push(`AGENTS.md: ${lstat.size} bytes exceeds the ${agentsMaxBytes}-byte limit`);
      }
    }
  }
  if (defaultRegistry || Object.hasOwn(config, 'contextBudget')) {
    const budget = validateContextBudgetConfig(config.contextBudget, defaultRegistry);
    if (!budget.valid) {
      issues.push(...budget.issues);
    } else {
      let hasCandidateSymOrMissing = false;
      for (const relPath of budget.files) {
        const lstat = fs.lstatSync(path.resolve(rootDir, relPath), { throwIfNoEntry: false });
        if (!lstat) {
          if (!docs.some(entry => entry?.path === relPath)) {
            issues.push(`${relPath}: file_missing`);
          }
          hasCandidateSymOrMissing = true;
        } else if (lstat.isSymbolicLink() || !lstat.isFile()) {
          issues.push(`${relPath}: symlinks and non-regular files are not allowed for tracked context-budget files`);
          hasCandidateSymOrMissing = true;
        }
      }
      if (!hasCandidateSymOrMissing) {
        issues.push(...checkContextBudgetGrowth(rootDir, budget, opts));
      }
    }
  }
  for (const docEntry of docs) {
    issues.push(...lintDocEntry(rootDir, docEntry, { now, maxAgeDays }));
  }
  return { issues, configPath };
}

function main() {
  const result = runLint();
  if (result.issues.length > 0) {
    for (const issue of result.issues) {
      console.error(`[docs-ssot-lint] ${issue}`);
    }
    console.error(`[docs-ssot-lint] FAIL - ${result.issues.length} issue(s) found.`);
    process.exit(1);
  }
  console.log('[docs-ssot-lint] OK - critical docs are fresh and aligned.');
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  checkContextBudgetGrowth,
  extractMarkdownLinks,
  lintDocEntry,
  parseLastUpdated,
  resolveLocalLink,
  runLint,
  validateContextBudgetConfig,
};
