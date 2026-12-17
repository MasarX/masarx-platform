'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const verdictSources = new Map([['comments', collectCommentVerdicts]]);

const sha = /^[a-f0-9]{40}$/;
const numericId = value => Number.isSafeInteger(value) && value > 0;
const filePath = value => typeof value === 'string' && value.split('/').every(
  part => part && part !== '.' && part !== '..' && !/[\0\r\n]/.test(part),
);

function readPolicy({ paths, contentGlobs, packageScriptFiles, testRules, verdictAccountIds, verdictSource }) {
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.values(paths).every(Array.isArray)) {
    throw new Error('Invalid critical-path categories');
  }
  const patterns = Object.values(paths).flat();
  const collectVerdicts = verdictSources.get(verdictSource);
  const { discovery, testPaths, guardLists } = testRules ?? {};
  if (!patterns.length || !patterns.every(pattern => typeof pattern === 'string' &&
    filePath(pattern.replace(/\/\*\*$/, '')) && !pattern.replace(/\/\*\*$/, '').includes('*')) ||
    !Array.isArray(contentGlobs) || !contentGlobs.length || !contentGlobs.every(glob => typeof glob === 'string' && /^\*\.[a-z]+$/.test(glob)) ||
    !Array.isArray(packageScriptFiles) || !packageScriptFiles.every(filePath) ||
    typeof discovery !== 'string' || !discovery ||
    !Array.isArray(testPaths) || !testPaths.length || !testPaths.every(source => typeof source === 'string' && source) ||
    !Array.isArray(guardLists) || !guardLists.length || !guardLists.every(filePath) ||
    !Array.isArray(verdictAccountIds) || !verdictAccountIds.length || !verdictAccountIds.every(numericId) ||
    !collectVerdicts) {
    throw new Error('Invalid critical-path policy');
  }
  return {
    patterns, contentGlobs, packageScriptFiles, discovery: new RegExp(discovery, 'i'),
    testPaths: testPaths.map(source => new RegExp(source)), guardLists,
    verdictAccountIds: new Set(verdictAccountIds), collectVerdicts,
  };
}

function readEvent(eventName, event) {
  if (eventName === 'pull_request') {
    const pr = event.pull_request;
    if (!numericId(pr?.number) || !sha.test(pr?.base?.sha) || !sha.test(pr?.head?.sha)) {
      throw new Error('Cannot identify PR from event');
    }
    return { number: pr.number, base: pr.base.sha, eventHead: pr.head.sha };
  }

  const group = event.merge_group;
  const match = /^refs\/heads\/gh-readonly-queue\/.+\/pr-([1-9]\d*)-[a-f0-9]{40}$/.exec(group?.head_ref);
  const number = Number(match?.[1]);
  if (eventName !== 'merge_group' || !numericId(number) || !sha.test(group?.base_sha)) {
    throw new Error('Cannot identify PR from merge group');
  }
  return { number, base: group.base_sha };
}

function githubClient(repository, token, send = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !token) throw new Error('Missing GitHub API identity');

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
    if (!response.ok) throw new Error('GitHub API returned HTTP ' + response.status);
    return { data: await response.json(), next: /rel="next"/.test(response.headers.get('link') || '') };
  }

  return {
    async get(endpoint) {
      return (await request(endpoint)).data;
    },
    async list(endpoint) {
      const rows = [];
      for (let page = 1; ; page++) {
        const { data, next } = await request(endpoint + '?per_page=100&page=' + page);
        if (!Array.isArray(data) || (next && data.length !== 100)) throw new Error('Incomplete GitHub API page');
        rows.push(...data);
        if (!next) return rows;
      }
    },
  };
}

function gitAt(root, args, encoding, input) {
  return execFileSync('git', args, {
    cwd: root, encoding, input, timeout: 60000, maxBuffer: 512 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function gitObjects(root) {
  const git = (args, encoding, input) => gitAt(root, args, encoding, input);
  const entry = (commit, filename) => git(['--literal-pathspecs', 'ls-tree', '-z', commit, '--', filename]);
  const fetch = (...commits) => git(['fetch', '--no-tags', '--depth=1', 'origin', ...new Set(commits)]);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const trees = new Map();
  function tree(commit) {
    if (!trees.has(commit)) {
      const files = new Map();
      const output = git(['ls-tree', '-r', '-z', '--format=%(objectmode) %(objectname)%x09%(path)', commit], 'utf8');
      for (const item of output.split('\0')) {
        const match = /^100(?:644|755) ([a-f0-9]{40})\t(.+)$/s.exec(item);
        if (match) files.set(match[2], match[1]);
      }
      trees.set(commit, files);
    }
    return trees.get(commit);
  }
  return {
    absent: (commit, filename) => entry(commit, filename).length === 0,
    checkout: () => git(['rev-parse', 'HEAD'], 'utf8').trim(),
    // Read regular-file contents at a commit. Missing and non-regular entries are left out.
    contents(commit, filenames) {
      const entries = tree(commit);
      const blobs = [...new Set(filenames)].filter(name => entries.has(name)).map(name => [entries.get(name), name]);
      const found = new Map();
      if (!blobs.length) return found;
      const output = git(['cat-file', '--batch'], undefined, blobs.map(([id]) => id).join('\n') + '\n');
      let offset = 0;
      for (const [id, filename] of blobs) {
        const end = output.indexOf(10, offset);
        const header = /^([a-f0-9]{40}) blob (\d+)$/.exec(output.subarray(offset, end).toString('utf8'));
        const tail = end + 1 + Number(header?.[2]);
        if (end < 0 || header?.[1] !== id || output[tail] !== 10) {
          throw new Error('Incomplete Git blob for ' + filename);
        }
        try {
          found.set(filename, utf8.decode(output.subarray(end + 1, tail)));
        } catch {
          throw new Error('Invalid UTF-8 in Git blob for ' + filename);
        }
        offset = tail + 1;
      }
      if (offset !== output.length) throw new Error('Unexpected trailing data from Git blob read');
      return found;
    },
    files: (commit = 'HEAD') => [...tree(commit).keys()],
    fetch,
    mergeFiles(base, head, merge) {
      fetch(merge);
      // Read the raw headers because the fetched merge commit can be shallow.
      const [headers] = git(['cat-file', 'commit', merge], 'utf8').split('\n\n', 1);
      const parents = headers.split('\n').filter(header => header.startsWith('parent '));
      if (parents.length !== 2 || parents[0] !== 'parent ' + base || parents[1] !== 'parent ' + head) {
        throw new Error('Verdict merge parents do not match the pinned target and PR head');
      }
      return treeInventory(args => utf8.decode(git(args)), base, merge);
    },
    same(left, right, filename) {
      const reviewed = entry(left, filename);
      return reviewed.length > 0 && reviewed.equals(entry(right, filename));
    },
  };
}

function matchesPattern(pattern, filename) {
  return pattern.endsWith('/**') ? filename.startsWith(pattern.slice(0, -2)) : filename === pattern;
}

function matchesCriticalPath(policy, filename) {
  return policy.patterns.some(pattern => matchesPattern(pattern, filename));
}

function isTestPath(policy, filename) {
  return policy.discovery.test(filename) || policy.testPaths.some(pattern => pattern.test(filename));
}

const sqlFile = /\.sql$/i;
const pyFile = /\.py$/i;
const shFile = /\.sh$/i;
const jsLikeFile = /\.[cm]?[jt]sx?$/i;
const allowlistedTestExt = /\.(?:[cm]?[jt]sx?|sql|py|sh)$/i;
const jsModuleExt = /^\*\.(?:[cm]?[jt]sx?|json)$/i;
const framework = /^(?:vitest|@jest\/globals|@playwright\/test|playwright\/test|node:test|jest|mocha|bun:test|ava)(?:\/|$)/;

const runnerConfigPath = /(?:^|\/)(?:(?:jest|vitest|playwright|detox|cypress|mocha|ava|karma)(?:[.-][\w.-]*)?\.(?:config|workspace)(?:\.[\w.-]+)?|(?:jest|vitest|playwright)\.config(?:\.[\w.-]+)?|vitest\.workspace(?:\.[\w.-]+)?|\.(?:mocharc|detoxrc)(?:\.[\w.-]+)?)$/i;
const genericConfigPath = /(?:^|\/)[^/]+\.config\.[cm]?[jt]s$/i;
const testFileSuffix = /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/i;
const configSelectionKey = /(?<![\w$])["']?(?:testIgnore|testPathIgnorePatterns|testMatch|testRegex|grepInvert|passWithNoTests)["']?\s*:/;
const genericTestConfigHint = /\b(?:vitest|jest|playwright)\b|(?<![\w$])["']?(?:testIgnore|testPathIgnorePatterns|testMatch|testRegex|grepInvert|passWithNoTests)["']?\s*:|(?<![\w$])test\s*:\s*\{[\s\S]{0,400}(?<![\w$])["']?(?:include|exclude|projects|globals|environment|setupFiles)["']?\s*:/;

function isPackageManifest(filename, policy) {
  return policy.packageScriptFiles.includes(filename) ||
    filename === 'package.json' ||
    filename.endsWith('/package.json');
}

function isRunnerConfigPath(filename) {
  return runnerConfigPath.test(filename) && !testFileSuffix.test(filename);
}

function isConfigLikeContent(filename, text) {
  if (typeof text !== 'string') return false;
  if (isRunnerConfigPath(filename)) return true;
  if (genericConfigPath.test(filename)) return genericTestConfigHint.test(text);
  return (/(?:^|[\r\n;])\s*export\s+default\s*\{/.test(text) && configSelectionKey.test(text)) ||
    /\bdefineConfig\s*\(/.test(text);
}

// Single-pass O(n) JS/TS scanner for local relative imports/re-exports and test-framework imports.
// Never uses recursive parsing or backtracking regexes; handles arbitrary nesting iteratively.
function scanImports(text) {
  const localSpecifiers = new Set();
  const localReExports = new Set();
  const allSpecifiers = new Set();
  let importsFramework = false;
  if (typeof text !== 'string' || !text.length) {
    return { localSpecifiers, localReExports, allSpecifiers, importsFramework };
  }

  let prevTok = '';
  let prevPrevTok = '';
  let stmtStart = '';
  let atStmtStart = true;
  const tplBraces = [];

  const recordSpecifier = (spec, isReExport) => {
    if (!spec) return;
    allSpecifiers.add(spec);
    if (framework.test(spec)) importsFramework = true;
    if (spec.startsWith('.')) {
      localSpecifiers.add(spec);
      if (isReExport) localReExports.add(spec);
    }
  };

  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '\u2028' && text[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let escaped = false;
      let closed = false;
      while (j < text.length) {
        const c = text[j];
        if (escaped) {
          escaped = false;
          j++;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          j++;
          continue;
        }
        if (c === '\n' || c === '\r') break;
        if (c === quote) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        const val = text.slice(i + 1, j);
        if (prevTok === 'from') {
          recordSpecifier(val, stmtStart === 'export');
        } else if (prevTok === 'import') {
          recordSpecifier(val, false);
        } else if (prevTok === '(' && (prevPrevTok === 'require' || prevPrevTok === 'import')) {
          recordSpecifier(val, false);
        }
        i = j + 1;
      } else {
        i = j;
      }
      prevPrevTok = prevTok;
      prevTok = 'STR';
      atStmtStart = false;
      continue;
    }
    if (ch === '`') {
      i++;
      let inTpl = true;
      while (inTpl && i < text.length) {
        const c = text[i];
        if (c === '\\') {
          i += 2;
        } else if (c === '`') {
          i++;
          inTpl = false;
        } else if (c === '$' && text[i + 1] === '{') {
          tplBraces.push(0);
          i += 2;
          inTpl = false;
        } else {
          i++;
        }
      }
      prevPrevTok = prevTok;
      prevTok = 'TPL';
      atStmtStart = false;
      continue;
    }
    if (ch === '{') {
      if (tplBraces.length) tplBraces[tplBraces.length - 1]++;
      prevPrevTok = prevTok;
      prevTok = '{';
      atStmtStart = false;
      i++;
      continue;
    }
    if (ch === '}') {
      if (tplBraces.length) {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          i++;
          while (i < text.length) {
            const c = text[i];
            if (c === '\\') {
              i += 2;
            } else if (c === '`') {
              i++;
              break;
            } else if (c === '$' && text[i + 1] === '{') {
              tplBraces.push(0);
              i += 2;
              break;
            } else {
              i++;
            }
          }
          prevPrevTok = prevTok;
          prevTok = 'TPL';
          atStmtStart = false;
          continue;
        }
        tplBraces[tplBraces.length - 1]--;
      }
      prevPrevTok = prevTok;
      prevTok = '}';
      atStmtStart = true;
      i++;
      continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$') {
      let j = i + 1;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) j++;
        else break;
      }
      const word = text.slice(i, j);
      if (atStmtStart || prevTok === ';') stmtStart = word;
      prevPrevTok = prevTok;
      prevTok = word;
      atStmtStart = false;
      i = j;
      continue;
    }
    if (ch === ';') {
      prevPrevTok = prevTok;
      prevTok = ';';
      stmtStart = '';
      atStmtStart = true;
      i++;
      continue;
    }
    prevPrevTok = prevTok;
    prevTok = ch;
    atStmtStart = false;
    i++;
  }
  return { localSpecifiers, localReExports, allSpecifiers, importsFramework };
}

function cachedScan(scans, filename, text) {
  if (scans?.has(filename)) return scans.get(filename);
  const info = scanImports(text);
  scans?.set(filename, info);
  return info;
}

// Check whether a JS/TS text has any line ending in `\` or any line with an odd backtick count
// (which indicates a possible multiline template literal where whitespace/blank lines matter).
function safeForJsWhitespaceNorm(text) {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    let lineEnd = end;
    if (lineEnd > start && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    if (lineEnd > start && text.charCodeAt(lineEnd - 1) === 92) return false;
    let ticks = 0;
    for (let k = start; k < lineEnd; k++) {
      if (text.charCodeAt(k) === 96) ticks++;
    }
    if (ticks & 1) return false;
    if (end === text.length) break;
    start = end + 1;
  }
  return true;
}

function splitNormalizedLines(text, trimNonBlank) {
  const raw = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (raw.length && raw[raw.length - 1] === '') raw.pop();
  if (!trimNonBlank) return raw;
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const trimmed = raw[i].trim();
    if (trimmed.length) out.push(trimmed);
  }
  return out;
}

// Strictly O(n) line-preservation check:
// Every line of `beforeText` must appear in order in `afterText`. Any removed or modified line
// immediately fails closed. Returns contiguous added hunks with surrounding context lines.
function alignPureAdditions(bLines, aLines, useSuffix) {
  let prefix = 0;
  const minLen = Math.min(bLines.length, aLines.length);
  while (prefix < minLen && bLines[prefix] === aLines[prefix]) prefix++;
  let suffix = 0;
  if (useSuffix) {
    while (suffix < minLen - prefix &&
      bLines[bLines.length - 1 - suffix] === aLines[aLines.length - 1 - suffix]) {
      suffix++;
    }
  }

  const bEnd = bLines.length - suffix;
  const aEnd = aLines.length - suffix;
  const hunks = [];

  if (prefix === bEnd) {
    if (prefix < aEnd) {
      hunks.push({
        lines: aLines.slice(prefix, aEnd),
        prevLine: prefix > 0 ? aLines[prefix - 1] : '',
        nextLine: aEnd < aLines.length ? aLines[aEnd] : '',
      });
    }
    return { ok: true, hunks };
  }

  let bi = prefix;
  let hunkStart = -1;
  for (let ai = prefix; ai < aEnd; ai++) {
    if (bi < bEnd && aLines[ai] === bLines[bi]) {
      if (hunkStart !== -1) {
        hunks.push({
          lines: aLines.slice(hunkStart, ai),
          prevLine: hunkStart > 0 ? aLines[hunkStart - 1] : '',
          nextLine: aLines[ai],
        });
        hunkStart = -1;
      }
      bi++;
    } else if (hunkStart === -1) {
      hunkStart = ai;
    }
  }
  if (bi < bEnd) {
    return { ok: false, reason: 'existing test lines modified or removed' };
  }
  if (hunkStart !== -1) {
    hunks.push({
      lines: aLines.slice(hunkStart, aEnd),
      prevLine: hunkStart > 0 ? aLines[hunkStart - 1] : '',
      nextLine: aEnd < aLines.length ? aLines[aEnd] : '',
    });
  }
  return { ok: true, hunks };
}

function extractPureAdditions(beforeText, afterText, allowWsNormalize, useSuffix = true) {
  const beforeStr = beforeText ?? '';
  const afterStr = afterText ?? '';
  if (beforeStr === afterStr) return { ok: true, hunks: [] };
  const trimNonBlank = Boolean(
    allowWsNormalize &&
    safeForJsWhitespaceNorm(beforeStr) &&
    safeForJsWhitespaceNorm(afterStr),
  );
  const bLines = splitNormalizedLines(beforeStr, trimNonBlank);
  const aLines = splitNormalizedLines(afterStr, trimNonBlank);
  if (aLines.length < bLines.length) {
    return { ok: false, reason: 'existing test lines modified or removed' };
  }
  return alignPureAdditions(bLines, aLines, useSuffix);
}

const jsRawBanned = /<!--|-->|eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|[\u2028\u2029]/i;
const jsLineContinuation = /\\[ \t]*(?:\n|$)/;
const jsTopLevelControlFlow = new Set([
  'return', 'if', 'else', 'switch', 'case', 'try', 'catch', 'finally',
  'throw', 'break', 'continue', 'while', 'for', 'do', 'with', 'debugger', 'yield',
]);
const jsRegexAfterKeywords = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'do', 'else', 'export', 'default', 'of',
]);

// Single-pass O(n) iterative JS/TS code scanner for added hunks and brand-new test files.
// Enforces balanced delimiters, closed strings/templates/regexes/comments, rejects unicode
// identifier escapes, and ensures no control-flow executes outside a newly created
// function/class/arrow body (when `forbidTopLevelControlFlow` is true).
function scanJsBlock(text, forbidTopLevelControlFlow) {
  if (jsRawBanned.test(text)) return { ok: false, reason: 'disallowed comment or directive' };
  if (jsLineContinuation.test(text)) return { ok: false, reason: 'line continuation backslash' };

  const out = [];
  const delimStack = [];
  let fnScopeDepth = 0;
  let regexAllowed = true;
  let prevTok = '';
  let inFnHeader = false;
  let inClassHeader = false;
  let inDeclare = false;
  let afterDot = false;
  let tplExprDepth = 0;

  const isIdentStart = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isIdentCont = c => isIdentStart(c) || (c >= 48 && c <= 57);

  function consumeTemplateText(start) {
    let j = start;
    out.push(' TPL ');
    while (j < text.length) {
      const c = text[j];
      if (c === '\\') {
        if (j + 1 >= text.length) return { ok: false, reason: 'unclosed escape in template' };
        j += 2;
      } else if (c === '`') {
        return { ok: true, nextIndex: j + 1, enteredExpr: false };
      } else if (c === '$' && text[j + 1] === '{') {
        out.push(' ( ');
        delimStack.push({ close: '}', isFnScope: false, isTplExpr: true, isClassBody: false });
        tplExprDepth++;
        regexAllowed = true;
        prevTok = '${';
        afterDot = false;
        return { ok: true, nextIndex: j + 2, enteredExpr: true };
      } else {
        j++;
      }
    }
    return { ok: false, reason: 'unclosed template literal' };
  }

  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const code = text.charCodeAt(i);

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      out.push(' ');
      i++;
      continue;
    }
    if (ch === '\n') {
      if (delimStack.length === 0) {
        inDeclare = false;
        if (prevTok !== ')' && prevTok !== '=>' && prevTok !== 'extends' && prevTok !== 'implements') {
          inFnHeader = false;
          inClassHeader = false;
        }
      }
      out.push('\n');
      i++;
      continue;
    }
    if (ch === '\\') {
      return { ok: false, reason: 'unicode or raw escape in code' };
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return { ok: false, reason: 'unclosed block comment' };
      out.push(' ');
      i = end + 2;
      continue;
    }
    if (ch === '*' && text[i + 1] === '/') {
      return { ok: false, reason: 'stray block comment close' };
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const c = text[j];
        if (c === '\\') {
          if (j + 1 >= text.length || text[j + 1] === '\n') {
            return { ok: false, reason: 'unclosed string literal' };
          }
          j += 2;
          continue;
        }
        if (c === '\n') break;
        if (c === quote) {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed string literal' };
      out.push(' STR ');
      i = j + 1;
      regexAllowed = false;
      prevTok = 'STR';
      afterDot = false;
      continue;
    }
    if (ch === '`') {
      const res = consumeTemplateText(i + 1);
      if (!res.ok) return res;
      i = res.nextIndex;
      if (!res.enteredExpr) {
        regexAllowed = false;
        prevTok = 'TPL';
        afterDot = false;
      }
      continue;
    }
    if (ch === '/' && regexAllowed) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < text.length) {
        const c = text[j];
        if (c === '\n') break;
        if (c === '\\') {
          if (j + 1 >= text.length || text[j + 1] === '\n') break;
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed regex literal' };
      j++;
      while (j < text.length && text[j] >= 'a' && text[j] <= 'z') j++;
      out.push(' REG ');
      i = j;
      regexAllowed = false;
      prevTok = 'REG';
      afterDot = false;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      if (forbidTopLevelControlFlow && ch === '(' && tplExprDepth > 0) {
        return { ok: false, reason: 'call or group inside template substitution' };
      }
      const close = ch === '(' ? ')' : (ch === '[' ? ']' : '}');
      let isFnScope = false;
      let isClassBody = false;
      if (ch === '{') {
        const enclosing = delimStack.length ? delimStack[delimStack.length - 1] : null;
        if (prevTok === '=>' || inFnHeader) {
          isFnScope = true;
          inFnHeader = false;
        } else if (inClassHeader) {
          isFnScope = true;
          isClassBody = true;
          inClassHeader = false;
        } else if (enclosing?.isClassBody) {
          isFnScope = true;
        }
      }
      delimStack.push({ close, isFnScope, isTplExpr: false, isClassBody });
      if (isFnScope) fnScopeDepth++;
      out.push(ch);
      i++;
      regexAllowed = true;
      prevTok = ch;
      afterDot = false;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const top = delimStack.pop();
      if (!top || top.close !== ch) return { ok: false, reason: 'unbalanced delimiter' };
      if (top.isFnScope) fnScopeDepth--;
      if (top.isTplExpr) {
        tplExprDepth--;
        out.push(' ) ');
        const res = consumeTemplateText(i + 1);
        if (!res.ok) return res;
        i = res.nextIndex;
        if (!res.enteredExpr) {
          regexAllowed = false;
          prevTok = 'TPL';
          afterDot = false;
        }
        continue;
      }
      out.push(ch);
      i++;
      regexAllowed = ch === '}';
      prevTok = ch;
      afterDot = false;
      continue;
    }
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < text.length && isIdentCont(text.charCodeAt(j))) j++;
      const word = text.slice(i, j);
      if (!afterDot) {
        if (forbidTopLevelControlFlow && fnScopeDepth === 0 && jsTopLevelControlFlow.has(word)) {
          return { ok: false, reason: 'control-flow keyword outside new function: ' + word };
        }
        if (forbidTopLevelControlFlow && word === 'class') {
          let k = j;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r' || text[k] === '\n')) k++;
          if (text[k] !== ':') {
            return { ok: false, reason: 'class declaration or expression in added hunk' };
          }
        }
        if (forbidTopLevelControlFlow && word === 'static') {
          let k = j;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r' || text[k] === '\n')) k++;
          if (text[k] === '{') {
            return { ok: false, reason: 'static initialization block in added hunk' };
          }
        }
        if (word === 'declare') inDeclare = true;
        else if (word === 'function' && !inDeclare) inFnHeader = true;
        else if (word === 'class' && !inDeclare) inClassHeader = true;
      }
      out.push(word);
      i = j;
      regexAllowed = !afterDot && jsRegexAfterKeywords.has(word);
      prevTok = word;
      afterDot = false;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < text.length && (isIdentCont(text.charCodeAt(j)) || text[j] === '.')) j++;
      out.push(text.slice(i, j));
      i = j;
      regexAllowed = false;
      prevTok = 'NUM';
      afterDot = false;
      continue;
    }
    if (ch === '=' && text[i + 1] === '>') {
      out.push('=>');
      i += 2;
      regexAllowed = true;
      prevTok = '=>';
      afterDot = false;
      continue;
    }
    if (ch === '?' && text[i + 1] === '.' && !(text.charCodeAt(i + 2) >= 48 && text.charCodeAt(i + 2) <= 57)) {
      out.push('?.');
      i += 2;
      regexAllowed = false;
      prevTok = '?.';
      afterDot = true;
      continue;
    }
    if (ch === ';') {
      inFnHeader = false;
      inClassHeader = false;
      inDeclare = false;
      out.push(';');
      i++;
      regexAllowed = true;
      prevTok = ';';
      afterDot = false;
      continue;
    }
    out.push(ch);
    i++;
    afterDot = ch === '.';
    regexAllowed = ch !== '.' && ch !== '!';
    prevTok = ch;
  }

  if (delimStack.length !== 0) return { ok: false, reason: 'unbalanced delimiter' };
  return { ok: true, codeOnly: out.join('') };
}

// Banned constructs in any added JS/TS test hunk (checked on comment/string-masked `codeOnly`).
// All patterns are strictly linear O(n) with no unbounded cross-token scans.
const jsBannedChecks = [
  [/(?:\.|\?\.)\s*(?:skip|skipIf|runIf|fixme|todo|fail|fails|only)\b/, 'skip/focus/fail modifier'],
  [/(?<![\w$.])(?:x(?:it|test|describe)|f(?:it|test|describe))\s*(?:\(|\?\.)/, 'x/f runner alias'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest|mock|sinon|Object|Reflect|process|globalThis|global|window|self)\s*(?:\?\.)?\s*\[/, 'computed runner/global access'],
  [/\]\s*(?:\?\.)?\s*\(/, 'computed property invocation'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)\s+(?:as|satisfies)\b/, 'type cast on runner/assertion'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|vi|jest)\s*\?\./, 'optional chain on runner'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)(?:\s*\.\s*[\w$]+){0,4}\s*\.\s*(?:call|apply|bind)\s*\(/, 'reflective runner invocation'],
  [/(?<![\w$.])expect\s*(?:\.|\?\.)\s*(?:extend|addSnapshotSerializer|addEqualityTesters|setState)\b/, 'expect mutation/config API'],
  [/(?<![\w$.])(?:vi|jest|mock|sinon)\s*(?:\.|\?\.)\s*(?:setConfig|retryTimes|setTimeout|mock|doMock|unmock|spyOn|stubGlobal|stubEnv|resetModules|useFakeTimers|useRealTimers|clearAllMocks|resetAllMocks|restoreAllMocks|mockObject|disableAutomock|enableAutomock|dontMock|setMock|hoisted|unstable_mockModule|setSystemTime|module|stub|replace)\b/, 'runner config/mock/spy API'],
  [/(?<![\w$.])(?:test|it|describe|suite)(?:\s*\.\s*[\w$]+){0,3}\s*(?:\.|\?\.)\s*(?:setTimeout|use|configure|slow|extend)\b/, 'runner timeout/config API'],
  [/(?<![\w$.])(?:globalThis|global|window|self)\b/, 'global object access'],
  [/(?<![\w$.])process\s*(?:\.|\?\.)\s*(?:env|exit|abort|kill|chdir)\b/, 'process env/exit access'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)\s*=(?!=)/, 'runner/assertion reassignment'],
  [/\b(?:const|let|var|function|class)\s+(?:test|it|describe|suite|expect|assert|vi|jest)\b/, 'runner/assertion shadowing'],
  [/(?<![=<>!])=\s*(?:test|it|describe|suite|expect|assert|vi|jest|process)\b/, 'runner/process aliasing'],
  [/\}\s*\)\s*\(/, 'immediately invoked function expression'],
  [/(?<![\w$.])(?:beforeAll|beforeEach|afterAll|afterEach)\s*\(/, 'lifecycle hook addition'],
  [/\b(?:Object\s*\.\s*(?:defineProperty|defineProperties|assign|setPrototypeOf)|Reflect\b|Proxy\b|eval\b|Function\b|require\b|delete\b)/, 'dynamic/metaprogramming construct'],
  [/(?<![\w$.])import\s*\(/, 'dynamic import'],
  [/\b(?:__proto__|prototype)\b/, 'prototype mutation/access'],
  [/(?:\.|\?\.)\s*constructor\b/, 'constructor property access'],
  [/\b(?:export\s+default|defineConfig\s*\(|testIgnore|testPathIgnorePatterns|testMatch|testRegex|grepInvert|passWithNoTests)\b/, 'config/selection construct'],
];

const jsNewFileBannedChecks = [
  [/(?:\.|\?\.)\s*(?:skip|skipIf|runIf|fixme|todo|fail|fails|only)\b/, 'skip/focus/fail modifier'],
  [/(?<![\w$.])(?:x(?:it|test|describe)|f(?:it|test|describe))\s*(?:\(|\?\.)/, 'x/f runner alias'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest|globalThis|global|window|self)\s*(?:\?\.)?\s*\[/, 'computed runner/global access'],
  [/(?<![\w$.])(?:test|it|describe|suite)\s*\?\./, 'optional chain on runner'],
  [/(?<![\w$.])expect\s*(?:\.|\?\.)\s*(?:extend|addSnapshotSerializer|addEqualityTesters|setState)\b/, 'expect mutation/config API'],
  [/(?<![\w$.])(?:vi|jest)\s*(?:\.|\?\.)\s*(?:setConfig|retryTimes)\b/, 'runner config API'],
  [/(?<![\w$.])(?:globalThis|global|window|self)\s*(?:\.|\?\.)\s*(?:test|it|describe|suite|expect|assert|vi|jest)\b/, 'global runner mutation'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert)\s*=(?!=)/, 'runner/assertion reassignment'],
  [/\b(?:testIgnore|testPathIgnorePatterns|testMatch|testRegex|grepInvert|passWithNoTests)\b/, 'config/selection construct'],
];

const jsProtectedNames = new Set([
  'test', 'it', 'describe', 'suite', 'expect', 'assert', 'vi', 'jest', 'sinon', 'mock',
  'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
  'globalThis', 'global', 'window', 'self', 'process', 'require', 'module', 'exports',
  'Object', 'Reflect', 'Proxy', 'Function', 'eval', 'Array', 'String', 'Number', 'Boolean',
  'Promise', 'JSON', 'Math', 'Date', 'RegExp', 'Error', 'Map', 'Set', 'Symbol', 'console',
  'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'undefined', 'NaN', 'Infinity',
]);
const jsExpectAllowedProps = new Set([
  'soft', 'poll', 'assertions', 'hasAssertions', 'any', 'anything',
  'arrayContaining', 'objectContaining', 'stringContaining', 'stringMatching', 'closeTo', 'not',
]);
const jsRunnerAllowedProps = new Set([
  'concurrent', 'sequential', 'serial', 'parallel', 'each', 'describe', 'step',
]);
const jsBannedCallRoots = new Set([
  'test', 'it', 'describe', 'suite', 'expect', 'assert', 'vi', 'jest', 'sinon', 'mock',
  'Reflect', 'Proxy', 'Function', 'eval', 'require', 'import', 'process',
  'globalThis', 'global', 'window', 'self', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
]);
const jsBannedCallMethods = new Set([
  'call', 'apply', 'bind', 'extend', 'addSnapshotSerializer', 'addEqualityTesters', 'setState',
  'setConfig', 'retryTimes', 'setTimeout', 'use', 'configure', 'slow',
  'mock', 'doMock', 'unmock', 'spyOn', 'stubGlobal', 'stubEnv', 'resetModules',
  'useFakeTimers', 'useRealTimers', 'clearAllMocks', 'resetAllMocks', 'restoreAllMocks',
  'defineProperty', 'defineProperties', 'assign', 'setPrototypeOf', 'skip', 'skipIf', 'runIf',
  'fixme', 'todo', 'fail', 'fails', 'only',
]);
const jsAssignOps = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=',
]);
const jsBinaryOps = new Set([
  '+', '-', '*', '/', '%', '**', '==', '!=', '===', '!==', '<', '<=', '>', '>=',
  '&&', '||', '??', '&', '|', '^', '<<', '>>', '>>>', 'in', 'instanceof',
]);
const jsUnaryOps = new Set(['!', '+', '-', '~', 'typeof', 'await']);

// Single-pass O(n) collector of all identifier tokens in `beforeText` outside comments and string literals.
function collectJsIdentifiers(text) {
  const ids = new Set();
  if (typeof text !== 'string' || !text.length) return ids;
  const tplBraces = [];
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        if (text[i] === '\\') i += 2;
        else if (text[i] === q) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '`') {
          i++;
          break;
        } else if (text[i] === '$' && text[i + 1] === '{') {
          tplBraces.push(0);
          i += 2;
          break;
        } else i++;
      }
      continue;
    }
    if (ch === '{') {
      if (tplBraces.length) tplBraces[tplBraces.length - 1]++;
      i++;
      continue;
    }
    if (ch === '}') {
      if (tplBraces.length) {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          i++;
          while (i < text.length) {
            if (text[i] === '\\') i += 2;
            else if (text[i] === '`') {
              i++;
              break;
            } else if (text[i] === '$' && text[i + 1] === '{') {
              tplBraces.push(0);
              i += 2;
              break;
            } else i++;
          }
          continue;
        }
        tplBraces[tplBraces.length - 1]--;
      }
      i++;
      continue;
    }
    const code = text.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) {
      let j = i + 1;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) j++;
        else break;
      }
      ids.add(text.slice(i, j));
      i = j;
      continue;
    }
    i++;
  }
  return ids;
}

const OK = { ok: true };
const OK_LIT = { ok: true, callable: false, forbidCall: true };
const jsSensitiveTokens = new Set(['expect', 'vi', 'jest', 'test', 'it', 'describe', 'suite', 'assert', 'process']);
const tsStopCommaEq = new Set([',', '=']);
const tsStopBraceSemi = new Set(['{', ';']);
const tsStopEqCommaSemi = new Set(['=', ',', ';']);
const tsStopEqComma = new Set(['=', ',']);
const tsStopBrace = new Set(['{']);
const tsStopArrow = new Set([',', ';', ')', ']', '}']);
const tsStopSuffix = new Set([
  ',', ';', ')', ']', '}', '?', ':',
  '+', '-', '*', '/', '%', '**', '==', '!=', '===', '!==', '<=', '>=',
  '&&', '||', '??', '^', '<<', '>>', '>>>', 'in', 'instanceof',
]);

// Single-pass O(n) tokenizer + delimiter matcher for already-scanned `codeOnly` JS/TS statements.
function tokenizeJsCodeOnly(codeOnly) {
  const tokens = [];
  let hasSensitive = false;
  let assignCount = 0;
  let hasUpdate = false;
  let hasDelim = false;
  const len = codeOnly.length;

  for (let i = 0; i < len;) {
    const ch = codeOnly[i];
    const code = codeOnly.charCodeAt(i);
    if (code === 32 || code === 9 || code === 13 || code === 10) {
      i++;
      continue;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) {
      let j = i + 1;
      while (j < len) {
        const c = codeOnly.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) j++;
        else break;
      }
      const word = codeOnly.slice(i, j);
      if (!hasSensitive && jsSensitiveTokens.has(word)) hasSensitive = true;
      tokens.push({ type: 'id', value: word });
      i = j;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < len) {
        const c = codeOnly.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46) j++;
        else break;
      }
      tokens.push({ type: 'num', value: codeOnly.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === ')' || ch === ']' || ch === '}') {
      hasDelim = true;
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    if (ch === ';' || ch === ',' || ch === ':' || ch === '~') {
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    const next = i + 1 < len ? codeOnly[i + 1] : '';
    const next2 = i + 2 < len ? codeOnly[i + 2] : '';
    let op = ch;
    if (ch === '=') {
      if (next === '=' && next2 === '=') op = '===';
      else if (next === '=') op = '==';
      else if (next === '>') op = '=>';
    } else if (ch === '!') {
      if (next === '=' && next2 === '=') op = '!==';
      else if (next === '=') op = '!=';
    } else if (ch === '+') {
      if (next === '+') op = '++';
      else if (next === '=') op = '+=';
    } else if (ch === '-') {
      if (next === '-') op = '--';
      else if (next === '=') op = '-=';
    } else if (ch === '*') {
      if (next === '*' && next2 === '=') op = '**=';
      else if (next === '*') op = '**';
      else if (next === '=') op = '*=';
    } else if (ch === '/' || ch === '%' || ch === '^') {
      if (next === '=') op = ch + '=';
    } else if (ch === '&' || ch === '|') {
      if (next === ch && next2 === '=') op = ch + ch + '=';
      else if (next === ch) op = ch + ch;
      else if (next === '=') op = ch + '=';
    } else if (ch === '?') {
      if (next === '?' && next2 === '=') op = '??=';
      else if (next === '?') op = '??';
      else if (next === '.') op = '?.';
    } else if (ch === '<') {
      if (next === '<' && next2 === '=') op = '<<=';
      else if (next === '<') op = '<<';
      else if (next === '=') op = '<=';
    } else if (ch === '>') {
      if (next === '>' && next2 === '>' && codeOnly[i + 3] === '=') op = '>>>=';
      else if (next === '>' && next2 === '>') op = '>>>';
      else if (next === '>' && next2 === '=') op = '>>=';
      else if (next === '>') op = '>>';
      else if (next === '=') op = '>=';
    } else if (ch === '.') {
      if (next === '.' && next2 === '.') op = '...';
    }
    if (op === '++' || op === '--') hasUpdate = true;
    else if (op === '=' || (op.length >= 2 && op[op.length - 1] === '=' && op !== '==' && op !== '===' && op !== '!=' && op !== '!==' && op !== '<=' && op !== '>=')) {
      assignCount++;
    }
    tokens.push({ type: op.length > 1 ? 'op' : 'punc', value: op });
    i += op.length;
  }

  let match = null;
  if (hasDelim) {
    match = buildDelimMap(tokens);
    if (!match) return null;
  }
  return { tokens, match, hasSensitive, assignCount, hasUpdate };
}

// Single-pass O(T) matching map for balanced `()`, `[]`, `{}` in a token stream.
function buildDelimMap(tokens) {
  const match = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') stack.push(i);
    else if (v === ')' || v === ']' || v === '}') {
      if (!stack.length) return null;
      const open = stack.pop();
      match[open] = i;
      match[i] = open;
    }
  }
  return stack.length ? null : match;
}

function isObjectKeyPosition(tokens, idx) {
  const prev = idx > 0 ? tokens[idx - 1].value : '';
  const next = idx + 1 < tokens.length ? tokens[idx + 1].value : '';
  return (prev === '{' || prev === ',') && next === ':';
}

// Skip balanced `<...>` generic type arguments at `start` if closed by `>` within type syntax.
function matchGenericAngle(tokens, start, failedLimitRef) {
  if (start >= tokens.length || tokens[start].value !== '<') return -1;
  if (failedLimitRef && start < failedLimitRef.value) return -1;
  let depth = 0;
  let parenDepth = 0;
  for (let i = start; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === ';') {
      if (failedLimitRef && i > failedLimitRef.value) failedLimitRef.value = i;
      return -1;
    }
    if (v === '(' || v === '[' || v === '{') parenDepth++;
    else if (v === ')' || v === ']' || v === '}') {
      if (parenDepth === 0) return -1;
      parenDepth--;
    } else if (parenDepth === 0) {
      if (v === '<') depth++;
      else if (v === '>') {
        depth--;
        if (depth === 0) return i;
      } else if (v === '>>') {
        depth -= 2;
        if (depth <= 0) return -1;
      } else if (v === '&&' || v === '||' || v === '==' || v === '!=' || v === '===' || v === '!==' ||
        v === '+' || v === '-' || v === '*' || v === '/' || v === '=') {
        return -1;
      }
    }
  }
  if (failedLimitRef) failedLimitRef.value = tokens.length;
  return -1;
}

// Strict O(T) token-level check forbidding bare aliasing and non-allowlisted APIs on expect/vi/jest/runner/process.
function checkJsTokensSecurity(tokens, match) {
  const failLimit = { value: -1 };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'id') continue;
    const prev = i > 0 ? tokens[i - 1].value : '';
    const afterDot = prev === '.' || prev === '?.';
    if (afterDot || isObjectKeyPosition(tokens, i)) continue;
    const next = i + 1 < tokens.length ? tokens[i + 1].value : '';

    if (tok.value === 'expect') {
      if (next === '(') continue;
      if (next === '.' && i + 2 < tokens.length && tokens[i + 2].type === 'id' &&
        jsExpectAllowedProps.has(tokens[i + 2].value)) {
        if (tokens[i + 2].value === 'not') {
          if (i + 4 < tokens.length && tokens[i + 3].value === '.' && tokens[i + 4].type === 'id' &&
            jsExpectAllowedProps.has(tokens[i + 4].value)) continue;
          return { ok: false, reason: 'disallowed expect.not property' };
        }
        continue;
      }
      return { ok: false, reason: 'disallowed expect API or aliasing' };
    }

    if (tok.value === 'vi' || tok.value === 'jest') {
      if (next === '.' && i + 3 < tokens.length && tokens[i + 2].value === 'fn') {
        const afterFn = tokens[i + 3].value;
        if (afterFn === '(') continue;
        if (afterFn === '<') {
          const close = matchGenericAngle(tokens, i + 3, failLimit);
          if (close >= 0 && close + 1 < tokens.length && tokens[close + 1].value === '(') continue;
        }
      }
      return { ok: false, reason: 'disallowed ' + tok.value + ' API or aliasing' };
    }

    if (tok.value === 'test' || tok.value === 'it' || tok.value === 'describe' || tok.value === 'suite') {
      let cur = i + 1;
      let valid = false;
      let steps = 0;
      while (cur < tokens.length && steps < 6) {
        steps++;
        if (tokens[cur].value === '(') {
          valid = true;
          break;
        }
        if (tokens[cur].value === '.' && cur + 1 < tokens.length && tokens[cur + 1].type === 'id' &&
          jsRunnerAllowedProps.has(tokens[cur + 1].value)) {
          const prop = tokens[cur + 1].value;
          cur += 2;
          if (prop === 'each') {
            if (cur < tokens.length && tokens[cur].value === '<') {
              const close = matchGenericAngle(tokens, cur, failLimit);
              if (close < 0) break;
              cur = close + 1;
            }
            if (cur < tokens.length && tokens[cur].value === '(' && match[cur] >= 0) {
              cur = match[cur] + 1;
            }
          }
          continue;
        }
        break;
      }
      if (!valid) return { ok: false, reason: 'disallowed runner API or aliasing: ' + tok.value };
    }

    if (tok.value === 'assert') {
      if (next === '(') continue;
      if (next === '.' && i + 3 < tokens.length && tokens[i + 2].type === 'id' &&
        !jsBannedCallMethods.has(tokens[i + 2].value) && tokens[i + 2].value !== 'prototype' &&
        tokens[i + 2].value !== '__proto__' && tokens[i + 2].value !== 'constructor' &&
        tokens[i + 3].value === '(') continue;
      return { ok: false, reason: 'disallowed assert API or aliasing' };
    }

    if (tok.value === 'process') {
      if (next === '.' && i + 2 < tokens.length && tokens[i + 2].type === 'id' &&
        !['env', 'exit', 'abort', 'kill', 'chdir', 'binding', 'dlopen'].includes(tokens[i + 2].value)) {
        continue;
      }
      return { ok: false, reason: 'disallowed process access or aliasing' };
    }
  }
  return { ok: true };
}

// Extract bound identifier names from a binding pattern (`x`, `{ a, b: c }`, `[a, ...b]`).
// Returns `{ ok, next, names, safeAssignIndices }` in strictly O(T).
function extractBindingPattern(tokens, start, match, depth, safeAssignIndices, names) {
  if (depth > 32 || start >= tokens.length) return { ok: false, reason: 'invalid binding pattern' };
  const tok = tokens[start];
  if (tok.type === 'id') {
    names.push(tok.value);
    return { ok: true, next: start + 1 };
  }
  if (tok.value === '{') {
    const close = match[start];
    if (close < 0) return { ok: false, reason: 'unbalanced object destructuring' };
    let i = start + 1;
    while (i < close) {
      if (tokens[i].value === ',') {
        i++;
        continue;
      }
      if (tokens[i].value === '[') return { ok: false, reason: 'computed key in destructuring' };
      if (tokens[i].value === '...') {
        if (i + 1 >= close || tokens[i + 1].type !== 'id') return { ok: false, reason: 'invalid rest binding' };
        names.push(tokens[i + 1].value);
        i += 2;
      } else {
        const key = tokens[i];
        if (key.type !== 'id' && key.type !== 'num') return { ok: false, reason: 'invalid destructuring key' };
        if (i + 1 < close && tokens[i + 1].value === ':') {
          const sub = extractBindingPattern(tokens, i + 2, match, depth + 1, safeAssignIndices, names);
          if (!sub.ok) return sub;
          i = sub.next;
        } else {
          if (key.type !== 'id') return { ok: false, reason: 'invalid shorthand binding' };
          names.push(key.value);
          i++;
        }
        if (i < close && tokens[i].value === '=') {
          if (safeAssignIndices) safeAssignIndices.add(i);
          i++;
          let d = 0;
          while (i < close) {
            const v = tokens[i].value;
            if (v === '(' || v === '[' || v === '{') d++;
            else if (v === ')' || v === ']' || v === '}') d--;
            else if (d === 0 && v === ',') break;
            i++;
          }
        }
      }
      if (i < close && tokens[i].value === ',') i++;
      else if (i < close) return { ok: false, reason: 'unexpected token in object destructuring' };
    }
    return { ok: true, next: close + 1 };
  }
  if (tok.value === '[') {
    const close = match[start];
    if (close < 0) return { ok: false, reason: 'unbalanced array destructuring' };
    let i = start + 1;
    while (i < close) {
      if (tokens[i].value === ',') {
        i++;
        continue;
      }
      if (tokens[i].value === '...') i++;
      const sub = extractBindingPattern(tokens, i, match, depth + 1, safeAssignIndices, names);
      if (!sub.ok) return sub;
      i = sub.next;
      if (i < close && tokens[i].value === '=') {
        if (safeAssignIndices) safeAssignIndices.add(i);
        i++;
        let d = 0;
        while (i < close) {
          const v = tokens[i].value;
          if (v === '(' || v === '[' || v === '{') d++;
          else if (v === ')' || v === ']' || v === '}') d--;
          else if (d === 0 && v === ',') break;
          i++;
        }
      }
      if (i < close && tokens[i].value === ',') i++;
      else if (i < close) return { ok: false, reason: 'unexpected token in array destructuring' };
    }
    return { ok: true, next: close + 1 };
  }
  return { ok: false, reason: 'unsupported binding pattern' };
}

// Skip a TS type annotation starting at `start` (after `:`, `as`, or `satisfies`).
function skipTsType(tokens, start, match, stopTokens, stopAtArrow) {
  let i = start;
  let angle = 0;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (angle === 0 && stopTokens.has(v)) break;
    if (angle === 0 && stopAtArrow && v === '=>') break;
    if (v === '(' || v === '[' || v === '{') {
      const close = match[i];
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (v === ')' || v === ']' || v === '}') break;
    if (v === '<') angle++;
    else if (v === '>') {
      if (angle === 0) break;
      angle--;
    } else if (v === '>>') {
      if (angle < 2) break;
      angle -= 2;
    }
    i++;
  }
  return i;
}

// Collect parameter names from `(param1, param2 = default)` into `paramNames`, marking default `=` safe.
function collectParamNames(tokens, openParen, match, safeAssignIndices, paramNames) {
  const close = match[openParen];
  if (close < 0) return;
  let i = openParen + 1;
  while (i < close) {
    if (tokens[i].value === ',') {
      i++;
      continue;
    }
    if (tokens[i].value === '...') i++;
    const extracted = extractBindingPattern(tokens, i, match, 0, safeAssignIndices, paramNames);
    if (!extracted.ok) {
      let d = 0;
      while (i < close) {
        const v = tokens[i].value;
        if (v === '(' || v === '[' || v === '{') d++;
        else if (v === ')' || v === ']' || v === '}') d--;
        else if (d === 0 && v === ',') break;
        i++;
      }
      continue;
    }
    i = extracted.next;
    if (i < close && tokens[i].value === '?') i++;
    if (i < close && tokens[i].value === ':') {
      i = skipTsType(tokens, i + 1, match, tsStopCommaEq, false);
      if (i < 0) return;
    }
    if (i < close && tokens[i].value === '=') {
      safeAssignIndices.add(i);
      i++;
      let d = 0;
      while (i < close) {
        const v = tokens[i].value;
        if (v === '(' || v === '[' || v === '{') d++;
        else if (v === ')' || v === ']' || v === '}') d--;
        else if (d === 0 && v === ',') break;
        i++;
      }
    }
  }
}

// Single-pass O(T) check ensuring no statement or new function mutates outer/existing bindings.
function checkJsNoOuterMutation(tokInfo) {
  const { tokens, match, assignCount, hasUpdate } = tokInfo;
  if (!assignCount && !hasUpdate) return OK;
  if (assignCount === 1 && !hasUpdate && tokens.length >= 3 &&
    (tokens[0].value === 'const' || tokens[0].value === 'let' || tokens[0].value === 'var') &&
    tokens[1].type === 'id' && tokens[2].value === '=') {
    return OK;
  }
  const safeAssignIndices = new Set();
  const scopePushAtBrace = new Map();
  const scopeDecls = [new Set()];
  const braceScopePop = new Set();
  const failLimit = { value: -1 };

  // Pre-pass 1: locate function/arrow scopes and declaration initializers.
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    const prev = i > 0 ? tokens[i - 1].value : '';
    if (prev === '.' || prev === '?.') continue;
    if (v === 'function') {
      let cur = i + 1;
      if (cur < tokens.length && tokens[cur].value === '*') cur++;
      const params = [];
      if (cur < tokens.length && tokens[cur].type === 'id') {
        params.push(tokens[cur].value);
        cur++;
      }
      if (cur < tokens.length && tokens[cur].value === '<') {
        const closeAngle = matchGenericAngle(tokens, cur, failLimit);
        if (closeAngle >= 0) cur = closeAngle + 1;
      }
      if (cur < tokens.length && tokens[cur].value === '(' && match && match[cur] >= 0) {
        collectParamNames(tokens, cur, match, safeAssignIndices, params);
        cur = match[cur] + 1;
        if (cur < tokens.length && tokens[cur].value === ':') {
          cur = skipTsType(tokens, cur + 1, match, tsStopBraceSemi, false);
        }
        if (cur >= 0 && cur < tokens.length && tokens[cur].value === '{') {
          scopePushAtBrace.set(cur, params);
        }
      }
    } else if (v === '=>') {
      const params = [];
      if (i > 0 && tokens[i - 1].type === 'id') {
        params.push(tokens[i - 1].value);
      } else {
        // Walk back past optional `: RetType` to the parameter `)`.
        let p = i - 1;
        while (p >= 0 && tokens[p].value !== ')' && tokens[p].value !== ';' && tokens[p].value !== '{') p--;
        if (p >= 0 && tokens[p].value === ')' && match && match[p] >= 0) {
          collectParamNames(tokens, match[p], match, safeAssignIndices, params);
        }
      }
      if (i + 1 < tokens.length && tokens[i + 1].value === '{') {
        scopePushAtBrace.set(i + 1, params);
      }
    }
  }

  // Pass 2: walk tokens tracking active function scopes and checking all assignments/updates.
  const isLocal = name => {
    for (let s = scopeDecls.length - 1; s >= 1; s--) {
      if (scopeDecls[s].has(name)) return true;
    }
    return false;
  };

  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    const prev = i > 0 ? tokens[i - 1].value : '';
    if (v === '{' && scopePushAtBrace.has(i)) {
      scopeDecls.push(new Set(scopePushAtBrace.get(i)));
      if (match && match[i] >= 0) braceScopePop.add(match[i]);
      continue;
    }
    if (v === '}' && braceScopePop.has(i)) {
      scopeDecls.pop();
      continue;
    }
    if (prev !== '.' && prev !== '?.' && (v === 'const' || v === 'let' || v === 'var')) {
      let cur = i + 1;
      const curScope = scopeDecls[scopeDecls.length - 1];
      while (cur < tokens.length) {
        const names = [];
        const pat = extractBindingPattern(tokens, cur, match, 0, safeAssignIndices, names);
        if (!pat.ok) break;
        for (const n of names) curScope.add(n);
        cur = pat.next;
        if (cur < tokens.length && tokens[cur].value === '!') cur++;
        if (cur < tokens.length && tokens[cur].value === ':') {
          cur = skipTsType(tokens, cur + 1, match, tsStopEqCommaSemi, false);
          if (cur < 0) break;
        }
        if (cur < tokens.length && tokens[cur].value === '=') {
          safeAssignIndices.add(cur);
          cur++;
          let d = 0;
          while (cur < tokens.length) {
            const tv = tokens[cur].value;
            if (tv === '(' || tv === '[' || tv === '{') d++;
            else if (tv === ')' || tv === ']' || tv === '}') {
              if (d === 0) break;
              d--;
            } else if (d === 0 && tv === '<') {
              const closeAngle = matchGenericAngle(tokens, cur, failLimit);
              if (closeAngle >= 0) {
                cur = closeAngle + 1;
                continue;
              }
            } else if (d === 0 && (tv === ',' || tv === ';')) break;
            cur++;
          }
        }
        if (cur < tokens.length && tokens[cur].value === ',') {
          cur++;
          continue;
        }
        break;
      }
      continue;
    }
    if (prev !== '.' && prev !== '?.' && v === 'function' && i + 1 < tokens.length && tokens[i + 1].type === 'id') {
      scopeDecls[scopeDecls.length - 1].add(tokens[i + 1].value);
      continue;
    }
    if (prev !== '.' && prev !== '?.' && v === 'catch' && i + 1 < tokens.length && tokens[i + 1].value === '(' &&
      match && match[i + 1] >= 0) {
      const catchParams = [];
      collectParamNames(tokens, i + 1, match, safeAssignIndices, catchParams);
      const afterParen = match[i + 1] + 1;
      if (afterParen < tokens.length && tokens[afterParen].value === '{') {
        scopePushAtBrace.set(afterParen, catchParams);
      }
      continue;
    }

    if (jsAssignOps.has(v)) {
      if (safeAssignIndices.has(i)) continue;
      // Walk backward to locate root LHS identifier of `root`, `root.a`, `root[i]`.
      let lhs = i - 1;
      if (lhs < 0) return { ok: false, reason: 'unexpected assignment operator' };
      if (tokens[lhs].value === '}') return { ok: false, reason: 'destructuring assignment not allowed' };
      while (lhs >= 0) {
        if (tokens[lhs].value === ']' && match && match[lhs] >= 0) {
          lhs = match[lhs] - 1;
          continue;
        }
        if (tokens[lhs].type === 'id' && lhs > 0 && (tokens[lhs - 1].value === '.' || tokens[lhs - 1].value === '?.')) {
          lhs -= 2;
          continue;
        }
        break;
      }
      if (lhs < 0 || tokens[lhs].type !== 'id') {
        return { ok: false, reason: 'unsupported assignment target' };
      }
      const rootName = tokens[lhs].value;
      if (!isLocal(rootName)) {
        return { ok: false, reason: 'mutation of outer or existing binding: ' + rootName };
      }
      continue;
    }

    if (v === '++' || v === '--') {
      let target = -1;
      if (i > 0 && (tokens[i - 1].type === 'id' || tokens[i - 1].value === ']')) target = i - 1;
      else if (i + 1 < tokens.length && tokens[i + 1].type === 'id') target = i + 1;
      if (target < 0) return { ok: false, reason: 'unsupported update operator' };
      let lhs = target;
      while (lhs >= 0) {
        if (tokens[lhs].value === ']' && match && match[lhs] >= 0) {
          lhs = match[lhs] - 1;
          continue;
        }
        if (tokens[lhs].type === 'id' && lhs > 0 && (tokens[lhs - 1].value === '.' || tokens[lhs - 1].value === '?.')) {
          lhs -= 2;
          continue;
        }
        break;
      }
      if (lhs < 0 || tokens[lhs].type !== 'id' || !isLocal(tokens[lhs].value)) {
        return { ok: false, reason: 'mutation of outer or existing binding via update operator' };
      }
    }
  }
  return { ok: true };
}

// Module-scope helpers for strict linear O(T) initializer allowlist validation (zero per-statement closure allocation).
function initIsArrowAt(state, idx) {
  const { tokens, match, end } = state;
  if (idx >= end) return -1;
  let cur = idx;
  if (tokens[cur].value === 'async') cur++;
  if (cur >= end) return -1;
  if (tokens[cur].value === '<') {
    const close = matchGenericAngle(tokens, cur, state.failLimit);
    if (close < 0 || close + 1 >= end) return -1;
    cur = close + 1;
  }
  if (tokens[cur].type === 'id' && cur + 1 < end && tokens[cur + 1].value === '=>') {
    return cur + 1;
  }
  if (tokens[cur].value === '(' && match && match[cur] >= 0 && match[cur] < end) {
    let after = match[cur] + 1;
    if (after < end && tokens[after].value === ':') {
      after = skipTsType(tokens, after + 1, match, tsStopArrow, true);
      if (after < 0) return -1;
    }
    if (after < end && tokens[after].value === '=>') return after;
  }
  return -1;
}

function initParseExpr(state, depth) {
  if (depth > 64) return { ok: false, reason: 'expression nesting too deep' };
  const left = initParseBinary(state, depth + 1);
  if (!left.ok) return left;
  if (state.pos < state.end && state.tokens[state.pos].value === '?') {
    state.pos++;
    const cons = initParseExpr(state, depth + 1);
    if (!cons.ok) return cons;
    if (state.pos >= state.end || state.tokens[state.pos].value !== ':') {
      return { ok: false, reason: 'incomplete ternary expression' };
    }
    state.pos++;
    return initParseExpr(state, depth + 1);
  }
  return OK;
}

function initParseBinary(state, depth) {
  if (depth > 64) return { ok: false, reason: 'expression nesting too deep' };
  const first = initParseTsSuffix(state, depth + 1);
  if (!first.ok) return first;
  while (state.pos < state.end && jsBinaryOps.has(state.tokens[state.pos].value)) {
    state.pos++;
    const right = initParseTsSuffix(state, depth + 1);
    if (!right.ok) return right;
  }
  return OK;
}

function initParseTsSuffix(state, depth) {
  const base = initParseUnary(state, depth + 1);
  if (!base.ok) return base;
  const { tokens, match } = state;
  while (state.pos < state.end && (tokens[state.pos].value === 'as' || tokens[state.pos].value === 'satisfies')) {
    state.pos++;
    const next = skipTsType(tokens, state.pos, match, tsStopSuffix, false);
    if (next <= state.pos) return { ok: false, reason: 'invalid TypeScript type assertion' };
    state.pos = Math.min(next, state.end);
  }
  return OK;
}

function initParseUnary(state, depth) {
  if (depth > 64) return { ok: false, reason: 'expression nesting too deep' };
  while (state.pos < state.end && jsUnaryOps.has(state.tokens[state.pos].value)) {
    state.pos++;
  }
  return initParsePostfix(state, depth + 1);
}

function initParsePostfix(state, depth) {
  if (depth > 64) return { ok: false, reason: 'expression nesting too deep' };
  const prim = initParsePrimary(state, depth + 1);
  if (!prim.ok) return prim;
  const { tokens, match } = state;
  let callable = prim.callable;
  let rootIdent = prim.rootIdent;
  let lastProp = prim.lastProp;
  let forbidCall = prim.forbidCall;

  while (state.pos < state.end) {
    const v = tokens[state.pos].value;
    if (v === '.' || v === '?.') {
      if (state.pos + 1 >= state.end || tokens[state.pos + 1].type !== 'id') {
        return { ok: false, reason: 'invalid member access in initializer' };
      }
      const prop = tokens[state.pos + 1].value;
      if (prop === '__proto__' || prop === 'prototype' || prop === 'constructor') {
        return { ok: false, reason: 'disallowed property in initializer: ' + prop };
      }
      lastProp = prop;
      callable = true;
      forbidCall = false;
      state.pos += 2;
      continue;
    }
    if (v === '[') {
      const close = match ? match[state.pos] : -1;
      if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced index expression' };
      state.pos++;
      const savedEnd = state.end;
      state.end = close;
      const idxRes = initParseExpr(state, depth + 1);
      state.end = savedEnd;
      if (!idxRes.ok) return idxRes;
      if (state.pos !== close) return { ok: false, reason: 'unexpected token in index expression' };
      state.pos = close + 1;
      callable = false;
      forbidCall = true;
      continue;
    }
    if (v === '<' && callable && !forbidCall) {
      const closeAngle = matchGenericAngle(tokens, state.pos, state.failLimit);
      if (closeAngle >= 0 && closeAngle + 1 < state.end && tokens[closeAngle + 1].value === '(') {
        state.pos = closeAngle + 1;
        continue;
      }
      break;
    }
    if (v === '(') {
      if (forbidCall || !callable) {
        return { ok: false, reason: 'immediately invoked or non-plain call in initializer' };
      }
      const isAllowedViJestFn = (rootIdent === 'vi' || rootIdent === 'jest') && lastProp === 'fn';
      if (!isAllowedViJestFn && rootIdent && jsBannedCallRoots.has(rootIdent)) {
        return { ok: false, reason: 'disallowed runner/global call in initializer: ' + rootIdent };
      }
      if (rootIdent === 'Object' && ['defineProperty', 'defineProperties', 'assign', 'setPrototypeOf', 'create'].includes(lastProp)) {
        return { ok: false, reason: 'disallowed Object mutation call in initializer' };
      }
      if (lastProp && jsBannedCallMethods.has(lastProp)) {
        return { ok: false, reason: 'disallowed method call in initializer: ' + lastProp };
      }
      const close = match ? match[state.pos] : -1;
      if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced call arguments' };
      state.pos++;
      const savedEnd = state.end;
      state.end = close;
      while (state.pos < close) {
        if (tokens[state.pos].value === '...') state.pos++;
        const argRes = initParseExpr(state, depth + 1);
        if (!argRes.ok) {
          state.end = savedEnd;
          return argRes;
        }
        if (state.pos < close) {
          if (tokens[state.pos].value !== ',') {
            state.end = savedEnd;
            return { ok: false, reason: 'unexpected token in call arguments' };
          }
          state.pos++;
        }
      }
      state.end = savedEnd;
      state.pos = close + 1;
      callable = false;
      rootIdent = null;
      lastProp = null;
      forbidCall = true;
      continue;
    }
    if (v === '!') {
      state.pos++;
      continue;
    }
    break;
  }
  return OK;
}

function initParsePrimary(state, depth) {
  if (depth > 64 || state.pos >= state.end) return { ok: false, reason: 'missing initializer expression' };
  const { tokens, match, beforeIdentifiers, addedBindings } = state;

  const arrowIdx = initIsArrowAt(state, state.pos);
  if (arrowIdx >= 0) {
    state.pos = arrowIdx + 1;
    if (state.pos >= state.end) return { ok: false, reason: 'incomplete arrow function' };
    if (tokens[state.pos].value === '{') {
      const close = match ? match[state.pos] : -1;
      if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced arrow body' };
      state.pos = close + 1;
      return { ok: true, callable: false, forbidCall: true };
    }
    const bodyRes = initParseExpr(state, depth + 1);
    if (!bodyRes.ok) return bodyRes;
    return { ok: true, callable: false, forbidCall: true };
  }

  const tok = tokens[state.pos];

  if (tok.value === 'function' || (tok.value === 'async' && state.pos + 1 < state.end && tokens[state.pos + 1].value === 'function')) {
    if (tok.value === 'async') state.pos++;
    state.pos++;
    if (state.pos < state.end && tokens[state.pos].value === '*') state.pos++;
    if (state.pos < state.end && tokens[state.pos].type === 'id') {
      const fnName = tokens[state.pos].value;
      if (beforeIdentifiers.has(fnName) || addedBindings.has(fnName) || jsProtectedNames.has(fnName)) {
        return { ok: false, reason: 'function expression name shadows binding: ' + fnName };
      }
      state.pos++;
    }
    if (state.pos < state.end && tokens[state.pos].value === '<') {
      const closeAngle = matchGenericAngle(tokens, state.pos, state.failLimit);
      if (closeAngle < 0) return { ok: false, reason: 'invalid function generic parameters' };
      state.pos = closeAngle + 1;
    }
    if (state.pos >= state.end || tokens[state.pos].value !== '(' || !match || match[state.pos] < 0) {
      return { ok: false, reason: 'invalid function expression parameters' };
    }
    state.pos = match[state.pos] + 1;
    if (state.pos < state.end && tokens[state.pos].value === ':') {
      const next = skipTsType(tokens, state.pos + 1, match, tsStopBrace, false);
      if (next < 0) return { ok: false, reason: 'invalid function expression return type' };
      state.pos = next;
    }
    if (state.pos >= state.end || tokens[state.pos].value !== '{' || match[state.pos] < 0 || match[state.pos] >= state.end) {
      return { ok: false, reason: 'invalid function expression body' };
    }
    state.pos = match[state.pos] + 1;
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.value === 'new') {
    state.pos++;
    if (state.pos >= state.end || tokens[state.pos].type !== 'id') {
      return { ok: false, reason: 'dynamic constructor in initializer' };
    }
    const root = tokens[state.pos].value;
    if (jsBannedCallRoots.has(root)) {
      return { ok: false, reason: 'disallowed constructor in initializer: ' + root };
    }
    state.pos++;
    while (state.pos + 1 < state.end && tokens[state.pos].value === '.' && tokens[state.pos + 1].type === 'id') {
      state.pos += 2;
    }
    if (state.pos < state.end && tokens[state.pos].value === '<') {
      const closeAngle = matchGenericAngle(tokens, state.pos, state.failLimit);
      if (closeAngle >= 0) state.pos = closeAngle + 1;
    }
    if (state.pos < state.end && tokens[state.pos].value === '(') {
      const close = match ? match[state.pos] : -1;
      if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced constructor args' };
      state.pos++;
      const savedEnd = state.end;
      state.end = close;
      while (state.pos < close) {
        if (tokens[state.pos].value === '...') state.pos++;
        const argRes = initParseExpr(state, depth + 1);
        if (!argRes.ok) {
          state.end = savedEnd;
          return argRes;
        }
        if (state.pos < close) {
          if (tokens[state.pos].value !== ',') {
            state.end = savedEnd;
            return { ok: false, reason: 'unexpected token in constructor args' };
          }
          state.pos++;
        }
      }
      state.end = savedEnd;
      state.pos = close + 1;
    }
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.value === '(') {
    const close = match ? match[state.pos] : -1;
    if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced parentheses' };
    state.pos++;
    const savedEnd = state.end;
    state.end = close;
    const inner = initParseExpr(state, depth + 1);
    state.end = savedEnd;
    if (!inner.ok) return inner;
    if (state.pos !== close) return { ok: false, reason: 'comma or unexpected token in parenthesized expression' };
    state.pos = close + 1;
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.value === '[') {
    const close = match ? match[state.pos] : -1;
    if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced array literal' };
    state.pos++;
    const savedEnd = state.end;
    state.end = close;
    while (state.pos < close) {
      if (tokens[state.pos].value === ',') {
        state.pos++;
        continue;
      }
      if (tokens[state.pos].value === '...') state.pos++;
      const elRes = initParseExpr(state, depth + 1);
      if (!elRes.ok) {
        state.end = savedEnd;
        return elRes;
      }
      if (state.pos < close) {
        if (tokens[state.pos].value !== ',') {
          state.end = savedEnd;
          return { ok: false, reason: 'unexpected token in array literal' };
        }
        state.pos++;
      }
    }
    state.end = savedEnd;
    state.pos = close + 1;
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.value === '{') {
    const close = match ? match[state.pos] : -1;
    if (close < 0 || close >= state.end) return { ok: false, reason: 'unbalanced object literal' };
    state.pos++;
    const savedEnd = state.end;
    state.end = close;
    while (state.pos < close) {
      if (tokens[state.pos].value === ',') {
        state.pos++;
        continue;
      }
      if (tokens[state.pos].value === '[') {
        state.end = savedEnd;
        return { ok: false, reason: 'computed property key in object literal' };
      }
      if (tokens[state.pos].value === '...') {
        state.pos++;
        const spRes = initParseExpr(state, depth + 1);
        if (!spRes.ok) {
          state.end = savedEnd;
          return spRes;
        }
      } else {
        const key = tokens[state.pos];
        if (key.type !== 'id' && key.type !== 'num') {
          state.end = savedEnd;
          return { ok: false, reason: 'disallowed property key in object literal' };
        }
        if (key.value === '__proto__') {
          state.end = savedEnd;
          return { ok: false, reason: '__proto__ key in object literal' };
        }
        const afterKey = state.pos + 1 < close ? tokens[state.pos + 1].value : '';
        if ((key.value === 'get' || key.value === 'set') && afterKey !== ':' && afterKey !== ',' && afterKey !== '') {
          state.end = savedEnd;
          return { ok: false, reason: 'getter/setter in object literal' };
        }
        if (afterKey === ':') {
          state.pos += 2;
          const valRes = initParseExpr(state, depth + 1);
          if (!valRes.ok) {
            state.end = savedEnd;
            return valRes;
          }
        } else if (key.type === 'id' && (afterKey === ',' || afterKey === '')) {
          state.pos++;
        } else {
          state.end = savedEnd;
          return { ok: false, reason: 'method or accessor syntax in object literal' };
        }
      }
      if (state.pos < close) {
        if (tokens[state.pos].value !== ',') {
          state.end = savedEnd;
          return { ok: false, reason: 'unexpected token in object literal' };
        }
        state.pos++;
      }
    }
    state.end = savedEnd;
    state.pos = close + 1;
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.type === 'num') {
    state.pos++;
    return OK_LIT;
  }

  if (tok.type === 'id' && tok.value === 'TPL') {
    state.pos++;
    while (state.pos < state.end && tokens[state.pos].value === '(' && match && match[state.pos] >= 0 &&
      match[state.pos] + 1 < state.end && tokens[match[state.pos] + 1].value === 'TPL') {
      const close = match[state.pos];
      state.pos++;
      const savedEnd = state.end;
      state.end = close;
      const inner = initParseExpr(state, depth + 1);
      state.end = savedEnd;
      if (!inner.ok) return inner;
      if (state.pos !== close) return { ok: false, reason: 'invalid template substitution' };
      state.pos = close + 2;
    }
    return { ok: true, callable: false, forbidCall: true };
  }

  if (tok.type === 'id' && (tok.value === 'STR' || tok.value === 'REG' ||
    tok.value === 'true' || tok.value === 'false' || tok.value === 'null' || tok.value === 'undefined')) {
    state.pos++;
    return OK_LIT;
  }

  if (tok.type === 'id') {
    if (tok.value === 'class' || tok.value === 'delete' || tok.value === 'void' || tok.value === 'yield') {
      return { ok: false, reason: 'disallowed keyword in initializer: ' + tok.value };
    }
    state.pos++;
    return { ok: true, callable: true, rootIdent: tok.value, lastProp: null, forbidCall: false };
  }

  return { ok: false, reason: 'unexpected token in initializer: ' + tok.value };
}

function parseAllowedInitializer(tokens, start, end, match, beforeIdentifiers, addedBindings) {
  const state = { pos: start, end, tokens, match, beforeIdentifiers, addedBindings, failLimit: { value: -1 } };
  const res = initParseExpr(state, 0);
  if (!res.ok) return res;
  if (state.pos !== state.end) {
    return { ok: false, reason: 'trailing or unsupported expression in initializer: ' + tokens[state.pos].value };
  }
  return { ok: true };
}

function checkBindingAllowed(name, beforeIdentifiers, addedBindings) {
  if (beforeIdentifiers.has(name)) return { ok: false, reason: 'shadows existing identifier: ' + name };
  if (addedBindings.has(name)) return { ok: false, reason: 'duplicate binding in addition: ' + name };
  if (jsProtectedNames.has(name)) return { ok: false, reason: 'shadows protected/runner identifier: ' + name };
  addedBindings.add(name);
  return OK;
}

// Validate a local declaration statement (`const`/`let`/`var`/`function`/`type`/`interface`/`enum`/`declare`).
function validateJsLocalDecl(tokens, match, beforeIdentifiers, addedBindings) {
  if (!tokens.length) return { ok: false, reason: 'empty declaration' };
  const last = tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  const first = tokens[0].value;

  if (first === 'export' || first === 'type' || first === 'interface' || first === 'enum') {
    let idx = first === 'export' ? 1 : 0;
    const kind = tokens[idx]?.value;
    if (kind === 'type' || kind === 'interface') return { ok: true };
    if (kind === 'enum' && idx + 1 < last && tokens[idx + 1].type === 'id') {
      const nameCheck = checkBindingAllowed(tokens[idx + 1].value, beforeIdentifiers, addedBindings);
      if (!nameCheck.ok) return nameCheck;
      const open = idx + 2;
      if (open >= last || tokens[open].value !== '{' || !match || match[open] !== last - 1) {
        return { ok: false, reason: 'invalid enum body' };
      }
      let cur = open + 1;
      const close = match[open];
      while (cur < close) {
        if (tokens[cur].value === ',') {
          cur++;
          continue;
        }
        if (tokens[cur].type !== 'id') return { ok: false, reason: 'invalid enum member name' };
        cur++;
        if (cur < close && tokens[cur].value === '=') {
          const initStart = cur + 1;
          let d = 0;
          let initEnd = initStart;
          while (initEnd < close) {
            const tv = tokens[initEnd].value;
            if (tv === '(' || tv === '[' || tv === '{') d++;
            else if (tv === ')' || tv === ']' || tv === '}') {
              if (d === 0) break;
              d--;
            } else if (d === 0 && tv === ',') break;
            initEnd++;
          }
          const initRes = parseAllowedInitializer(tokens, initStart, initEnd, match, beforeIdentifiers, addedBindings);
          if (!initRes.ok) return initRes;
          cur = initEnd;
        }
        if (cur < close) {
          if (tokens[cur].value !== ',') return { ok: false, reason: 'unexpected token in enum body' };
          cur++;
        }
      }
      return { ok: true };
    }
    return { ok: false, reason: 'unsupported type/enum declaration' };
  }

  if (first === 'declare') {
    const kind = tokens[1]?.value;
    if (kind === 'class') return { ok: false, reason: 'class declaration in added hunk' };
    if (kind === 'type' || kind === 'interface') return { ok: true };
    if (['const', 'let', 'var', 'function', 'enum'].includes(kind) && tokens[2]?.type === 'id') {
      return checkBindingAllowed(tokens[2].value, beforeIdentifiers, addedBindings);
    }
    return { ok: false, reason: 'unsupported ambient declaration' };
  }

  if (first === 'function' || (first === 'async' && tokens[1]?.value === 'function')) {
    let cur = first === 'async' ? 2 : 1;
    if (tokens[cur]?.value === '*') cur++;
    if (cur >= last || tokens[cur].type !== 'id') {
      return { ok: false, reason: 'anonymous or invalid function declaration' };
    }
    const nameCheck = checkBindingAllowed(tokens[cur].value, beforeIdentifiers, addedBindings);
    if (!nameCheck.ok) return nameCheck;
    cur++;
    const failLimit = { value: -1 };
    if (cur < last && tokens[cur].value === '<') {
      const closeAngle = matchGenericAngle(tokens, cur, failLimit);
      if (closeAngle < 0) return { ok: false, reason: 'invalid function generic parameters' };
      cur = closeAngle + 1;
    }
    if (cur >= last || tokens[cur].value !== '(' || !match || match[cur] < 0) {
      return { ok: false, reason: 'invalid function parameters' };
    }
    cur = match[cur] + 1;
    if (cur < last && tokens[cur].value === ':') {
      cur = skipTsType(tokens, cur + 1, match, tsStopBrace, false);
      if (cur < 0) return { ok: false, reason: 'invalid function return type' };
    }
    if (cur >= last || tokens[cur].value !== '{' || match[cur] !== last - 1) {
      return { ok: false, reason: 'invalid function declaration body' };
    }
    return { ok: true };
  }

  if (first === 'const' || first === 'let' || first === 'var') {
    let cur = 1;
    if (cur >= last) return { ok: false, reason: 'empty variable declaration' };
    while (cur < last) {
      if (tokens[cur].type === 'id') {
        const nameCheck = checkBindingAllowed(tokens[cur].value, beforeIdentifiers, addedBindings);
        if (!nameCheck.ok) return nameCheck;
        cur++;
      } else {
        const boundNames = [];
        const defaultSpans = [];
        const pat = extractBindingPattern(tokens, cur, match, 0, null, boundNames);
        if (!pat.ok) return pat;
        if (tokens[cur].value === '{' || tokens[cur].value === '[') {
          const close = match ? match[cur] : -1;
          for (let k = cur + 1; k < close; k++) {
            if (tokens[k].value === '=') {
              let d = 0;
              let endDef = k + 1;
              while (endDef < close) {
                const tv = tokens[endDef].value;
                if (tv === '(' || tv === '[' || tv === '{') d++;
                else if (tv === ')' || tv === ']' || tv === '}') {
                  if (d === 0) break;
                  d--;
                } else if (d === 0 && tv === ',') break;
                endDef++;
              }
              defaultSpans.push([k + 1, endDef]);
            }
          }
        }
        for (const name of boundNames) {
          const nameCheck = checkBindingAllowed(name, beforeIdentifiers, addedBindings);
          if (!nameCheck.ok) return nameCheck;
        }
        for (const [dStart, dEnd] of defaultSpans) {
          const defRes = parseAllowedInitializer(tokens, dStart, dEnd, match, beforeIdentifiers, addedBindings);
          if (!defRes.ok) return defRes;
        }
        cur = pat.next;
      }
      if (cur < last && tokens[cur].value === '!') cur++;
      if (cur < last && tokens[cur].value === ':') {
        cur = skipTsType(tokens, cur + 1, match, tsStopEqComma, false);
        if (cur < 0) return { ok: false, reason: 'invalid variable type annotation' };
      }
      if (cur < last && tokens[cur].value === '=') {
        const initStart = cur + 1;
        let d = 0;
        let initEnd = initStart;
        const initFailLimit = { value: -1 };
        while (initEnd < last) {
          const tv = tokens[initEnd].value;
          if (tv === '(' || tv === '[' || tv === '{') d++;
          else if (tv === ')' || tv === ']' || tv === '}') {
            if (d === 0) break;
            d--;
          } else if (d === 0 && tv === '<') {
            const closeAngle = matchGenericAngle(tokens, initEnd, initFailLimit);
            if (closeAngle >= 0 && closeAngle < last) {
              initEnd = closeAngle + 1;
              continue;
            }
          } else if (d === 0 && tv === ',') break;
          initEnd++;
        }
        const initRes = parseAllowedInitializer(tokens, initStart, initEnd, match, beforeIdentifiers, addedBindings);
        if (!initRes.ok) return initRes;
        cur = initEnd;
      }
      if (cur < last) {
        if (tokens[cur].value !== ',') return { ok: false, reason: 'unexpected token in variable declaration' };
        cur++;
      }
    }
    return { ok: true };
  }

  return { ok: false, reason: 'statement outside local declaration allowlist' };
}

// Verify an `expect(...)` / `assert(...)` or `test(...)` statement is a single unbroken call chain.
function isSingleAllowedCallChain(tokens, match, isTestCall) {
  const last = tokens.length && tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  if (!last) return false;
  let cur = 0;
  if (!isTestCall && tokens[cur].value === 'await') cur++;
  if (cur >= last || tokens[cur].type !== 'id') return false;
  cur++;
  const failLimit = { value: -1 };
  let sawCall = false;
  while (cur < last) {
    const v = tokens[cur].value;
    if (v === '.') {
      if (cur + 1 >= last || tokens[cur + 1].type !== 'id') return false;
      cur += 2;
      continue;
    }
    if (v === '<') {
      const closeAngle = matchGenericAngle(tokens, cur, failLimit);
      if (closeAngle < 0) return false;
      cur = closeAngle + 1;
      continue;
    }
    if (v === '(') {
      const close = match[cur];
      if (close < 0 || close >= last) return false;
      sawCall = true;
      cur = close + 1;
      continue;
    }
    return false;
  }
  return sawCall;
}

const incompleteTailOp = /(?:=>|[=+\-*/%&|^!~<>?:.(\[{]|(?<![\w$.])(?:if|else|for|while|do|switch|try|catch|finally|with|return|throw|yield|await|typeof|void|delete|new|in|instanceof|as|satisfies|export|default|import|case|const|let|var|function|class|async))$/;
const continuationHead = /^(?:[.)\]},;:=?+*/%&|^<>]|(?:else|catch|finally|in|instanceof|as|satisfies|extends|implements)\b)/;
const stmtIncompleteEnd = /(?:=>|[=+\-*/%&|^!~<>?:.,(\[{]|(?<![\w$.])(?:as|satisfies|extends|implements|typeof|void|await|new|const|let|var|export|import))$/;
const stmtContinuationStart = /^(?:\.(?!\.)|\?\.|[?:+\-*/]|&&|\|\||\?\?|(?:as|satisfies|extends|implements)\b)/;

// Split balanced `codeOnly` into top-level statements in strictly O(n).
function splitTopLevelStatements(codeOnly) {
  const statements = [];
  let depth = 0;
  let start = 0;
  const flush = end => {
    const piece = codeOnly.slice(start, end).trim();
    if (piece) statements.push(piece);
    start = end + 1;
  };
  for (let i = 0; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === ';') {
      flush(i + 1);
      start = i + 1;
    } else if (depth === 0 && ch === '\n') {
      const soFar = codeOnly.slice(start, i).trim();
      if (!soFar) {
        start = i + 1;
        continue;
      }
      if (stmtIncompleteEnd.test(soFar)) continue;
      let next = i + 1;
      while (next < codeOnly.length && (codeOnly[next] === ' ' || codeOnly[next] === '\t' || codeOnly[next] === '\n')) next++;
      if (next < codeOnly.length && stmtContinuationStart.test(codeOnly.slice(next, next + 16))) continue;
      flush(i);
    }
  }
  const tail = codeOnly.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

const allowTestCallHead = /^(?:test|it|describe|suite)(?:\s*\.\s*(?:concurrent|sequential|serial|parallel|describe|step|each(?:\s*<[^>\n]{0,80}>)?\s*\([^)]*\)))*\s*\(/;
const allowAssertionHead = /^(?:await\s+)?(?:expect(?:\s*\.\s*(?:soft|poll|assertions|hasAssertions))?|assert(?:\s*\.\s*[A-Za-z_$][\w$]*)?)\s*\(/;
const allowLocalDeclHead = /^(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\b|[{[])|(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*[<(]|(?:export\s+)?(?:type|interface|enum)\s+[A-Za-z_$][\w$]*\b|declare\s+(?:const|let|var|type|interface|function|enum)\s+[A-Za-z_$][\w$]*\b)/;
const allowArrayRow = /^(?:\[[\s\S]*\]|\{[\s\S]*\}|STR|TPL|REG|-?\d+(?:\.\d+)?|true|false|null)\s*,?$/;
const runnerImportName = /\b(?:test|it|describe|suite|expect|assert|vi|jest)\b/;

function validateJsImportStatement(rawHunk, stmt, existingImports, beforeIdentifiers, addedBindings) {
  if (/^import\s+type\b/.test(stmt)) return { ok: true };
  if (!/^import\b/.test(stmt)) return { ok: false, reason: 'not an import' };
  const scanned = scanImports(rawHunk);
  if (!scanned.allSpecifiers.size) return { ok: false, reason: 'import without specifier' };
  let isFrameworkOnly = true;
  for (const spec of scanned.allSpecifiers) {
    if (framework.test(spec)) continue;
    isFrameworkOnly = false;
    if (!existingImports.has(spec)) return { ok: false, reason: 'new non-framework import' };
    if (spec.startsWith('.') && runnerImportName.test(stmt)) {
      return { ok: false, reason: 'local runner import' };
    }
  }
  const tokInfo = tokenizeJsCodeOnly(stmt);
  if (!tokInfo) return { ok: false, reason: 'unbalanced import statement' };
  const tokens = tokInfo.tokens;
  const fromIdx = tokens.findIndex(t => t.type === 'id' && t.value === 'from');
  if (fromIdx < 0) return { ok: false, reason: 'side-effect import not allowed' };
  const bound = [];
  for (let i = 1; i < fromIdx; i++) {
    const v = tokens[i].value;
    if (v === ',' || v === '{' || v === '}' || v === '*') continue;
    if (v === 'type' && i + 1 < fromIdx && tokens[i + 1].type === 'id') {
      i++;
      if (i + 2 < fromIdx && tokens[i + 1].value === 'as') i += 2;
      continue;
    }
    if (v === 'as' && i + 1 < fromIdx && tokens[i + 1].type === 'id') {
      if (bound.length) bound[bound.length - 1] = tokens[i + 1].value;
      else bound.push(tokens[i + 1].value);
      i++;
      continue;
    }
    if (tokens[i].type === 'id') bound.push(v);
  }
  for (const name of bound) {
    if (beforeIdentifiers.has(name)) {
      return { ok: false, reason: 'import shadows existing identifier: ' + name };
    }
    if (addedBindings.has(name)) {
      return { ok: false, reason: 'duplicate import binding: ' + name };
    }
    if (!isFrameworkOnly && jsProtectedNames.has(name)) {
      return { ok: false, reason: 'import shadows protected identifier: ' + name };
    }
    addedBindings.add(name);
  }
  return { ok: true };
}

function validateJsHunk(hunk, existingImports, beforeIdentifiers, addedBindings) {
  const raw = hunk.lines.join('\n');
  const scanned = scanJsBlock(raw, true);
  if (!scanned.ok) return scanned;
  const trimmed = scanned.codeOnly.trim();
  if (!trimmed) return { ok: true };

  for (const [pattern, reason] of jsBannedChecks) {
    if (pattern.test(trimmed)) return { ok: false, reason };
  }

  const prevEndsArray = /[,\[]$/.test(hunk.prevLine.trim());
  if (continuationHead.test(trimmed)) {
    return { ok: false, reason: 'hunk starts with continuation token' };
  }
  if (trimmed.startsWith('[') && !prevEndsArray) {
    return { ok: false, reason: 'array element outside array context' };
  }
  if (trimmed.endsWith(',') && !prevEndsArray) {
    return { ok: false, reason: 'hunk ends with trailing comma outside array context' };
  }
  if (incompleteTailOp.test(trimmed)) {
    return { ok: false, reason: 'hunk ends with incomplete expression/statement' };
  }

  const statements = splitTopLevelStatements(trimmed);
  for (const stmt of statements) {
    const clean = stmt.trim();
    if (!clean) continue;
    if (/^import\b/.test(clean)) {
      const impCheck = validateJsImportStatement(raw, clean, existingImports, beforeIdentifiers, addedBindings);
      if (!impCheck.ok) return impCheck;
      continue;
    }
    const tokInfo = tokenizeJsCodeOnly(clean);
    if (!tokInfo) return { ok: false, reason: 'unbalanced delimiter in statement' };
    const { tokens, match, hasSensitive } = tokInfo;
    if (hasSensitive) {
      const secCheck = checkJsTokensSecurity(tokens, match);
      if (!secCheck.ok) return secCheck;
    }
    const isTsTypeOrEnumDecl = /^(?:(?:export\s+)?(?:type|interface|enum)\b|declare\s+(?:const|let|var|type|interface|function|enum)\b)/.test(clean);
    if (!isTsTypeOrEnumDecl) {
      const mutCheck = checkJsNoOuterMutation(tokInfo);
      if (!mutCheck.ok) return mutCheck;
    }

    if (allowTestCallHead.test(clean) && isSingleAllowedCallChain(tokens, match, true)) continue;
    if (allowAssertionHead.test(clean) && isSingleAllowedCallChain(tokens, match, false)) continue;
    if (allowLocalDeclHead.test(clean)) {
      const declCheck = validateJsLocalDecl(tokens, match, beforeIdentifiers, addedBindings);
      if (!declCheck.ok) return declCheck;
      continue;
    }
    if (prevEndsArray && allowArrayRow.test(clean)) continue;
    return { ok: false, reason: 'statement outside pure-addition allowlist' };
  }
  return { ok: true };
}

function validateAddedJsTestFile(text) {
  const scanned = scanJsBlock(text ?? '', false);
  if (!scanned.ok) return scanned;
  const trimmed = scanned.codeOnly.trim();
  for (const [pattern, reason] of jsNewFileBannedChecks) {
    if (pattern.test(trimmed)) return { ok: false, reason };
  }
  return { ok: true };
}

const sqlDisallowedMutation = /\b(?:CREATE|ALTER|DROP|DO|SET|RESET|GRANT|REVOKE|TRUNCATE|UPDATE|DELETE|INSERT|COPY|CALL|EXECUTE|PREPARE|DEALLOCATE|COMMIT|ROLLBACK|SAVEPOINT|DISCARD|LOAD)\b|\bset_config\s*\(/i;

function validateSqlLines(lines, isNewFile) {
  const raw = lines.join('\n');
  const out = [];
  let parens = 0;
  for (let i = 0; i < raw.length;) {
    const ch = raw[i];
    if (ch === '-' && raw[i + 1] === '-') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out.push('\n');
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < raw.length && depth > 0) {
        if (raw[i] === '/' && raw[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (raw[i] === '*' && raw[i + 1] === '/') {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth !== 0) return { ok: false, reason: 'unclosed SQL block comment' };
      out.push(' ');
      continue;
    }
    if (ch === '$') {
      let j = i + 1;
      while (j < raw.length && /[A-Za-z0-9_]/.test(raw[j])) j++;
      if (j < raw.length && raw[j] === '$') {
        const tag = raw.slice(i, j + 1);
        const end = raw.indexOf(tag, j + 1);
        if (end < 0) return { ok: false, reason: 'unclosed SQL dollar-quoted string' };
        out.push(' STR ');
        i = end + tag.length;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < raw.length) {
        if (raw[j] === quote) {
          if (raw[j + 1] === quote) {
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed SQL string' };
      out.push(' STR ');
      i = j + 1;
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')') {
      parens--;
      if (parens < 0) return { ok: false, reason: 'unbalanced SQL parentheses' };
    }
    out.push(ch);
    i++;
  }
  if (parens !== 0) return { ok: false, reason: 'unbalanced SQL parentheses' };
  const code = out.join('');
  if (/\bskip\s*\(/i.test(code)) return { ok: false, reason: 'pgTAP skip marker' };
  if (!isNewFile && /\b(?:plan|finish)\s*\(/i.test(code)) {
    return { ok: false, reason: 'pgTAP plan/finish change' };
  }
  if (!isNewFile && sqlDisallowedMutation.test(code)) {
    return { ok: false, reason: 'disallowed DDL/DML/session SQL statement' };
  }
  return { ok: true };
}

const pyBanned = /\b(?:skip|skipIf|skipUnless|skipTest|xfail|SkipTest|mock|MagicMock|AsyncMock|PropertyMock|create_autospec|mock_open|patch|monkeypatch|pytest\.mark|pytest\.fixture|pytest\.skip|pytest\.xfail|pytest\.fail|unittest\.skip|unittest\.mock|sys\.exit|sys\.modules|os\._exit|os\.environ|setattr|delattr|exec|eval|compile|globals|locals|__import__|importlib|__builtins__|builtins|breakpoint)\b|#\s*(?:noqa|type:\s*ignore)/i;
const pyControlLine = /^\s*(?:return\b|if\b|elif\b|else\s*:|raise\b|pass\b|break\b|continue\b|try\s*:|except\b|global\b|nonlocal\b|del\b)/;

// Single-pass O(n) collector of all Python identifier tokens in `beforeText` outside comments/strings.
function collectPyIdentifiers(text) {
  const ids = new Set();
  if (typeof text !== 'string' || !text.length) return ids;
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (text[i + 1] === ch && text[i + 2] === ch) {
        const delim = ch + ch + ch;
        i += 3;
        while (i < text.length) {
          if (text[i] === '\\') i += 2;
          else if (text.startsWith(delim, i)) {
            i += 3;
            break;
          } else i++;
        }
        continue;
      }
      i++;
      while (i < text.length && text[i] !== '\n') {
        if (text[i] === '\\') i += 2;
        else if (text[i] === ch) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    const code = text.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
      let j = i + 1;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) j++;
        else break;
      }
      ids.add(text.slice(i, j));
      i = j;
      continue;
    }
    i++;
  }
  return ids;
}

function stripPyCommentsAndStrings(line) {
  const out = [];
  for (let i = 0; i < line.length;) {
    const ch = line[i];
    if (ch === '#') break;
    if (ch === "'" || ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === '\\') i += 2;
        else if (line[i] === ch) {
          i++;
          break;
        } else i++;
      }
      out.push(' STR ');
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function checkPyStatementBindings(stmt, beforeIdentifiers, addedPyDefs, isTopLevel) {
  const trimmed = stmt.trim();
  if (!trimmed) return { ok: true };
  if (/^(?:global|nonlocal|del)\b/.test(trimmed)) {
    return { ok: false, reason: 'disallowed Python scope/deletion statement' };
  }

  // `def <name>` / `async def <name>`
  const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
  if (defMatch) {
    const name = defMatch[1];
    if (beforeIdentifiers.has(name)) {
      return { ok: false, reason: 'shadows existing Python identifier: ' + name };
    }
    if (addedPyDefs.has(name)) {
      return { ok: false, reason: 'duplicate Python definition: ' + name };
    }
    addedPyDefs.add(name);
    // Inspect any inline body after the def header's closing `):`.
    let depth = 0;
    let colonIdx = -1;
    for (let i = defMatch[0].length - 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth--;
      else if (depth === 0 && ch === ':') {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx >= 0) {
      const inlineBody = trimmed.slice(colonIdx + 1).trim();
      if (inlineBody) {
        for (const sub of inlineBody.split(';')) {
          const subRes = checkPyStatementBindings(sub, beforeIdentifiers, addedPyDefs, false);
          if (!subRes.ok) return subRes;
        }
      }
    }
    return { ok: true };
  }

  // `class <name>`
  const classMatch = /^class\s+([A-Za-z_]\w*)\b/.exec(trimmed);
  if (classMatch) {
    const name = classMatch[1];
    if (beforeIdentifiers.has(name) || addedPyDefs.has(name)) {
      return { ok: false, reason: 'shadows or duplicates Python class: ' + name };
    }
    addedPyDefs.add(name);
    return { ok: true };
  }

  // `import ...` / `from ... import ...`
  const fromImport = /^from\s+[\w.]+\s+import\s+(.+)$/.exec(trimmed);
  if (fromImport) {
    const spec = fromImport[1].replace(/[()]/g, '');
    if (spec.includes('*')) return { ok: false, reason: 'wildcard Python import not allowed' };
    for (const part of spec.split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asMatch = /^[A-Za-z_]\w*\s+as\s+([A-Za-z_]\w*)$/.exec(p);
      const bound = asMatch ? asMatch[1] : (/^([A-Za-z_]\w*)$/.exec(p)?.[1] ?? null);
      if (!bound) return { ok: false, reason: 'unrecognized Python import clause' };
      if (beforeIdentifiers.has(bound) || addedPyDefs.has(bound)) {
        return { ok: false, reason: 'Python import shadows or duplicates identifier: ' + bound };
      }
      addedPyDefs.add(bound);
    }
    return { ok: true };
  }
  const plainImport = /^import\s+(.+)$/.exec(trimmed);
  if (plainImport) {
    for (const part of plainImport[1].split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asMatch = /^[\w.]+\s+as\s+([A-Za-z_]\w*)$/.exec(p);
      const bound = asMatch ? asMatch[1] : (/^([A-Za-z_]\w*)(?:\.|$)/.exec(p)?.[1] ?? null);
      if (!bound) return { ok: false, reason: 'unrecognized Python import clause' };
      if (beforeIdentifiers.has(bound) || addedPyDefs.has(bound)) {
        return { ok: false, reason: 'Python import shadows or duplicates identifier: ' + bound };
      }
      addedPyDefs.add(bound);
    }
    return { ok: true };
  }

  // Check walrus operator `name :=` anywhere in statement.
  for (const m of trimmed.matchAll(/\b([A-Za-z_]\w*)\s*:=/g)) {
    const target = m[1];
    if (beforeIdentifiers.has(target)) {
      return { ok: false, reason: 'Python walrus assignment shadows existing identifier: ' + target };
    }
  }

  // Assignment (`lhs = ...`, `lhs: T = ...`, `lhs += ...`) outside `==`, `!=`, `<=`, `>=`, `:=`.
  let depth = 0;
  let assignIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '=') {
      const prev = trimmed[i - 1] ?? '';
      const next = trimmed[i + 1] ?? '';
      if (next === '=' || prev === '!' || prev === '<' || prev === '>' || prev === ':') {
        if (next === '=') i++;
        continue;
      }
      assignIdx = i;
      break;
    }
  }
  if (assignIdx > 0) {
    let lhs = trimmed.slice(0, assignIdx).replace(/[+\-*/%@&|^~<>]+$/, '').trim();
    const colon = lhs.indexOf(':');
    if (colon > 0) lhs = lhs.slice(0, colon).trim();
    // Attribute or subscript assignment (`obj.attr = ...`, `obj[k] = ...`).
    if (/[.[]/.test(lhs)) {
      const root = /^([A-Za-z_]\w*)/.exec(lhs)?.[1];
      if (!root || beforeIdentifiers.has(root)) {
        return { ok: false, reason: 'Python mutation of existing object: ' + (root || lhs) };
      }
      return { ok: true };
    }
    for (const part of lhs.replace(/[()[\]]/g, '').split(',')) {
      const name = part.replace(/^\*/, '').trim();
      if (!name) continue;
      if (beforeIdentifiers.has(name)) {
        return { ok: false, reason: 'Python assignment shadows existing identifier: ' + name };
      }
      if (isTopLevel) {
        if (addedPyDefs.has(name)) {
          return { ok: false, reason: 'duplicate Python top-level binding: ' + name };
        }
        addedPyDefs.add(name);
      }
    }
  }
  return { ok: true };
}

function validatePythonLines(lines, isNewFile, beforeIdentifiers = new Set(), addedPyDefs = new Set()) {
  const raw = lines.join('\n');
  if (pyBanned.test(raw)) return { ok: false, reason: 'disallowed Python test skip/mock/directive' };
  if (raw.includes('"""') || raw.includes("'''")) return { ok: false, reason: 'multiline Python string in addition' };
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '#') {
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let closed = false;
      while (i < raw.length && raw[i] !== '\n') {
        if (raw[i] === '\\') i += 2;
        else if (raw[i] === q) {
          closed = true;
          break;
        } else i++;
      }
      if (!closed) return { ok: false, reason: 'unclosed Python string' };
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')') { if (--parens < 0) return { ok: false, reason: 'unbalanced Python delimiter' }; }
    else if (ch === '[') brackets++;
    else if (ch === ']') { if (--brackets < 0) return { ok: false, reason: 'unbalanced Python delimiter' }; }
    else if (ch === '{') braces++;
    else if (ch === '}') { if (--braces < 0) return { ok: false, reason: 'unbalanced Python delimiter' }; }
  }
  if (parens || brackets || braces) return { ok: false, reason: 'unbalanced Python delimiter' };
  if (!isNewFile) {
    let inNewDef = false;
    let defIndent = 0;
    for (const line of lines) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const indent = line.length - line.trimStart().length;
      const stripped = stripPyCommentsAndStrings(line);
      if (/^\s*(?:async\s+)?def\s+test_\w+\s*\(/.test(line)) {
        const defCheck = checkPyStatementBindings(stripped, beforeIdentifiers, addedPyDefs, true);
        if (!defCheck.ok) return defCheck;
        inNewDef = true;
        defIndent = indent;
        continue;
      }
      if (inNewDef && indent > defIndent) {
        for (const sub of stripped.split(';')) {
          const bindCheck = checkPyStatementBindings(sub, beforeIdentifiers, addedPyDefs, false);
          if (!bindCheck.ok) return bindCheck;
        }
        continue;
      }
      inNewDef = false;
      if (pyControlLine.test(line) || /^\s*@/.test(line)) {
        return { ok: false, reason: 'disallowed Python decorator or control flow' };
      }
      const topCheck = checkPyStatementBindings(stripped, beforeIdentifiers, addedPyDefs, true);
      if (!topCheck.ok) return topCheck;
      if (!/^\s*assert\b/.test(line)) {
        return { ok: false, reason: 'Python addition outside allowlist' };
      }
    }
  }
  return { ok: true };
}

const shBanned = /(?<![\w-])(?:exit|return|skip|if|elif|else|fi|case|esac|break|continue|eval|exec|alias|unalias|unset|trap|enable)\b|shellcheck\s+disable|(?<![\w-])set\b[^#\n;|&]*\s\+|(?<![\w-])shopt\s+-[a-z]*u\b|\|\|\s*(?:true|:)(?:\b|$|[\s;|&)])|<<-?\s*['"]?\w/i;
const shProtectedNames = new Set([
  'test', 'command', 'builtin', 'type', 'true', 'false', 'echo', 'printf', 'grep', 'awk',
  'sed', 'diff', 'cmp', 'jq', 'node', 'python', 'python3', 'bash', 'sh', 'set', 'shopt',
  'trap', 'exit', 'return', 'alias', 'unset', 'eval', 'exec',
]);
const shProtectedEnvVars = new Set(['PATH', 'IFS', 'SHELLOPTS', 'BASHOPTS', 'BASH_ENV', 'ENV']);

function collectShellIdentifiers(text) {
  const ids = new Set();
  if (typeof text !== 'string' || !text.length) return ids;
  for (const rawLine of text.split(/\r?\n/)) {
    let inSingle = false;
    let inDouble = false;
    let end = rawLine.length;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '\\' && !inSingle) {
        i++;
        continue;
      }
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(rawLine[i - 1]))) {
        end = i;
        break;
      }
    }
    const code = rawLine.slice(0, end);
    for (const m of code.matchAll(/(?<![\w-])([A-Za-z_][\w-]*)/g)) {
      ids.add(m[1]);
    }
  }
  return ids;
}

function stripShellCommentAndQuotes(line) {
  const out = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out.push(' ');
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out.push(' ');
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
      out.push(ch);
    }
  }
  return out.join('');
}

function validateShellLines(lines, isNewFile = false, beforeIdentifiers = new Set(), addedShFns = new Set()) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (/shellcheck\s+disable/i.test(trimmed)) return { ok: false, reason: 'shellcheck disable directive' };
      continue;
    }
    if (shBanned.test(trimmed)) return { ok: false, reason: 'disallowed shell control/skip/option construct' };
    if (!isNewFile) {
      const unquoted = stripShellCommentAndQuotes(trimmed);
      // Detect any POSIX `name()` or Bash `function name` definitions.
      for (const m of unquoted.matchAll(/(?:^|[;&|{(]\s*)([^\s;&|{(]+)\s*\(\s*\)/g)) {
        const fnName = m[1];
        if (!/^[A-Za-z_][\w-]*$/.test(fnName) || beforeIdentifiers.has(fnName) ||
          addedShFns.has(fnName) || shProtectedNames.has(fnName)) {
          return { ok: false, reason: 'shell function shadows existing or duplicate name: ' + fnName };
        }
        addedShFns.add(fnName);
      }
      for (const m of unquoted.matchAll(/(?:^|[;&|{(]\s*)function\s+([^\s;&|{(]+)/g)) {
        const fnName = m[1].replace(/\(\s*\)$/, '');
        if (!/^[A-Za-z_][\w-]*$/.test(fnName) || beforeIdentifiers.has(fnName) ||
          addedShFns.has(fnName) || shProtectedNames.has(fnName)) {
          return { ok: false, reason: 'shell function shadows existing or duplicate name: ' + fnName };
        }
        addedShFns.add(fnName);
      }
      for (const m of unquoted.matchAll(/(?:^|[;&|{(]\s*)(?:(?:export|local|declare|typeset|readonly)\s+(?:-[A-Za-z]+\s+)*)?([A-Za-z_]\w*)=/g)) {
        const varName = m[1];
        if (beforeIdentifiers.has(varName) || shProtectedEnvVars.has(varName)) {
          return { ok: false, reason: 'shell variable assignment shadows existing or env name: ' + varName };
        }
      }
    }
  }
  return { ok: true };
}

function checkTestFileChange(filename, status, beforeText, afterText, beforeScans) {
  if (!allowlistedTestExt.test(filename)) {
    return 'unverified test file or fixture changed';
  }
  const isAdd = status === 'added' || status === 'copied';
  if (isAdd ? typeof afterText !== 'string' : (typeof beforeText !== 'string' || typeof afterText !== 'string')) {
    return 'cannot verify test file without content';
  }

  if (sqlFile.test(filename)) {
    if (isAdd) {
      const check = validateSqlLines(splitNormalizedLines(afterText, false), true);
      return check.ok ? null : 'disallowed addition in SQL test (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, false);
    if (!diff.ok) return diff.reason;
    for (const hunk of diff.hunks) {
      const check = validateSqlLines(hunk.lines, false);
      if (!check.ok) return 'disallowed addition in SQL test (' + check.reason + ')';
    }
    return null;
  }

  if (pyFile.test(filename)) {
    if (isAdd) {
      const check = validatePythonLines(splitNormalizedLines(afterText, false), true);
      return check.ok ? null : 'disallowed addition in Python test (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, false);
    if (!diff.ok) return diff.reason;
    if (!diff.hunks.length) return null;
    const beforeIdentifiers = collectPyIdentifiers(beforeText);
    const addedPyDefs = new Set();
    for (const hunk of diff.hunks) {
      const check = validatePythonLines(hunk.lines, false, beforeIdentifiers, addedPyDefs);
      if (!check.ok) return 'disallowed addition in Python test (' + check.reason + ')';
    }
    return null;
  }

  if (shFile.test(filename)) {
    if (isAdd) {
      const check = validateShellLines(splitNormalizedLines(afterText, false), true);
      return check.ok ? null : 'disallowed addition in shell test (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, false);
    if (!diff.ok) return diff.reason;
    if (!diff.hunks.length) return null;
    const beforeIdentifiers = collectShellIdentifiers(beforeText);
    const addedShFns = new Set();
    for (const hunk of diff.hunks) {
      const check = validateShellLines(hunk.lines, false, beforeIdentifiers, addedShFns);
      if (!check.ok) return 'disallowed addition in shell test (' + check.reason + ')';
    }
    return null;
  }

  if (jsLikeFile.test(filename)) {
    if (isAdd) {
      const check = validateAddedJsTestFile(afterText);
      return check.ok ? null : 'disallowed construct in new test file (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, true, true);
    if (!diff.ok) return diff.reason;
    if (!diff.hunks.length) return null;
    const existingImports = cachedScan(beforeScans, filename, beforeText).allSpecifiers;
    const beforeIdentifiers = collectJsIdentifiers(beforeText);
    const checkAllHunks = hunks => {
      const addedBindings = new Set();
      for (const hunk of hunks) {
        const check = validateJsHunk(hunk, existingImports, beforeIdentifiers, addedBindings);
        if (!check.ok) return check;
      }
      return { ok: true };
    };
    const firstPass = checkAllHunks(diff.hunks);
    if (firstPass.ok) return null;
    if (firstPass.reason === 'unbalanced delimiter') {
      const alt = extractPureAdditions(beforeText, afterText, true, false);
      if (alt.ok && alt.hunks.length) {
        const secondPass = checkAllHunks(alt.hunks);
        if (secondPass.ok) return null;
      }
    }
    return 'disallowed addition in test file (' + firstPass.reason + ')';
  }

  return 'unverified test file or fixture changed';
}

// Name the file contents each test rule compares. A file that is critical by path needs no content.
function contentPaths(file, policy) {
  const previous = file.status === 'renamed' ? file.previous_filename : file.filename;
  if ([previous, file.filename].some(name => policy.guardLists.includes(name)) ||
    (matchesCriticalPath(policy, previous) && matchesCriticalPath(policy, file.filename))) return {};
  const unverifiedTest = name => isTestPath(policy, name) && !allowlistedTestExt.test(name);
  if (unverifiedTest(previous) && unverifiedTest(file.filename)) return {};
  const matchesGlob = name => policy.contentGlobs.some(glob => name.toLowerCase().endsWith(glob.slice(1)));
  const readable = name => !unverifiedTest(name) && (
    isPackageManifest(name, policy) ||
    isRunnerConfigPath(name) ||
    (isTestPath(policy, name) && allowlistedTestExt.test(name)) ||
    (matchesGlob(name) && !(sqlFile.test(name) || pyFile.test(name) || shFile.test(name)))
  );
  return {
    before: !['added', 'copied'].includes(file.status) && readable(previous) ? previous : undefined,
    after: file.status !== 'removed' && readable(file.filename) ? file.filename : undefined,
  };
}

// Apply the deny-by-default test-protection rules to one file inventory.
function testFindings(files, policy, beforeTree, afterTree) {
  const before = beforeTree.contents;
  const after = afterTree.contents;
  const dependencies = new Set([...beforeTree.dependencies, ...afterTree.dependencies]);
  const frameworkHelpers = new Set([...beforeTree.frameworkHelpers, ...afterTree.frameworkHelpers]);
  const findings = [];
  for (const file of files) {
    const { filename, status } = file;
    const previous = status === 'renamed' ? file.previous_filename : filename;
    const names = status === 'renamed' ? [previous, filename] : [filename];
    const label = names.join(' -> ') + ': ';
    if (names.some(name => dependencies.has(name))) {
      findings.push({ files: names, detail: label + 'runner config dependency changed' });
      continue;
    }
    if (names.some(name => policy.guardLists.includes(name))) {
      findings.push({ files: names, detail: label + 'test guard or quarantine list changed' });
      continue;
    }
    const wasTest = !['added', 'copied'].includes(status) && isTestPath(policy, previous);
    const isTest = status !== 'removed' && isTestPath(policy, filename);
    const paths = contentPaths(file, policy);
    const beforeText = paths.before !== undefined ? before.get(paths.before) : undefined;
    const afterText = paths.after !== undefined ? after.get(paths.after) : undefined;

    if (isConfigLikeContent(previous, beforeText) || isConfigLikeContent(filename, afterText)) {
      findings.push({ files: names, detail: label + 'test runner config changed' });
      continue;
    }

    if (status === 'removed') {
      if (wasTest) {
        findings.push({ files: names, detail: label + 'deleted test file' });
      } else if (names.some(name => frameworkHelpers.has(name))) {
        findings.push({ files: names, detail: label + 'test framework helper changed' });
      }
      continue;
    }

    if (status === 'renamed' && isTest && !wasTest) {
      findings.push({ files: names, detail: label + 'renamed into test paths' });
      continue;
    }

    if (status === 'renamed' && wasTest) {
      const discovered = policy.discovery.test(filename);
      if (!discovered) {
        findings.push({ files: names, detail: label + 'renamed away from test paths' });
        continue;
      }
      const problem = checkTestFileChange(filename, 'modified', beforeText, afterText, beforeTree.scans);
      if (problem) {
        findings.push({ files: names, detail: label + 'moved test file without all its cases (' + problem + ')' });
      }
      continue;
    }

    if (wasTest || isTest) {
      const problem = checkTestFileChange(filename, status, beforeText, afterText, beforeTree.scans);
      if (problem) findings.push({ files: names, detail: label + problem });
      continue;
    }

    if (names.some(name => frameworkHelpers.has(name))) {
      if (status === 'added' || status === 'copied') {
        const check = validateAddedJsTestFile(afterText);
        if (!check.ok) findings.push({ files: names, detail: label + 'test framework helper changed (' + check.reason + ')' });
      } else {
        findings.push({ files: names, detail: label + 'test framework helper changed' });
      }
    }
  }
  return findings;
}

async function collectCommentVerdicts(api, number, identities) {
  const comments = await api.list('/issues/' + number + '/comments');
  const verdicts = [];
  // A larger comment ID breaks ties when GitHub records the same creation timestamp.
  for (const comment of comments.sort((left, right) => right?.id - left?.id)) {
    if (!comment || !numericId(comment.id) || typeof comment.body !== 'string' ||
      !Number.isFinite(Date.parse(comment.created_at))) throw new Error('Invalid PR comment');
    const actorId = comment.user?.id;
    if (!identities.has(actorId)) continue;
    const [line] = comment.body.split(/\r?\n/, 1);
    if (!/^\s*VERDICT\s*:/i.test(line)) continue;

    const match = /^VERDICT: (GO|NO_GO) ([a-f0-9]{40})$/.exec(line);
    const verdict = comment.updated_at !== comment.created_at ? 'EDITED' : match?.[1] ?? 'MALFORMED';
    verdicts.push({ verdict, sha: match?.[2], createdAt: comment.created_at, actorId });
  }
  return verdicts;
}

function reviewedSha(verdicts) {
  const newest = verdicts.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
  if (!newest) throw new Error('Missing review verdict');
  if (newest.verdict === 'EDITED') throw new Error('Edited review verdict. Post a new verdict comment.');
  if (newest.verdict === 'NO_GO') throw new Error('Review verdict is NO_GO');
  if (newest.verdict !== 'GO' || !sha.test(newest.sha)) throw new Error('Malformed review verdict');
  return newest.sha;
}

const inventoryStatuses = new Set(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']);

function resolveLocalSpecifiers(specifiers, filename, paths, extensions) {
  const resolved = [];
  const dir = path.posix.dirname(filename);
  for (const name of specifiers) {
    if (!name.startsWith('.')) continue;
    const base = path.posix.join(dir, name);
    const stem = base.replace(/\.[cm]?jsx?$/, '');
    const candidates = [base, ...extensions.flatMap(ext => [stem + ext, base + '/index' + ext])];
    for (const candidate of candidates) {
      if (paths.has(candidate) && extensions.some(ext => candidate.endsWith(ext))) {
        resolved.push(candidate);
      }
    }
  }
  return resolved;
}

// The initial reads cover the diff. Unchanged runner configs can depend on changed
// modules, so expand their local import graph in batches, once per path per tree.
// Also detect changed non-test files that import or transitively re-export a test framework.
function loadTree(required, policy, filenames, read) {
  const paths = new Set(filenames);
  const extensions = policy.contentGlobs.filter(glob => jsModuleExt.test(glob)).map(glob => glob.slice(1));
  const roots = new Set([...paths].filter(name => isRunnerConfigPath(name) &&
    extensions.some(ext => name.endsWith(ext))));
  const contents = new Map();
  const scans = new Map();
  const dependencies = new Set();
  const frameworkHelpers = new Set();

  function fetch(names) {
    const missing = [...names].filter(name => !contents.has(name));
    if (!missing.length) return;
    const batch = read(missing);
    for (const name of missing) {
      const text = batch.get(name);
      if (typeof text !== 'string' || text.includes('\0')) {
        throw new Error('Cannot read text for review verdict: ' + name);
      }
      contents.set(name, text);
    }
  }

  fetch(new Set([...required, ...roots]));
  let pending = roots;
  while (pending.size) {
    fetch(pending);
    const next = new Set();
    for (const name of pending) {
      const info = cachedScan(scans, name, contents.get(name));
      for (const imported of resolveLocalSpecifiers(info.localSpecifiers, name, paths, extensions)) {
        if (dependencies.has(imported)) continue;
        dependencies.add(imported);
        next.add(imported);
      }
    }
    pending = next;
  }

  // Check changed non-test JS/TS files for direct or transitively re-exported test-framework imports.
  for (const name of required) {
    if (!jsLikeFile.test(name) || isTestPath(policy, name) || isRunnerConfigPath(name)) continue;
    const visited = new Set([name]);
    let frontier = [name];
    let isHelper = false;
    while (frontier.length && !isHelper) {
      fetch(frontier);
      const next = [];
      for (const cur of frontier) {
        const info = cachedScan(scans, cur, contents.get(cur));
        if (info.importsFramework) {
          isHelper = true;
          break;
        }
        for (const target of resolveLocalSpecifiers(info.localReExports, cur, paths, extensions)) {
          if (!visited.has(target)) {
            visited.add(target);
            next.push(target);
          }
        }
      }
      frontier = next;
    }
    if (isHelper) frameworkHelpers.add(name);
  }

  return { contents, dependencies, frameworkHelpers, scans };
}

function inventoryChanges(files, policy) {
  const filenames = new Set();
  const reads = { before: new Set(), after: new Set() };
  for (const file of files) {
    if (!filePath(file?.filename) || !inventoryStatuses.has(file.status) ||
      (file.status === 'renamed' && !filePath(file.previous_filename))) {
      throw new Error('Invalid PR file inventory');
    }
    filenames.add(file.filename);
    if (file.status === 'renamed') filenames.add(file.previous_filename);
    const paths = contentPaths(file, policy);
    if (paths.before) reads.before.add(paths.before);
    if (paths.after) reads.after.add(paths.after);
  }
  const manifests = [...filenames].filter(filename => isPackageManifest(filename, policy));
  const load = (side, paths, read) => loadTree(reads[side], policy, paths, read);
  const needsTrees = Boolean(manifests.length || reads.before.size || reads.after.size);
  return { files, filenames, reads, manifests, load, needsTrees };
}

// Dispatch and CI pass REST file records and { before, after }, each a path -> UTF-8
// string object. Supply full trees or inventory.load(side, treePaths, readBatch).contents
// converted with Object.fromEntries. Omit blobs only for the legacy path-only preflight.
function classifyChanges(files, policy, blobs) {
  const inventory = inventoryChanges(files.map(file =>
    typeof file === 'string' ? { filename: file, status: 'modified' } : file), policy);
  const { filenames, manifests } = inventory;
  if (blobs === undefined) {
    const critical = new Set([...filenames].filter(name =>
      matchesCriticalPath(policy, name) || policy.guardLists.includes(name) || isRunnerConfigPath(name) ||
      (isTestPath(policy, name) && !allowlistedTestExt.test(name))));
    for (const file of inventory.files) {
      const names = file.status === 'renamed' ? [file.previous_filename, file.filename] : [file.filename];
      if (['removed', 'renamed'].includes(file.status) && names.some(name => isTestPath(policy, name))) {
        for (const name of names) critical.add(name);
      }
    }
    return { critical: [...critical], manifests };
  }
  function read(side) {
    const tree = blobs[side] ?? {};
    return inventory.load(side, Object.keys(tree), names => new Map(names.map(name => [name, tree[name]])));
  }
  return classifyInventory(inventory, policy, read('before'), read('after'));
}

function classifyInventory(inventory, policy, beforeTree, afterTree) {
  const { filenames, manifests } = inventory;
  const before = beforeTree.contents;
  const after = afterTree.contents;
  const findings = testFindings(inventory.files, policy, beforeTree, afterTree);
  const flagged = new Set(findings.flatMap(finding => finding.files));
  for (const filename of manifests) {
    const oldScripts = packageScripts(before.get(filename));
    const nowScripts = packageScripts(after.get(filename));
    if (Object.keys({ ...oldScripts, ...nowScripts }).some(key => oldScripts[key] !== nowScripts[key]) ||
      packageTestConfig(before.get(filename)) !== packageTestConfig(after.get(filename))) {
      flagged.add(filename);
    }
  }
  const critical = [...filenames].filter(filename => flagged.has(filename) || matchesCriticalPath(policy, filename));
  return { critical, manifests, findings };
}

function packageScripts(text) {
  if (text === undefined) return {};
  const scripts = JSON.parse(text).scripts ?? {};
  if (typeof scripts !== 'object' || Array.isArray(scripts) ||
    !Object.values(scripts).every(command => typeof command === 'string')) {
    throw new Error('Invalid package scripts');
  }
  return scripts;
}

const packageTestConfigKeys = ['jest', 'vitest', 'playwright', 'mocha', 'ava'];

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function packageTestConfig(text) {
  if (text === undefined) return '{}';
  const parsed = JSON.parse(text);
  const subset = {};
  for (const key of packageTestConfigKeys) {
    if (Object.hasOwn(parsed, key)) subset[key] = parsed[key];
  }
  return canonicalJson(subset);
}

async function mergeBase(api, base, commit, purpose) {
  const comparison = await api.get('/compare/' + base + '...' + commit + '?per_page=1');
  const found = comparison?.merge_base_commit?.sha;
  if (!sha.test(found)) throw new Error('Cannot verify ' + purpose);
  return found;
}

async function enforce(event, policy, api, objects) {
  if (objects.checkout() !== event.base) throw new Error('Verdict policy checkout does not match event base');
  const endpoint = '/pulls/' + event.number;
  const pr = await api.get(endpoint);
  const head = pr.head?.sha;
  if (pr.number !== event.number || pr.state !== 'open' || !sha.test(head) ||
    (event.eventHead && event.eventHead !== head) || !Number.isInteger(pr.changed_files) ||
    pr.changed_files < 0 || pr.changed_files > 3000) throw new Error('Cannot verify PR head or changed-file count');

  const files = await api.list(endpoint + '/files');
  if (files.length !== pr.changed_files || new Set(files.map(file => file?.filename)).size !== files.length) {
    throw new Error('Incomplete PR file inventory');
  }
  const inventory = inventoryChanges(files, policy);
  let forkPoint;
  if (inventory.needsTrees) {
    // Keep checking the proposed package and test edits against the PR's fork point.
    forkPoint = await mergeBase(api, event.base, head, 'PR merge base for package scripts and tests');
    objects.fetch(forkPoint, head);
  }
  function compare(changes, left, right) {
    const tree = (side, commit) => changes.load(side, changes.needsTrees ? objects.files(commit) : [],
      names => objects.contents(commit, names));
    return classifyInventory(changes, policy, tree('before', left), tree('after', right));
  }
  const proposed = compare(inventory, forkPoint, head);

  // The REST inventory also protects changes that are absent from the tested merge diff.
  const critical = new Set(proposed.critical);
  const findings = new Set(proposed.findings.map(finding => finding.detail));
  let addedScope = false;
  if (event.merge) {
    const merged = inventoryChanges(objects.mergeFiles(event.base, head, event.merge), policy);
    const tested = compare(merged, event.base, event.merge);
    // A carried verdict can only establish coverage for files in the PR inventory.
    addedScope = tested.critical.some(filename => !critical.has(filename));
    for (const filename of tested.critical) critical.add(filename);
    for (const finding of tested.findings) findings.add(finding.detail);
  }
  // Name each test removal, skip or ignore entry so the reviewer sees what the verdict covers.
  const report = findings.size ? '\nTest changes that need the critical-change review:\n- ' +
    [...findings].join('\n- ') : '';

  if (critical.size) {
    try {
      await requireVerdict(event, policy, api, objects, head, critical, addedScope);
    } catch (error) {
      error.message += report;
      throw error;
    }
  }

  const current = await api.get(endpoint);
  if (current.head?.sha !== head || current.state !== 'open' || current.changed_files !== pr.changed_files) {
    throw new Error('PR changed while reading verdict evidence');
  }
  return (critical.size ? 'Critical-file review verdict accepted' : 'No critical files changed') + report;
}

async function requireVerdict(event, policy, api, objects, head, critical, addedScope) {
  const verdicts = await policy.collectVerdicts(api, event.number, policy.verdictAccountIds);
  const reviewed = reviewedSha(verdicts);
  if (reviewed !== head) {
    if (addedScope) throw new Error('Review verdict is stale for the critical files');
    objects.fetch(reviewed, head);
    let reviewBase;
    // Compare literal tree entries, including adds, deletions and mode changes.
    for (const filename of critical) {
      if (objects.same(reviewed, head, filename)) continue;
      if (!objects.absent(reviewed, filename) || !objects.absent(head, filename)) {
        throw new Error('Review verdict is stale for the critical files');
      }
      // A reviewed deletion stays reviewed only while the target holds the entry the reviewed commit deleted.
      if (!reviewBase) {
        reviewBase = await mergeBase(api, event.base, reviewed, 'review merge base for deleted critical files');
        objects.fetch(reviewBase);
      }
      if (!objects.same(reviewBase, event.base, filename)) {
        throw new Error('Review verdict is stale for the critical files');
      }
    }
  }
}

function checkDocumentedPaths(docs, policy) {
  const critical = docs.split(/^## /m).find(section => section.startsWith('Critical changes ('));
  assert.ok(critical, 'Missing AGENTS.md critical changes section');
  const [rules, exclusions] = critical.split(/^\*\*Not critical on their own\.\*\*/m);
  assert.ok(exclusions !== undefined, 'Missing AGENTS.md critical changes exclusions');
  const documented = [...rules.matchAll(/`(\/?[\w.-]+(?:\/[\w.-]+)*\/?)`/g)]
    .map(([, filename]) => filename.replace(/^\//, ''));
  assert.ok(documented.length > 0, 'Missing AGENTS.md critical path references');
  const unmapped = documented.filter(filename =>
    !matchesCriticalPath(policy, filename) && !policy.packageScriptFiles.includes(filename));
  assert.deepEqual(unmapped, [], 'Unmapped critical path references in AGENTS.md: ' + unmapped.join(', '));
}

function checkPolicyPaths(policy, files) {
  const unmatched = [...policy.patterns, ...policy.packageScriptFiles, ...policy.guardLists].filter(pattern =>
    !files.some(filename => matchesPattern(pattern, filename)));
  assert.deepEqual(unmatched, [], 'Critical policy paths absent from the candidate tree: ' + unmatched.join(', '));
}

function treeInventory(git, base, head) {
  const fields = git(['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, head, '--']).split('\0');
  if (fields.pop() !== '') throw new Error('Incomplete tree diff');
  const files = [];
  const statuses = { A: 'added', D: 'removed', M: 'modified', T: 'modified' };
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const filename = fields[i++];
    if (!filePath(filename)) throw new Error('Incomplete tree diff');
    if (/^R(?:[0-9]{1,2}|100)$/.test(status)) {
      const renamed = fields[i++];
      if (!filePath(renamed)) throw new Error('Incomplete rename in tree diff');
      files.push({ filename: renamed, previous_filename: filename, status: 'renamed' });
    } else {
      assert.ok(Object.hasOwn(statuses, status), 'Unexpected Git diff status: ' + status);
      files.push({ filename, status: statuses[status] });
    }
  }
  return files;
}

async function checkVerdicts(temp) {
  const source = path.join(temp, 'source');
  const checkout = path.join(temp, 'checkout');
  mkdirSync(source);
  const git = args => gitAt(source, args, 'utf8');
  git(['init', '--template=', '--object-format=sha1', '--initial-branch=base']);
  git(['config', 'user.name', 'Synthetic fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  const criticalFile = 'scripts/deploy/run.sh';
  const renameFile = 'scripts/deploy/rename.sh';
  const scopeFile = 'scripts/deploy/scope.sh';
  const testFile = 'tests/fixture.test.js';
  const mockFile = 'apps/example/src/__mocks__/fixture.js';
  const casesFile = 'tests/cases.test.js';
  const guardFile = 'config/ci/quarantine.json';
  const write = (filename, content) => writeFileSync(path.join(source, filename), content);
  const stage = (filename, content) => {
    write(filename, content);
    git(['add', '--', filename]);
  };
  const commit = message => {
    git(['commit', '-m', message]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  mkdirSync(path.join(source, 'scripts/deploy'), { recursive: true });
  mkdirSync(path.join(source, 'tests'));
  stage(criticalFile, 'base\n');
  stage(renameFile, 'synthetic rename source\n');
  stage(scopeFile, 'scope\n');
  stage(testFile, 'synthetic test\n');
  stage('note.txt', 'synthetic rename source outside the tests\n');
  mkdirSync(path.dirname(path.join(source, mockFile)), { recursive: true });
  stage(mockFile, 'synthetic test double\n');
  stage('package.json', '{}\n');
  stage(casesFile, "test('first case', () => {});\ntest('second case', () => {});\n");
  mkdirSync(path.join(source, 'config/ci'), { recursive: true });
  stage(guardFile, '[]\n');
  const base = commit('Fixture base');
  git(['switch', '--detach', base]);
  stage(criticalFile, 'reviewed\n');
  const old = commit('Reviewed critical edit');
  git(['branch', 'reviewed', old]);

  function buildCase(name, edit, parent = old) {
    git(['switch', '--detach', parent]);
    edit();
    const head = commit(name);
    git(['branch', name, head]);
    return { head, files: treeInventory(git, base, head) };
  }
  const unchanged = buildCase('unchanged', () => stage('note.md', 'synthetic note\n'));
  const added = buildCase('added', () => stage('scripts/deploy/added.sh', 'synthetic addition\n'));
  const removed = buildCase('removed', () => git(['rm', '--', criticalFile]));
  const missingInBoth = buildCase('after-removal', () => stage('note.md', 'synthetic note\n'), removed.head);
  const modeChanged = buildCase('mode-change', () => {
    chmodSync(path.join(source, criticalFile), 0o755);
    git(['update-index', '--chmod=+x', '--', criticalFile]);
  });
  const renamed = buildCase('renamed', () => git(['mv', '--', renameFile, 'moved.sh']));
  const testRemoved = buildCase('test-removed', () => git(['rm', '--', testFile]), base);
  const testRenamed = buildCase('test-renamed', () => git(['mv', '--', testFile, 'moved-test.js']), base);
  const testRenamedIn = buildCase('test-renamed-in', () => git(['mv', '--', 'note.txt', 'tests/moved.txt']), base);
  const testEdited = buildCase('test-edited', () => stage(testFile, 'updated synthetic test\n'), base);
  const testAppended = buildCase('test-appended', () => stage(testFile,
    "synthetic test\ntest('added case', () => { expect(1).toBe(1); });\n"), base);
  const mockRemoved = buildCase('mock-removed', () => git(['rm', '--', mockFile]), base);
  const mockEdited = buildCase('mock-edited', () => stage(mockFile, 'updated test double\n'), base);
  const mockAppended = buildCase('mock-appended', () => stage(mockFile,
    'synthetic test double\nconst extraDouble = 1;\n'), base);
  const scopeChanged = buildCase('scope-change', () => stage(scopeFile, 'scope expanded\n'));
  const nonCritical = buildCase('non-critical', () => stage('note.md', 'synthetic note\n'), base);
  const manifestOnly = buildCase('manifest-metadata', () => stage('package.json', '{"private":true}\n'), base);
  const manifestScripts = buildCase('manifest-scripts', () => stage('package.json', '{"scripts":{"lint":"check"}}\n'), base);
  const casesLowered = buildCase('cases-lowered', () => stage(casesFile, "test('first case', () => {});\n"), base);
  const casesMoved = buildCase('cases-moved', () => {
    mkdirSync(path.join(source, 'tests/moved'), { recursive: true });
    git(['mv', '--', casesFile, 'tests/moved/cases.test.js']);
  }, base);
  const guardEdited = buildCase('guard-edited', () => stage(guardFile, '[{"file":"tests/cases.test.js"}]\n'), base);
  assert.ok(renamed.files.some(file => file.status === 'renamed' && file.previous_filename === renameFile),
    'Git fixture must report a rename out of the critical paths');
  assert.throws(() => treeInventory(() => 'M\0tests/cases.test.js', base, old), /Incomplete tree diff/);
  assert.throws(() => treeInventory(() => 'R100\0tests/cases.test.js\0', base, old), /Incomplete rename/);
  assert.throws(() => treeInventory(() => 'U\0tests/cases.test.js\0', base, old), /Unexpected Git diff status/);
  assert.ok(!unchanged.files.some(file => file.filename === scopeFile) &&
    scopeChanged.files.some(file => file.filename === scopeFile), 'Git fixture must expand the reviewed scope');
  assert.equal(git(['rev-parse', old + ':' + criticalFile]), git(['rev-parse', modeChanged.head + ':' + criticalFile]),
    'Mode-only change must preserve the blob ID');

  gitAt(temp, ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'base', source, checkout]);
  const objects = gitObjects(checkout);
  const head = unchanged.head;
  const event = readEvent('pull_request', { pull_request: { number: 17, base: { sha: base }, head: { sha: head } } });
  const groupEvent = readEvent('merge_group', { merge_group: {
    base_sha: base, head_ref: 'refs/heads/gh-readonly-queue/main/pr-17-' + old,
  } });
  assert.deepEqual(groupEvent, { number: event.number, base });
  assert.throws(() => readEvent('merge_group', { merge_group: { base_sha: base, head_ref: 'refs/heads/main' } }),
    /Cannot identify PR/);

  const config = {
    paths: { production: ['scripts/deploy/**'] },
    contentGlobs: ['*.js', '*.json'],
    packageScriptFiles: ['package.json'],
    testRules: { discovery: '\\.test\\.js$', testPaths: ['(?:^|/)(?:tests|__mocks__)/', '\\.(?:test|spec)\\.[^/.]+$'], guardLists: [guardFile] },
    verdictAccountIds: [11],
    verdictSource: 'comments',
  };
  const policy = readPolicy(config);
  assert.throws(() => readPolicy({ ...config, verdictSource: 'unknown' }), /Invalid critical-path policy/);
  assert.throws(() => readPolicy({ ...config, testRules: { ...config.testRules, guardLists: [] } }),
    /Invalid critical-path policy/);
  const docs = '## Critical changes (fixture)\nRecognize `scripts/deploy/`.\n**Not critical on their own.**';
  checkDocumentedPaths(docs, policy);
  assert.throws(() => checkDocumentedPaths(docs, { ...policy, patterns: ['.github/workflows/**'] }),
    /Unmapped critical path references in AGENTS\.md: scripts\/deploy\//);
  checkPolicyPaths({ ...policy, patterns: ['scripts/deploy/**', criticalFile] }, objects.files());
  assert.throws(() => checkPolicyPaths({ ...policy, patterns: ['scripts/deploy/typo.sh'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: scripts\/deploy\/typo\.sh/);
  assert.throws(() => checkPolicyPaths({ ...policy, patterns: ['scripts/empty/**'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: scripts\/empty\/\*\*/);
  assert.throws(() => checkPolicyPaths({ ...policy, guardLists: ['config/ci/missing.json'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: config\/ci\/missing\.json/);
  let nextId = 0;
  const earlier = '2026-01-01T00:00:00Z';
  const later = '2026-01-02T00:00:00Z';
  const comment = (body, author = 11, created = earlier, updated = created) => ({
    id: ++nextId, body, user: { id: author }, created_at: created, updated_at: updated,
  });
  async function check({ comments = [], candidate = unchanged, changedFiles = candidate.files.length,
    secondHead = candidate.head, state = 'open', request = { ...event, eventHead: candidate.head },
    comparison, routes = [] } = {}) {
    const { number } = event;
    const endpoint = '/pulls/' + number;
    // The helper compares the target with the PR head or with a commit named by a verdict.
    const comparable = [candidate.head, ...comments.map(item => /^VERDICT: GO ([a-f0-9]{40})/.exec(item.body)?.[1])];
    let reads = 0;
    const api = {
      get: async route => {
        if (route.startsWith('/compare/')) {
          routes.push(route);
          const right = comparable.find(commit =>
            commit && route === '/compare/' + request.base + '...' + commit + '?per_page=1');
          assert.ok(right, 'Unexpected compare route: ' + route);
          return comparison ?? { merge_base_commit: { sha: git(['merge-base', request.base, right]).trim() } };
        }
        assert.equal(route, endpoint);
        const currentHead = reads++ ? secondHead : candidate.head;
        return { number, state, head: { sha: currentHead }, changed_files: changedFiles };
      },
      list: async route => {
        if (route === endpoint + '/files') return candidate.files;
        assert.equal(route, '/issues/' + number + '/comments');
        return comments;
      },
    };
    return enforce(request, policy, api, objects);
  }

  await assert.rejects(check(), /Missing review verdict/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head), comment('VERDICT: NO_GO ' + head)] }), /NO_GO/);
  const laterNoGo = comment('VERDICT: NO_GO ' + head, 11, later);
  const earlierGo = comment('VERDICT: GO ' + head);
  await assert.rejects(check({ comments: [earlierGo, laterNoGo] }), /NO_GO/);
  const editedGo = comment('VERDICT: GO ' + head, 11, earlier, later);
  await assert.rejects(check({ comments: [earlierGo, editedGo] }), /Post a new verdict comment/);
  assert.match(await check({ comments: [editedGo, comment('VERDICT: GO ' + head, 11, later)] }), /accepted/);
  const reviewed = [comment('VERDICT: GO ' + old)];
  assert.match(await check({ comments: reviewed }), /accepted/, 'unchanged critical entry');
  for (const [name, candidate] of Object.entries({ added, removed, modeChanged, renamed, scopeChanged })) {
    await assert.rejects(check({ candidate, comments: reviewed }), /stale/, name);
  }
  const reviewedRemoval = [comment('VERDICT: GO ' + removed.head)];
  assert.match(await check({ candidate: removed, comments: reviewedRemoval }), /accepted/);
  assert.match(await check({ candidate: missingInBoth, comments: reviewedRemoval }), /accepted/,
    'A reviewed deletion carries forward while the target keeps the deleted entry');
  const unchangedRoutes = [];
  await check({ comments: reviewed, routes: unchangedRoutes });
  assert.deepEqual(unchangedRoutes, [], 'Only a deleted critical file reads the review merge base');
  await assert.rejects(check({ candidate: testRemoved }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamed }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamedIn }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamed, comments: [comment('VERDICT: GO ' + testRemoved.head)] }), /stale/);
  await assert.rejects(check({ candidate: testEdited }), /Missing review verdict/);
  assert.match(await check({ candidate: testAppended }), /No critical/);
  await assert.rejects(check({ candidate: mockRemoved }), /Missing review verdict/);
  await assert.rejects(check({ candidate: mockEdited }), /Missing review verdict/);
  assert.match(await check({ candidate: mockAppended }), /No critical/);
  await assert.rejects(check({ candidate: casesLowered }),
    /Missing review verdict\n.*\n- tests\/cases\.test\.js: existing test lines modified or removed$/);
  assert.match(await check({ candidate: casesLowered, comments: [comment('VERDICT: GO ' + casesLowered.head)] }),
    /^Critical-file review verdict accepted\n.*\n- tests\/cases\.test\.js: existing test lines modified or removed$/);
  assert.ok(casesMoved.files.some(file => file.status === 'renamed' && file.previous_filename === casesFile),
    'Git fixture must report the test file move as a rename');
  assert.equal(await check({ candidate: casesMoved }), 'No critical files changed', 'A pure test move stays non-critical');
  await assert.rejects(check({ candidate: guardEdited }),
    /Missing review verdict\n.*\n- config\/ci\/quarantine\.json: test guard or quarantine list changed$/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head), comment('VERDICT: GO abc')] }), /Malformed/);
  assert.match(await check({ comments: [comment('VERDICT: GO ' + head + '\r\nVERDICT: NO_GO ' + head)] }), /accepted/);
  const laterLine = comment('Review notes\nVERDICT: NO_GO ' + head, 11, later);
  await assert.rejects(check({ comments: [laterLine] }), /Missing review verdict/);
  assert.match(await check({ comments: [earlierGo, laterLine] }), /accepted/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head, 12)] }), /Missing/);
  const brokenApi = githubClient('example/repo', String(11), async () => ({ ok: false, status: 503 }));
  await assert.rejects(enforce(event, policy, brokenApi, objects), /HTTP 503/);
  const commentsEndpoint = '/issues/17/comments';
  const commentsUrl = 'https://api.github.com/repos/example/repo' + commentsEndpoint + '?per_page=100&page=';
  const pages = firstPage => githubClient('example/repo', String(11), async url => {
    if (url === commentsUrl + '1') {
      return new Response(JSON.stringify(firstPage), { headers: { link: '<' + commentsUrl + '2>; rel="next"' } });
    }
    assert.equal(url, commentsUrl + '2');
    return new Response(JSON.stringify([laterNoGo]));
  });
  const firstPage = [earlierGo, ...Array.from({ length: 99 }, () => comment('Note', 12))];
  await assert.rejects(check({ comments: await pages(firstPage).list(commentsEndpoint) }), /NO_GO/);
  await assert.rejects(pages([earlierGo]).list(commentsEndpoint), /Incomplete GitHub API page/);
  assert.match(await check({ comments: [comment('VERDICT: GO ' + head)] }), /accepted/);
  await assert.rejects(check({ request: groupEvent }), /Missing review verdict/);
  assert.match(await check({ request: groupEvent, comments: [comment('VERDICT: GO ' + head)] }), /accepted/);
  assert.match(await check({ candidate: nonCritical }), /No critical/);
  await assert.rejects(check({ request: { ...event, eventHead: old } }), /Cannot verify PR head/);
  await assert.rejects(check({ state: 'closed' }), /Cannot verify PR head/);
  await assert.rejects(check({ changedFiles: unchanged.files.length + 1 }), /Incomplete/);
  await assert.rejects(check({ changedFiles: 3001 }), /Cannot verify PR head or changed-file count/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head)], secondHead: old }), /PR changed/);
  assert.match(await check({ candidate: manifestOnly }), /No critical/);
  await assert.rejects(check({ candidate: manifestScripts }), /Missing/);
  const manifestRoutes = [];
  await assert.rejects(check({ candidate: manifestScripts, routes: manifestRoutes }), /Missing/);
  assert.deepEqual(manifestRoutes, ['/compare/' + base + '...' + manifestScripts.head + '?per_page=1'],
    'Package scripts compare the event base with the PR head');

  const advanced = buildCase('advanced-target', () => {
    stage(criticalFile, 'reviewed\n');
    stage('package.json', '{"scripts":{"lint":"target-check"}}\n');
  }, base);
  git(['switch', '--detach', advanced.head]);
  git(['merge', '--no-ff', '-m', 'Tested PR merge', nonCritical.head]);
  const tested = git(['rev-parse', 'HEAD']).trim();
  git(['branch', 'tested', tested]);

  function pinnedMerge(name, tree, prHead) {
    const merge = git(['commit-tree', tree + '^{tree}', '-p', advanced.head, '-p', prHead, '-m', name]).trim();
    git(['branch', name, merge]);
    return merge;
  }

  const testedEdit = buildCase('tested-edit', () => stage(criticalFile, 'effective critical edit\n'), tested);
  const testedScripts = buildCase('tested-scripts',
    () => stage('package.json', '{"scripts":{"lint":"merge-check"}}\n'), tested);
  const testedTestRemoval = buildCase('tested-test-removal', () => git(['rm', '--', testFile]), tested);
  const testedCasesLowered = buildCase('tested-cases-lowered',
    () => stage(casesFile, "test('second case', () => {});\n"), tested);
  const pinned = merge => ({ ...event, base: advanced.head, eventHead: nonCritical.head, merge });

  objects.fetch(advanced.head);
  gitAt(checkout, ['checkout', '--detach', advanced.head], 'utf8');
  assert.match(await check({ candidate: nonCritical, request: pinned(tested) }), /No critical/,
    'A critical edit already on the pinned target is outside the tested diff');
  await assert.rejects(check({ candidate: nonCritical, request: { ...pinned(tested), base } }),
    /checkout does not match event base/);
  await assert.rejects(check({ candidate: nonCritical, request: pinned(advanced.head) }),
    /Verdict merge parents do not match/);
  await assert.rejects(check({ candidate: nonCritical, request: pinned(pinnedMerge('wrong-head', tested, old)) }),
    /Verdict merge parents do not match/);

  for (const [name, tree] of Object.entries({ testedEdit, testedScripts, testedTestRemoval, testedCasesLowered })) {
    const request = pinned(pinnedMerge(name, tree.head, nonCritical.head));
    await assert.rejects(check({ candidate: nonCritical, request }), /Missing review verdict/, name);
    await assert.rejects(check({ candidate: nonCritical, request, comments: reviewed }), /stale/, name);
    assert.match(await check({ candidate: nonCritical, request, comments: [comment('VERDICT: GO ' + nonCritical.head)] }),
      /accepted/, name);
  }

  const proposedOnly = { head: old, files: treeInventory(git, base, old) };
  const request = { ...pinned(pinnedMerge('already-on-target', advanced.head, old)), eventHead: old };
  await assert.rejects(check({ candidate: proposedOnly, request }), /Missing review verdict/,
    'The REST inventory still protects a proposed critical edit that is absent from the tested diff');

  // A reviewed deletion followed by a merge from the target (#2119).
  const targetAddedFile = 'scripts/deploy/target-added.sh';
  const deletion = buildCase('pr-deletion', () => git(['rm', '--', criticalFile]), base);
  const otherReview = buildCase('pr-other-critical', () => stage(scopeFile, 'other reviewed edit\n'), base);
  const targetNote = buildCase('target-note', () => stage('target.md', 'synthetic target note\n'), base).head;
  const targetAdd = buildCase('target-add', () => stage(targetAddedFile, 'synthetic target addition\n'), base).head;
  const targetEdit = buildCase('target-edit', () => stage(criticalFile, 'target edit\n'), base).head;
  function fromTarget(name, target, prHead, resolve = () => {}) {
    git(['switch', '--detach', prHead]);
    try {
      git(['merge', '--no-ff', '--no-commit', target]);
    } catch {
      // The modify/delete fixture conflicts. Its resolver keeps the PR's deletion.
    }
    resolve();
    git(['commit', '--no-edit', '-m', name]);
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['branch', name, head]);
    return { head, files: treeInventory(git, target, head) };
  }
  function onTarget(target, candidate) {
    const merge = git(['commit-tree', candidate.head + '^{tree}', '-p', target, '-p', candidate.head,
      '-m', 'Tested target merge']).trim();
    git(['branch', 'tested-' + candidate.head, merge]);
    objects.fetch(target);
    gitAt(checkout, ['checkout', '--detach', target], 'utf8');
    return {
      pr: { ...event, base: target, eventHead: candidate.head, merge },
      group: readEvent('merge_group', { merge_group: {
        base_sha: target, head_ref: 'refs/heads/gh-readonly-queue/main/pr-17-' + candidate.head,
      } }),
    };
  }
  const reviewedDeletion = [comment('VERDICT: GO ' + deletion.head)];

  const kept = fromTarget('kept-deletion', targetNote, deletion.head);
  const keptRequests = onTarget(targetNote, kept);
  assert.ok(kept.files.some(file => file.filename === criticalFile && file.status === 'removed'),
    'Git fixture must keep the reviewed deletion after merging the target');
  for (const [kind, request] of Object.entries(keptRequests)) {
    await assert.rejects(check({ candidate: kept, request }), /Missing review verdict/, kind);
    const routes = [];
    assert.match(await check({ candidate: kept, request, comments: reviewedDeletion, routes }), /accepted/, kind);
    assert.deepEqual(routes, ['/compare/' + targetNote + '...' + deletion.head + '?per_page=1'], kind);
    for (const comparison of [{}, { merge_base_commit: null }, { merge_base_commit: { sha: 'abc' } }]) {
      await assert.rejects(check({ candidate: kept, request, comments: reviewedDeletion, comparison }),
        /Cannot verify review merge base for deleted critical files/, kind);
    }
  }

  const readded = buildCase('readded', () => stage(criticalFile, 'readded\n'), kept.head);
  const readdedFiles = { head: readded.head, files: treeInventory(git, targetNote, readded.head) };
  await assert.rejects(check({ candidate: readdedFiles, request: onTarget(targetNote, readdedFiles).pr,
    comments: reviewedDeletion }), /stale/, 'A re-added critical file needs a new verdict');

  // Attack 1: the target adds a critical file after the reviewed commit and a later PR commit deletes it.
  const mergedAdd = fromTarget('merged-target-add', targetAdd, otherReview.head);
  const deletedAdd = buildCase('deleted-target-add', () => git(['rm', '--', targetAddedFile]), mergedAdd.head);
  const deletedAddFiles = { head: deletedAdd.head, files: treeInventory(git, targetAdd, deletedAdd.head) };
  assert.ok(deletedAddFiles.files.some(file => file.filename === targetAddedFile && file.status === 'removed'),
    'Git fixture must delete the critical file the target added');
  for (const [kind, request] of Object.entries(onTarget(targetAdd, deletedAddFiles))) {
    await assert.rejects(check({ candidate: deletedAddFiles, request,
      comments: [comment('VERDICT: GO ' + otherReview.head)] }), /stale/, 'target-added file ' + kind);
    assert.match(await check({ candidate: deletedAddFiles, request,
      comments: [comment('VERDICT: GO ' + deletedAdd.head)] }), /accepted/, kind);
  }

  // Attack 2: the target edits the file after the reviewed deletion and the PR merge keeps the deletion.
  const keptOverEdit = fromTarget('kept-over-target-edit', targetEdit, deletion.head,
    () => git(['rm', '--quiet', '--', criticalFile]));
  assert.ok(keptOverEdit.files.some(file => file.filename === criticalFile && file.status === 'removed') &&
    git(['rev-parse', base + ':' + criticalFile]) !== git(['rev-parse', targetEdit + ':' + criticalFile]),
  'Git fixture must delete the target edit, not the reviewed entry');
  for (const [kind, request] of Object.entries(onTarget(targetEdit, keptOverEdit))) {
    await assert.rejects(check({ candidate: keptOverEdit, request, comments: reviewedDeletion }), /stale/,
      'target-edited file ' + kind);
    assert.match(await check({ candidate: keptOverEdit, request,
      comments: [comment('VERDICT: GO ' + keptOverEdit.head)] }), /accepted/, kind);
  }
}

async function selfCheck(root, policy) {
  checkDocumentedPaths(readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), policy);
  checkPolicyPaths(policy, gitObjects(root).files());
  const temp = mkdtempSync(path.join(tmpdir(), 'review-verdict-'));
  try {
    await checkVerdicts(temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log('Review verdict self-checks passed');
}

async function main(env) {
  const root = path.resolve(__dirname, '../..');
  const policy = readPolicy(JSON.parse(readFileSync(path.join(root, 'config/ci/critical-paths.json'), 'utf8')));
  if (process.argv[2] === '--self-check') return selfCheck(root, policy);
  const event = readEvent(env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')));
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    if (!sha.test(env.GITHUB_SHA)) throw new Error('Cannot identify tested PR merge SHA');
    event.merge = env.GITHUB_SHA;
  }
  console.log(await enforce(event, policy, githubClient(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN), gitObjects(root)));
}

if (require.main === module) {
  main(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { classifyChanges, inventoryChanges, enforce, matchesCriticalPath, readPolicy };
