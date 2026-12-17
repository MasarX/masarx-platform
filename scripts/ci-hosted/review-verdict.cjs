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

const runnerConfigPath = /(?:^|\/)(?:(?:jest|vitest|playwright|detox|cypress|mocha|ava|karma)(?:[.-][\w.-]*)?\.(?:config|workspace)(?:\.[\w.-]+)?|(?:jest|vitest|playwright)\.config(?:\.[\w.-]+)?|vitest\.workspace(?:\.[\w.-]+)?|\.(?:mocharc|detoxrc)(?:\.[\w.-]+)?|conftest\.py)$/i;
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
        beforeIndex: prefix,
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
          beforeIndex: bi,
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
      beforeIndex: bEnd,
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
  let outLen = 0;
  const stringsByPos = new Map();
  const emit = piece => {
    out.push(piece);
    outLen += piece.length;
  };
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
    emit(' TPL ');
    while (j < text.length) {
      const c = text[j];
      if (c === '\\') {
        if (j + 1 >= text.length) return { ok: false, reason: 'unclosed escape in template' };
        j += 2;
      } else if (c === '`') {
        return { ok: true, nextIndex: j + 1, enteredExpr: false };
      } else if (c === '$' && text[j + 1] === '{') {
        emit(' ( ');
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
      emit(' ');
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
      emit('\n');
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
      emit(' ');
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
      stringsByPos.set(outLen + 1, text.slice(i + 1, j));
      emit(' STR ');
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
      emit(' REG ');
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
      emit(ch);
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
        emit(' ) ');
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
      emit(ch);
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
      emit(word);
      i = j;
      regexAllowed = !afterDot && jsRegexAfterKeywords.has(word);
      prevTok = word;
      afterDot = false;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < text.length && (isIdentCont(text.charCodeAt(j)) || text[j] === '.')) j++;
      emit(text.slice(i, j));
      i = j;
      regexAllowed = false;
      prevTok = 'NUM';
      afterDot = false;
      continue;
    }
    if (ch === '=' && text[i + 1] === '>') {
      emit('=>');
      i += 2;
      regexAllowed = true;
      prevTok = '=>';
      afterDot = false;
      continue;
    }
    if (ch === '?' && text[i + 1] === '.' && !(text.charCodeAt(i + 2) >= 48 && text.charCodeAt(i + 2) <= 57)) {
      emit('?.');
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
      emit(';');
      i++;
      regexAllowed = true;
      prevTok = ';';
      afterDot = false;
      continue;
    }
    emit(ch);
    i++;
    afterDot = ch === '.';
    regexAllowed = ch !== '.' && ch !== '!';
    prevTok = ch;
  }

  if (delimStack.length !== 0) return { ok: false, reason: 'unbalanced delimiter' };
  return { ok: true, codeOnly: out.join(''), stringsByPos };
}

// Banned constructs in any added JS/TS test hunk (checked on comment/string-masked `codeOnly`).
// All patterns are strictly linear O(n) with no unbounded cross-token scans.
const jsBannedChecks = [
  [/(?:\.|\?\.)\s*(?:skip|skipIf|runIf|fixme|todo|fail|fails|only)\b/, 'skip/focus/fail modifier'],
  [/(?<![\w$.])(?:x(?:it|test|describe)|f(?:it|test|describe))\s*(?:\(|\?\.)/, 'x/f runner alias'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest|mock|sinon|Object|Reflect|process|globalThis|global|window|self)\s*(?:\?\.)?\s*\[/, 'computed runner/global access'],
  [/\]\s*(?:\?\.)?\s*\(/, 'computed property invocation'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|vi|jest)\s*\?\./, 'optional chain on runner'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)(?:\s*\.\s*[\w$]+){0,4}\s*\.\s*(?:call|apply|bind)\s*\(/, 'reflective runner invocation'],
  [/(?<![\w$.])expect\s*(?:\.|\?\.)\s*(?:extend|addSnapshotSerializer|addEqualityTesters|setState|soft)\b/, 'expect mutation/config/soft API'],
  [/(?<![\w$.])(?:vi|jest|mock|sinon)\s*(?:\.|\?\.)\s*(?:setConfig|retryTimes|setTimeout|mock|doMock|unmock|spyOn|stubGlobal|stubEnv|resetModules|useFakeTimers|useRealTimers|clearAllMocks|resetAllMocks|restoreAllMocks|mockObject|disableAutomock|enableAutomock|dontMock|setMock|hoisted|unstable_mockModule|setSystemTime|module|stub|replace)\b/, 'runner config/mock/spy API'],
  [/(?<![\w$.])(?:test|it|describe|suite)(?:\s*\.\s*[\w$]+){0,3}\s*(?:\.|\?\.)\s*(?:setTimeout|use|configure|slow|extend)\b/, 'runner timeout/config API'],
  [/(?<![\w$.])(?:globalThis|global|window|self)\b/, 'global object access'],
  [/(?<![\w$.])process\s*(?:\.|\?\.)\s*(?:env|exit|abort|kill|chdir)\b/, 'process env/exit access'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)\s*=(?!=)/, 'runner/assertion reassignment'],
  [/\b(?:const|let|var|function|class)\s+(?:test|it|describe|suite|expect|assert|vi|jest)\b/, 'runner/assertion shadowing'],
  [/(?<![=<>!])=\s*(?:test|it|describe|suite|expect|assert|process|(?:vi|jest)(?!\s*\.\s*fn\s*(?:<|\()))\b/, 'runner/process aliasing'],
  [/\}\s*\)\s*\(/, 'immediately invoked function expression'],
  [/(?<![\w$.])(?:beforeAll|beforeEach|afterAll|afterEach)\s*\(/, 'lifecycle hook addition'],
  [/\b(?:Object\s*\.\s*(?:defineProperty|defineProperties|assign|setPrototypeOf)|Reflect\b|Proxy\b|eval\b|Function\b|delete\b)/, 'dynamic/metaprogramming construct'],
  [/(?<![\w$.])import\s*\(/, 'dynamic import'],
  [/\b(?:__proto__|prototype)\b/, 'prototype mutation/access'],
  [/(?:\.|\?\.)\s*constructor\b/, 'constructor property access'],
  [/\b(?:export\s+default|defineConfig\s*\(|testIgnore|testPathIgnorePatterns|testMatch|testRegex|grepInvert|passWithNoTests)\b/, 'config/selection construct'],
];

const jsRequirePattern = /\brequire\b/;
const jsRunnerTypeCastPattern = /(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)\s+(?:as|satisfies)\b/;
const jsRunnerOrAssertionPkg = /^(?:vitest|@jest\/globals|@playwright\/test|playwright\/test|node:test|node:assert|assert|jest|mocha|bun:test|ava|@testing-library\/[\w.-]+)(?:\/|$)/;
const jsPureRunnerPrimitives = new Set([
  'test', 'it', 'describe', 'suite', 'expect', 'assert',
  'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
]);

const jsProtectedNames = new Set([
  'test', 'it', 'describe', 'suite', 'expect', 'assert', 'vi', 'jest', 'sinon', 'mock',
  'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
  'globalThis', 'global', 'window', 'self', 'process', 'require', 'module', 'exports',
  'Object', 'Reflect', 'Proxy', 'Function', 'eval', 'Array', 'String', 'Number', 'Boolean',
  'Promise', 'JSON', 'Math', 'Date', 'RegExp', 'Error', 'Map', 'Set', 'Symbol', 'console',
  'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'undefined', 'NaN', 'Infinity',
]);
const jsExpectAllowedProps = new Set([
  'assertions', 'hasAssertions', 'any', 'anything',
  'arrayContaining', 'objectContaining', 'stringContaining', 'stringMatching', 'closeTo', 'not',
]);
const jsAssertAllowedMethods = new Set([
  'equal', 'notEqual', 'strictEqual', 'notStrictEqual',
  'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual',
  'ok', 'fail', 'ifError', 'throws', 'doesNotThrow', 'rejects', 'doesNotReject',
  'match', 'doesNotMatch', 'partialDeepStrictEqual',
]);
const jsSafeBuiltinStaticMethods = new Map([
  ['Promise', new Set(['resolve', 'reject', 'all', 'allSettled', 'race', 'any'])],
  ['JSON', new Set(['stringify', 'parse'])],
  ['Math', new Set([
    'abs', 'acos', 'acosh', 'asin', 'asinh', 'atan', 'atan2', 'atanh', 'cbrt', 'ceil', 'clz32',
    'cos', 'cosh', 'exp', 'expm1', 'floor', 'fround', 'hypot', 'imul', 'log', 'log10', 'log1p',
    'log2', 'max', 'min', 'pow', 'random', 'round', 'sign', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc',
  ])],
  ['Number', new Set(['isFinite', 'isNaN', 'isInteger', 'isSafeInteger', 'parseInt', 'parseFloat'])],
  ['Array', new Set(['isArray', 'from', 'of'])],
  ['Object', new Set(['keys', 'values', 'entries', 'fromEntries', 'hasOwn', 'is'])],
  ['Date', new Set(['now', 'parse', 'UTC'])],
  ['String', new Set(['fromCharCode', 'fromCodePoint', 'raw'])],
]);
const jsSafeConstructors = new Set([
  'Array', 'Boolean', 'Date', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'URIError',
  'Map', 'Number', 'RegExp', 'Set', 'String', 'URL', 'URLSearchParams',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'ArrayBuffer', 'DataView', 'WeakMap', 'WeakSet',
]);
const jsLiteralOrKeywordIds = new Set([
  'STR', 'TPL', 'REG', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity',
  'new', 'typeof', 'void', 'await', 'async', 'as', 'satisfies', 'in', 'instanceof', 'of',
  'return', 'throw', 'yield', 'case', 'else', 'do', 'if', 'while', 'for', 'switch', 'catch',
  'try', 'finally', 'break', 'continue', 'const', 'let', 'var', 'function', 'export', 'default',
  'import', 'from', 'type', 'interface', 'enum', 'declare', 'keyof', 'readonly',
]);
const jsNonCallPrevIds = new Set([
  'if', 'while', 'for', 'switch', 'catch', 'with', 'return', 'throw', 'yield', 'await',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'case', 'else', 'do', 'new',
  'function', 'async', 'export', 'default', 'import', 'as', 'satisfies',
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
  let hasCallOrMember = false;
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
      if (!hasCallOrMember && (word === 'TPL' || word === 'new' || word === 'delete' ||
        word === 'with' || word === 'for' || word === 'function')) hasCallOrMember = true;
      tokens.push({ type: 'id', value: word, pos: i });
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
      tokens.push({ type: 'num', value: codeOnly.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === ')' || ch === ']' || ch === '}') {
      hasDelim = true;
      if (!hasCallOrMember && (ch === '(' || ch === '[' || ch === '{')) hasCallOrMember = true;
      tokens.push({ type: 'punc', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ';' || ch === ',' || ch === ':' || ch === '~') {
      tokens.push({ type: 'punc', value: ch, pos: i });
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
    if (op === '.' || op === '?.' || op === '=>') hasCallOrMember = true;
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
  return { tokens, match, hasSensitive, assignCount, hasUpdate, hasCallOrMember };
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
        jsAssertAllowedMethods.has(tokens[i + 2].value) && tokens[i + 3].value === '(') continue;
      if (next === '.' && i + 5 < tokens.length && tokens[i + 2].value === 'strict' &&
        tokens[i + 3].value === '.' && tokens[i + 4].type === 'id' &&
        jsAssertAllowedMethods.has(tokens[i + 4].value) && tokens[i + 5].value === '(') continue;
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

// Single-pass O(T) deny-by-default structural checker ensuring no added JS/TS code
// mutates shared state via member calls, assignments, updates, deletions, tagged templates,
// member constructors, for-in/of targets, or tainted local aliases/extracted methods.
function checkJsSharedStateAndMutations(tokInfo, topFresh, topTainted) {
  const { tokens, match, assignCount, hasUpdate, hasCallOrMember } = tokInfo;
  if (!tokens.length) return OK;

  // Fast O(T) zero-allocation path for simple literal/alias declarations (e.g. `const v_0 = 0 + 1;`).
  if (!hasCallOrMember && !hasUpdate && assignCount === 1 && tokens.length >= 3 &&
    (tokens[0].value === 'const' || tokens[0].value === 'let' || tokens[0].value === 'var') &&
    tokens[1].type === 'id' && tokens[2].value === '=') {
    const end = tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
    let tainted = false;
    for (let k = 3; k < end; k++) {
      if (tokens[k].type === 'id' && !jsLiteralOrKeywordIds.has(tokens[k].value) && !topFresh.has(tokens[k].value)) {
        tainted = true;
        break;
      }
    }
    if (tainted) topTainted.add(tokens[1].value);
    else topFresh.add(tokens[1].value);
    return OK;
  }

  const safeAssignIndices = new Set();
  const nonCallParenIndices = new Set();
  const scopePushAtBrace = new Map();
  const arrowExprParams = new Map();
  const genericOpenForClose = new Map();
  const failLimit = { value: -1 };

  // Pre-pass 1: locate function/arrow/catch/method scopes, parameter parens, default `=`, and generic `<...>`.
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    const prev = i > 0 ? tokens[i - 1].value : '';
    if (v === '<' && i > 0 && (tokens[i - 1].type === 'id' || prev === ')' || prev === ']')) {
      const closeAngle = matchGenericAngle(tokens, i, failLimit);
      if (closeAngle >= 0) genericOpenForClose.set(closeAngle, i);
      continue;
    }
    if (prev === '.' || prev === '?.') continue;
    if ((v === 'with' || v === 'delete') && !isObjectKeyPosition(tokens, i)) {
      return { ok: false, reason: 'disallowed ' + v + ' statement/operator' };
    }
    if (v === 'function') {
      let cur = i + 1;
      if (cur < tokens.length && tokens[cur].value === '*') cur++;
      const params = [];
      if (cur < tokens.length && tokens[cur].type === 'id') {
        cur++;
      }
      if (cur < tokens.length && tokens[cur].value === '<') {
        const closeAngle = matchGenericAngle(tokens, cur, failLimit);
        if (closeAngle >= 0) cur = closeAngle + 1;
      }
      if (cur < tokens.length && tokens[cur].value === '(' && match && match[cur] >= 0) {
        nonCallParenIndices.add(cur);
        collectParamNames(tokens, cur, match, safeAssignIndices, params);
        cur = match[cur] + 1;
        if (cur < tokens.length && tokens[cur].value === ':') {
          cur = skipTsType(tokens, cur + 1, match, tsStopBraceSemi, false);
        }
        if (cur >= 0 && cur < tokens.length && tokens[cur].value === '{') {
          scopePushAtBrace.set(cur, { params, isFn: true });
        }
      }
    } else if (v === '=>') {
      const params = [];
      if (i > 0 && tokens[i - 1].type === 'id') {
        params.push(tokens[i - 1].value);
      } else {
        let p = i - 1;
        while (p >= 0 && tokens[p].value !== ')' && tokens[p].value !== ';' && tokens[p].value !== '{' && tokens[p].value !== '=>') p--;
        if (p >= 0 && tokens[p].value === ')' && match && match[p] >= 0) {
          nonCallParenIndices.add(match[p]);
          collectParamNames(tokens, match[p], match, safeAssignIndices, params);
        }
      }
      if (i + 1 < tokens.length && tokens[i + 1].value === '{') {
        scopePushAtBrace.set(i + 1, { params, isFn: true });
      } else {
        arrowExprParams.set(i, params);
      }
    } else if (v === 'catch' && i + 1 < tokens.length && tokens[i + 1].value === '(' && match && match[i + 1] >= 0) {
      const catchParams = [];
      nonCallParenIndices.add(i + 1);
      collectParamNames(tokens, i + 1, match, safeAssignIndices, catchParams);
      const afterParen = match[i + 1] + 1;
      if (afterParen < tokens.length && tokens[afterParen].value === '{') {
        scopePushAtBrace.set(afterParen, { params: catchParams, isFn: false });
      }
    } else if (tokens[i].type === 'id' && i + 1 < tokens.length && tokens[i + 1].value === '(' &&
      match && match[i + 1] >= 0 && (prev === '{' || prev === ',' || prev === 'async' || prev === '*' || prev === 'get' || prev === 'set') &&
      !jsNonCallPrevIds.has(v)) {
      let after = match[i + 1] + 1;
      if (after < tokens.length && tokens[after].value === ':') {
        after = skipTsType(tokens, after + 1, match, tsStopBraceSemi, false);
      }
      if (after >= 0 && after < tokens.length && tokens[after].value === '{') {
        const methodParams = [];
        nonCallParenIndices.add(i + 1);
        collectParamNames(tokens, i + 1, match, safeAssignIndices, methodParams);
        scopePushAtBrace.set(after, { params: methodParams, isFn: true });
      }
    }
  }

  const scopeStack = [{ fresh: topFresh, tainted: topTainted, inFn: false, isBrace: false, exprAtDepth: -1 }];
  const recvMemo = new Map();
  let delimDepth = 0;

  const lookupScope = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].tainted.has(name)) return 'tainted';
      if (scopeStack[s].fresh.has(name)) return 'fresh';
    }
    return null;
  };

  const isFreshLocalInFnScope = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].tainted.has(name)) return false;
      if (scopeStack[s].fresh.has(name)) return scopeStack[s].inFn;
    }
    return false;
  };

  const taintBinding = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].fresh.has(name)) {
        scopeStack[s].fresh.delete(name);
        scopeStack[s].tainted.add(name);
        return;
      }
      if (scopeStack[s].tainted.has(name)) return;
    }
  };

  const isSpanPureFunctionOrMock = (start, end) => {
    if (start >= end) return false;
    let cur = start;
    if (tokens[cur].value === 'async') cur++;
    if (cur < end && tokens[cur].value === 'function') return true;
    // Arrow function spanning `[start, end)`.
    if (cur < end && tokens[cur].value === '<') {
      const ca = matchGenericAngle(tokens, cur, failLimit);
      if (ca >= 0 && ca + 1 < end) cur = ca + 1;
    }
    if (cur < end && tokens[cur].type === 'id' && cur + 1 < end && tokens[cur + 1].value === '=>') return true;
    if (cur < end && tokens[cur].value === '(' && match && match[cur] >= 0 && match[cur] < end) {
      let after = match[cur] + 1;
      if (after < end && tokens[after].value === ':') {
        after = skipTsType(tokens, after + 1, match, tsStopArrow, true);
      }
      if (after >= 0 && after < end && tokens[after].value === '=>') return true;
    }
    // Fresh local mock `vi.fn(...)` or `jest.fn(...)`.
    if ((tokens[start].value === 'vi' || tokens[start].value === 'jest') &&
      start + 2 < end && tokens[start + 1].value === '.' && tokens[start + 2].value === 'fn') {
      let p = start + 3;
      if (p < end && tokens[p].value === '<') {
        const ca = matchGenericAngle(tokens, p, failLimit);
        if (ca >= 0) p = ca + 1;
      }
      if (p < end && tokens[p].value === '(' && match && match[p] === end - 1) return true;
    }
    return false;
  };

  // Determine whether an expression span `[start, end)` may alias or derive from shared/tainted state.
  // Skips inner function/arrow bodies in O(1) so total work across the statement stays strictly O(T).
  const exprSpanIsTainted = (start, end) => {
    if (start >= end) return false;
    if (isSpanPureFunctionOrMock(start, end)) return false;
    for (let k = start; k < end; k++) {
      const tok = tokens[k];
      const v = tok.value;
      if (v === '{' && scopePushAtBrace.has(k) && match && match[k] >= 0) {
        k = match[k];
        continue;
      }
      if (v === 'as' || v === 'satisfies') {
        const next = skipTsType(tokens, k + 1, match, tsStopSuffix, false);
        if (next > k) {
          k = Math.min(next, end) - 1;
          continue;
        }
      }
      if (tok.type === 'id') {
        const prev = k > start ? tokens[k - 1].value : '';
        if (prev === '.' || prev === '?.') continue;
        if (isObjectKeyPosition(tokens, k)) continue;
        if (jsLiteralOrKeywordIds.has(v)) continue;
        if (prev === 'new' && jsSafeConstructors.has(v)) {
          if (k + 1 < end && tokens[k + 1].value === '<') {
            const ca = matchGenericAngle(tokens, k + 1, failLimit);
            if (ca >= 0 && ca < end) k = ca;
          }
          continue;
        }
        if (jsSafeBuiltinStaticMethods.has(v) && k + 2 < end && tokens[k + 1].value === '.' &&
          tokens[k + 2].type === 'id' && jsSafeBuiltinStaticMethods.get(v).has(tokens[k + 2].value)) {
          continue;
        }
        if ((v === 'vi' || v === 'jest') && k + 2 < end && tokens[k + 1].value === '.' && tokens[k + 2].value === 'fn') {
          continue;
        }
        // Any call to an arbitrary local/external function can return a reference to shared state.
        let afterId = k + 1;
        if (afterId < end && tokens[afterId].value === '<') {
          const ca = matchGenericAngle(tokens, afterId, failLimit);
          if (ca >= 0 && ca < end) afterId = ca + 1;
        }
        if (afterId < end && tokens[afterId].value === '(') return true;
        if (lookupScope(v) === 'fresh') continue;
        return true;
      }
    }
    return false;
  };

  // Strictly O(1) amortized (memoized per token index) deny-by-default receiver classifier.
  const classifyReceiver = idx => {
    if (idx < 0 || idx >= tokens.length) return { kind: 'expr' };
    if (recvMemo.has(idx)) return recvMemo.get(idx);
    let res = { kind: 'expr' };
    const tok = tokens[idx];
    if (tok.value === ')') {
      const open = match ? match[idx] : -1;
      if (open > 0) {
        let before = open - 1;
        if (tokens[before].value === '>' && genericOpenForClose.has(before)) {
          before = genericOpenForClose.get(before) - 1;
        }
        if (before >= 0 && tokens[before].type === 'id') {
          const name = tokens[before].value;
          const prevBefore = before > 0 ? tokens[before - 1].value : '';
          if (prevBefore !== '.' && prevBefore !== '?.') {
            res = name === 'expect' ? { kind: 'expect_chain' } : { kind: 'call_result' };
          } else if (prevBefore === '.') {
            const parent = classifyReceiver(before - 2);
            if (parent.kind === 'expect_chain') res = { kind: 'expect_chain' };
            else if (parent.kind === 'expect' && jsExpectAllowedProps.has(name)) res = { kind: 'expect_chain' };
            else if (parent.kind === 'runner' && name === 'each') res = { kind: 'runner_each' };
            else if (parent.kind === 'runner' && jsRunnerAllowedProps.has(name)) res = { kind: 'runner' };
            else res = { kind: 'call_result' };
          }
        }
      }
    } else if (tok.value === ']') {
      res = { kind: 'subscript' };
    } else if (tok.type === 'id') {
      const name = tok.value;
      const prev = idx > 0 ? tokens[idx - 1].value : '';
      if (prev !== '.' && prev !== '?.') {
        const localKind = lookupScope(name);
        if (localKind === 'fresh') res = { kind: 'fresh_local', name };
        else if (localKind === 'tainted') res = { kind: 'before_or_tainted', name };
        else if (name === 'expect') res = { kind: 'expect' };
        else if (name === 'assert') res = { kind: 'assert' };
        else if (name === 'test' || name === 'it' || name === 'describe' || name === 'suite') res = { kind: 'runner' };
        else if (name === 'vi' || name === 'jest') res = { kind: 'vi_jest' };
        else if (jsSafeBuiltinStaticMethods.has(name)) res = { kind: 'builtin_static', name };
        else res = { kind: 'before_or_tainted', name };
      } else if (prev === '.') {
        const parent = classifyReceiver(idx - 2);
        if (parent.kind === 'expect' && name === 'not') res = { kind: 'expect' };
        else if (parent.kind === 'expect_chain' && !jsBannedCallMethods.has(name) &&
          name !== '__proto__' && name !== 'prototype' && name !== 'constructor') res = { kind: 'expect_chain' };
        else if (parent.kind === 'assert' && name === 'strict') res = { kind: 'assert' };
        else if (parent.kind === 'runner' && jsRunnerAllowedProps.has(name)) res = { kind: 'runner' };
        else if (parent.kind === 'fresh_local' && name !== '__proto__' && name !== 'prototype' && name !== 'constructor') {
          res = { kind: 'fresh_local', name: parent.name };
        } else {
          res = { kind: 'before_or_tainted' };
        }
      } else {
        res = { kind: 'before_or_tainted' };
      }
    }
    recvMemo.set(idx, res);
    return res;
  };

  const popExprScopes = (minDepth, exactOnly) => {
    while (scopeStack.length > 1) {
      const top = scopeStack[scopeStack.length - 1];
      if (top.exprAtDepth < 0) break;
      if (exactOnly ? top.exprAtDepth === minDepth : top.exprAtDepth >= minDepth) scopeStack.pop();
      else break;
    }
  };

  // Pass 2: walk every token tracking scopes/taint and validating all calls, mutations, updates, new, for-in/of, and tagged templates.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const v = tok.value;
    const prev = i > 0 ? tokens[i - 1].value : '';
    const afterDot = prev === '.' || prev === '?.';

    if (v === ',' || v === ';') {
      popExprScopes(delimDepth, true);
      continue;
    }

    if (v === '{') {
      delimDepth++;
      const pushInfo = scopePushAtBrace.get(i);
      const curInFn = scopeStack[scopeStack.length - 1].inFn || Boolean(pushInfo?.isFn);
      scopeStack.push({
        fresh: new Set(),
        tainted: new Set(pushInfo ? pushInfo.params : []),
        inFn: curInFn,
        isBrace: true,
        exprAtDepth: -1,
      });
      continue;
    }

    if (v === '}') {
      delimDepth--;
      popExprScopes(delimDepth + 1, false);
      if (scopeStack.length > 1 && scopeStack[scopeStack.length - 1].isBrace) {
        scopeStack.pop();
      }
      continue;
    }

    if (v === '(' || v === '[') {
      if (v === '(' && !nonCallParenIndices.has(i)) {
        // Determine whether `(` is a call expression.
        let prevIdx = i - 1;
        if (prevIdx >= 0 && tokens[prevIdx].value === '>' && genericOpenForClose.has(prevIdx)) {
          prevIdx = genericOpenForClose.get(prevIdx) - 1;
        }
        if (prevIdx >= 0) {
          const pt = tokens[prevIdx];
          const pv = pt.value;
          const isNewCtorCall = pt.type === 'id' && prevIdx > 0 && tokens[prevIdx - 1].value === 'new';
          const isCall = !isNewCtorCall && (
            pv === '?.' || pv === ']' || pv === ')' ||
            (pt.type === 'id' && !jsNonCallPrevIds.has(pv))
          );
          if (isCall) {
            if (pv === '?.') return { ok: false, reason: 'optional call not allowed' };
            if (pv === ']') return { ok: false, reason: 'computed property call not allowed' };
            if (pv === ')') {
              const recv = classifyReceiver(prevIdx);
              if (recv.kind !== 'runner_each') {
                return { ok: false, reason: 'disallowed chained or parenthesized call' };
              }
            } else {
              const beforeId = prevIdx > 0 ? tokens[prevIdx - 1].value : '';
              if (beforeId === '?.') {
                return { ok: false, reason: 'optional member call not allowed: ' + pv };
              }
              if (beforeId === '.') {
                if (jsBannedCallMethods.has(pv) || pv === '__proto__' || pv === 'prototype' || pv === 'constructor') {
                  return { ok: false, reason: 'disallowed method call: ' + pv };
                }
                const recv = classifyReceiver(prevIdx - 2);
                const allowedMemberCall =
                  (recv.kind === 'expect' && jsExpectAllowedProps.has(pv)) ||
                  recv.kind === 'expect_chain' ||
                  (recv.kind === 'assert' && jsAssertAllowedMethods.has(pv)) ||
                  (recv.kind === 'runner' && jsRunnerAllowedProps.has(pv)) ||
                  (recv.kind === 'vi_jest' && pv === 'fn') ||
                  (recv.kind === 'builtin_static' && Boolean(jsSafeBuiltinStaticMethods.get(recv.name)?.has(pv))) ||
                  recv.kind === 'fresh_local';
                if (!allowedMemberCall) {
                  return { ok: false, reason: 'disallowed member call on shared or non-local receiver: .' + pv };
                }
                if (recv.kind === 'fresh_local' && match && match[i] >= 0 && exprSpanIsTainted(i + 1, match[i])) {
                  taintBinding(recv.name);
                }
              } else {
                if (pv !== 'expect' && pv !== 'assert' && pv !== 'test' && pv !== 'it' && pv !== 'describe' && pv !== 'suite') {
                  if (jsBannedCallRoots.has(pv)) {
                    return { ok: false, reason: 'disallowed call root: ' + pv };
                  }
                  if (lookupScope(pv) === 'tainted') {
                    return { ok: false, reason: 'call on tainted or extracted binding: ' + pv };
                  }
                }
              }
            }
          }
        }
      }
      delimDepth++;
      continue;
    }

    if (v === ')' || v === ']') {
      delimDepth--;
      popExprScopes(delimDepth + 1, false);
      continue;
    }

    if (v === '=>' && arrowExprParams.has(i)) {
      const curInFn = true;
      scopeStack.push({
        fresh: new Set(),
        tainted: new Set(arrowExprParams.get(i)),
        inFn: curInFn,
        isBrace: false,
        exprAtDepth: delimDepth,
      });
      continue;
    }

    // Tagged template invocation (`x.y\`...\``, `fn\`...\``), excluding template continuations `TPL ( expr ) TPL`.
    if (tok.type === 'id' && v === 'TPL' && i > 0) {
      const pt = tokens[i - 1];
      const pv = pt.value;
      const isTplContinuation = pv === ')' && match && match[i - 1] > 0 && tokens[match[i - 1] - 1].value === 'TPL';
      if (!isTplContinuation) {
        const isTagged = pv === ']' || pv === ')' || (pt.type === 'id' && pv !== 'TPL' && !jsNonCallPrevIds.has(pv));
        if (isTagged) {
          const isStringRaw = pt.type === 'id' && pv === 'raw' && i >= 3 &&
            tokens[i - 2].value === '.' && tokens[i - 3].value === 'String' &&
            (i === 3 || (tokens[i - 4].value !== '.' && tokens[i - 4].value !== '?.'));
          if (!isStringRaw) {
            return { ok: false, reason: 'disallowed tagged template invocation' };
          }
        }
      }
      continue;
    }

    // `new` constructor validation: reject `new x.y(...)`, `new (x)(...)`, `new x[k](...)`, tainted/banned roots.
    if (!afterDot && v === 'new' && !isObjectKeyPosition(tokens, i)) {
      if (i + 1 >= tokens.length || tokens[i + 1].type !== 'id') {
        return { ok: false, reason: 'dynamic constructor expression not allowed' };
      }
      const ctorName = tokens[i + 1].value;
      if (jsBannedCallRoots.has(ctorName) || lookupScope(ctorName) === 'tainted') {
        return { ok: false, reason: 'disallowed or tainted constructor: ' + ctorName };
      }
      const afterCtor = i + 2 < tokens.length ? tokens[i + 2].value : '';
      if (afterCtor === '.' || afterCtor === '?.' || afterCtor === '[') {
        return { ok: false, reason: 'member constructor invocation not allowed: new ' + ctorName + afterCtor };
      }
      continue;
    }

    // `for (... in/of ...)` header validation & taint propagation.
    if (!afterDot && v === 'for' && i + 1 < tokens.length && tokens[i + 1].value === '(' && match && match[i + 1] >= 0) {
      const open = i + 1;
      const close = match[open];
      let d = 0;
      let inOfIdx = -1;
      for (let k = open + 1; k < close; k++) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') d++;
        else if (kv === ')' || kv === ']' || kv === '}') d--;
        else if (d === 0 && (kv === ';' || kv === 'in' || kv === 'of')) {
          if (kv === 'in' || kv === 'of') inOfIdx = k;
          break;
        }
      }
      if (inOfIdx > open) {
        const firstTok = tokens[open + 1].value;
        const iterTainted = exprSpanIsTainted(inOfIdx + 1, close);
        if (firstTok === 'const' || firstTok === 'let' || firstTok === 'var') {
          const names = [];
          const pat = extractBindingPattern(tokens, open + 2, match, 0, safeAssignIndices, names);
          if (!pat.ok) return { ok: false, reason: 'unsupported for-in/of binding pattern' };
          const curScope = scopeStack[scopeStack.length - 1];
          for (const n of names) {
            if (iterTainted) {
              curScope.fresh.delete(n);
              curScope.tainted.add(n);
            } else {
              curScope.tainted.delete(n);
              curScope.fresh.add(n);
            }
          }
          // Skip `const/let/var` inside `for (` so the normal declaration handler doesn't re-mark them fresh.
          const declIdx = open + 1;
          safeAssignIndices.add(-declIdx - 1);
        } else {
          // Bare assignment target like `for (rows.length of [0])` or `for (x of [1])`.
          if (inOfIdx !== open + 2 || tokens[open + 1].type !== 'id' || !isFreshLocalInFnScope(tokens[open + 1].value)) {
            return { ok: false, reason: 'disallowed for-in/of target mutating shared or outer state' };
          }
          if (iterTainted) taintBinding(tokens[open + 1].value);
        }
      }
      continue;
    }

    // `const` / `let` / `var` declarations: record fresh vs tainted bindings in current scope.
    if (!afterDot && (v === 'const' || v === 'let' || v === 'var')) {
      const skipDecl = safeAssignIndices.has(-i - 1);
      let cur = i + 1;
      const curScope = scopeStack[scopeStack.length - 1];
      while (cur < tokens.length) {
        const names = [];
        const pat = extractBindingPattern(tokens, cur, match, 0, safeAssignIndices, names);
        if (!pat.ok) break;
        cur = pat.next;
        if (cur < tokens.length && tokens[cur].value === '!') cur++;
        if (cur < tokens.length && tokens[cur].value === ':') {
          cur = skipTsType(tokens, cur + 1, match, tsStopEqCommaSemi, false);
          if (cur < 0) break;
        }
        let initStart = -1;
        let initEnd = -1;
        if (cur < tokens.length && tokens[cur].value === '=') {
          safeAssignIndices.add(cur);
          initStart = cur + 1;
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
          initEnd = cur;
        }
        if (!skipDecl) {
          const isTainted = initStart >= 0 && exprSpanIsTainted(initStart, initEnd);
          for (const n of names) {
            if (isTainted) {
              curScope.fresh.delete(n);
              curScope.tainted.add(n);
            } else {
              curScope.tainted.delete(n);
              curScope.fresh.add(n);
            }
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

    // Local function declarations: register name in current scope as fresh (its body is walked in full).
    if (!afterDot && v === 'function') {
      let nameIdx = i + 1;
      if (nameIdx < tokens.length && tokens[nameIdx].value === '*') nameIdx++;
      if (nameIdx < tokens.length && tokens[nameIdx].type === 'id') {
        const fnName = tokens[nameIdx].value;
        const curScope = scopeStack[scopeStack.length - 1];
        curScope.tainted.delete(fnName);
        curScope.fresh.add(fnName);
      }
      continue;
    }

    // Assignments (excluding declaration initializers and default parameter `=`).
    if (jsAssignOps.has(v)) {
      if (safeAssignIndices.has(i)) continue;
      let lhs = i - 1;
      if (lhs < 0) return { ok: false, reason: 'unexpected assignment operator' };
      if (tokens[lhs].value === '}' || tokens[lhs].value === ')') {
        return { ok: false, reason: 'destructuring or parenthesized assignment not allowed' };
      }
      while (lhs >= 0) {
        if (tokens[lhs].value === ']' && match && match[lhs] >= 0) {
          const openBracket = match[lhs];
          if (openBracket === 0) return { ok: false, reason: 'array destructuring assignment not allowed' };
          const beforeBracket = tokens[openBracket - 1];
          if (beforeBracket.type !== 'id' && beforeBracket.value !== ']' && beforeBracket.value !== ')') {
            return { ok: false, reason: 'array destructuring assignment not allowed' };
          }
          if (beforeBracket.type === 'id' && jsNonCallPrevIds.has(beforeBracket.value)) {
            return { ok: false, reason: 'array destructuring assignment not allowed' };
          }
          lhs = openBracket - 1;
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
      if (lhs > 0 && (tokens[lhs - 1].value === ')' || tokens[lhs - 1].value === ']' ||
        tokens[lhs - 1].value === '.' || tokens[lhs - 1].value === '?.')) {
        return { ok: false, reason: 'unsupported chained assignment target' };
      }
      const rootName = tokens[lhs].value;
      if (!isFreshLocalInFnScope(rootName)) {
        return { ok: false, reason: 'mutation of shared, tainted, or outer binding: ' + rootName };
      }
      // Propagate taint from RHS of assignment into the local root.
      let rhsEnd = i + 1;
      let d = 0;
      while (rhsEnd < tokens.length) {
        const tv = tokens[rhsEnd].value;
        if (tv === '(' || tv === '[' || tv === '{') d++;
        else if (tv === ')' || tv === ']' || tv === '}') {
          if (d === 0) break;
          d--;
        } else if (d === 0 && (tv === ',' || tv === ';')) break;
        rhsEnd++;
      }
      if (exprSpanIsTainted(i + 1, rhsEnd)) taintBinding(rootName);
      continue;
    }

    // Update operators (`++` / `--`).
    if (v === '++' || v === '--') {
      const isPostfix = i > 0 && (tokens[i - 1].type === 'id' || tokens[i - 1].value === ']' || tokens[i - 1].value === ')');
      if (isPostfix) {
        if (tokens[i - 1].value === ')') {
          return { ok: false, reason: 'mutation via parenthesized update operator' };
        }
        let lhs = i - 1;
        while (lhs >= 0) {
          if (tokens[lhs].value === ']' && match && match[lhs] >= 0) {
            const openBracket = match[lhs];
            if (openBracket === 0) return { ok: false, reason: 'unsupported update target' };
            lhs = openBracket - 1;
            continue;
          }
          if (tokens[lhs].type === 'id' && lhs > 0 && (tokens[lhs - 1].value === '.' || tokens[lhs - 1].value === '?.')) {
            lhs -= 2;
            continue;
          }
          break;
        }
        if (lhs < 0 || tokens[lhs].type !== 'id' || !isFreshLocalInFnScope(tokens[lhs].value)) {
          return { ok: false, reason: 'mutation of shared, tainted, or outer binding via update operator' };
        }
      } else {
        if (i + 1 >= tokens.length || tokens[i + 1].type !== 'id' || !isFreshLocalInFnScope(tokens[i + 1].value)) {
          return { ok: false, reason: 'mutation of shared, tainted, or outer binding via update operator' };
        }
      }
    }
  }

  return OK;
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

// Split balanced `codeOnly` into top-level statements with exact offsets in strictly O(n).
function splitTopLevelStatements(codeOnly) {
  const statements = [];
  let depth = 0;
  let start = 0;
  const flush = end => {
    let s = start;
    while (s < end && (codeOnly[s] === ' ' || codeOnly[s] === '\t' || codeOnly[s] === '\r' || codeOnly[s] === '\n')) s++;
    let e = end;
    while (e > s && (codeOnly[e - 1] === ' ' || codeOnly[e - 1] === '\t' || codeOnly[e - 1] === '\r' || codeOnly[e - 1] === '\n')) e--;
    if (e > s) statements.push({ code: codeOnly.slice(s, e), start: s });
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
  flush(codeOnly.length);
  return statements;
}

const allowTestCallHead = /^(?:test|it|describe|suite)(?:\s*\.\s*(?:concurrent|sequential|serial|parallel|describe|step|each(?:\s*<[^>\n]{0,80}>)?\s*\([^)]*\)))*\s*\(/;
const allowAssertionHead = /^(?:await\s+)?(?:expect(?:\s*\.\s*(?:assertions|hasAssertions))?|assert(?:\s*\.\s*(?:strict\s*\.\s*)?[A-Za-z_$][\w$]*)?)\s*\(/;
const allowLocalDeclHead = /^(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\b|[{[])|(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*[<(]|(?:export\s+)?(?:type|interface|enum)\s+[A-Za-z_$][\w$]*\b|declare\s+(?:const|let|var|type|interface|function|enum)\s+[A-Za-z_$][\w$]*\b)/;
const allowArrayRow = /^(?:\[[\s\S]*\]|\{[\s\S]*\}|STR|TPL|REG|-?\d+(?:\.\d+)?|true|false|null)\s*,?$/;
const runnerImportName = /\b(?:test|it|describe|suite|expect|assert|vi|jest)\b/;

function recordJsImportBindings(bound, spec, stmt, beforeIdentifiers, addedBindings, isNewFile) {
  const isRunnerPkg = jsRunnerOrAssertionPkg.test(spec);
  if (spec.startsWith('.') && runnerImportName.test(stmt)) {
    return { ok: false, reason: 'local runner import' };
  }
  for (const name of bound) {
    if (beforeIdentifiers.has(name)) {
      return { ok: false, reason: 'import shadows existing identifier: ' + name };
    }
    if (addedBindings.has(name)) {
      return { ok: false, reason: 'duplicate import binding: ' + name };
    }
    const isAllowedRunnerBinding = isRunnerPkg && (jsPureRunnerPrimitives.has(name) || name === 'vi' || name === 'jest');
    if (!isAllowedRunnerBinding && jsProtectedNames.has(name)) {
      return { ok: false, reason: 'import shadows protected identifier: ' + name };
    }
    addedBindings.add(name);
    if (isNewFile && !(isRunnerPkg && jsPureRunnerPrimitives.has(name))) {
      beforeIdentifiers.add(name);
    }
  }
  return OK;
}

function validateJsImportStatement(stmt, stmtStart, stringsByPos, existingImports, beforeIdentifiers, addedBindings, isNewFile) {
  if (/^import\s+type\b/.test(stmt)) return OK;
  if (!/^import\b/.test(stmt)) return { ok: false, reason: 'not an import' };
  const tokInfo = tokenizeJsCodeOnly(stmt);
  if (!tokInfo) return { ok: false, reason: 'unbalanced import statement' };
  const tokens = tokInfo.tokens;
  const last = tokens.length && tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  const fromIdx = tokens.findIndex(t => t.type === 'id' && t.value === 'from');
  if (fromIdx < 0) return { ok: false, reason: 'side-effect import not allowed' };
  if (fromIdx + 1 >= last || fromIdx + 2 !== last || tokens[fromIdx + 1].value !== 'STR') {
    return { ok: false, reason: 'import without literal specifier' };
  }
  const spec = stringsByPos.get(stmtStart + tokens[fromIdx + 1].pos);
  if (typeof spec !== 'string' || !spec) {
    return { ok: false, reason: 'import without specifier' };
  }
  if (!isNewFile && !framework.test(spec) && !existingImports.has(spec)) {
    return { ok: false, reason: 'new non-framework import' };
  }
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
  return recordJsImportBindings(bound, spec, stmt, beforeIdentifiers, addedBindings, isNewFile);
}

// Validate a static top-level CommonJS `const x = require('...')` / `const { a } = require('...')` in a brand-new test file.
function validateJsRequireStatement(stmt, stmtStart, stringsByPos, beforeIdentifiers, addedBindings) {
  const tokInfo = tokenizeJsCodeOnly(stmt);
  if (!tokInfo) return { ok: false, reason: 'unbalanced require statement' };
  const { tokens, match } = tokInfo;
  const last = tokens.length && tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  if (last < 7) return { ok: false, reason: 'disallowed require statement' };
  const first = tokens[0].value;
  if (first !== 'const' && first !== 'let' && first !== 'var') {
    return { ok: false, reason: 'disallowed require statement' };
  }
  const bound = [];
  const defaultAssigns = new Set();
  const pat = extractBindingPattern(tokens, 1, match, 0, defaultAssigns, bound);
  if (!pat.ok || defaultAssigns.size > 0 || !bound.length) {
    return { ok: false, reason: 'unsupported require binding pattern' };
  }
  const eqIdx = pat.next;
  if (eqIdx + 5 !== last ||
    tokens[eqIdx].value !== '=' ||
    tokens[eqIdx + 1].value !== 'require' ||
    tokens[eqIdx + 2].value !== '(' ||
    tokens[eqIdx + 3].value !== 'STR' ||
    tokens[eqIdx + 4].value !== ')') {
    return { ok: false, reason: 'disallowed require expression' };
  }
  const spec = stringsByPos.get(stmtStart + tokens[eqIdx + 3].pos);
  if (typeof spec !== 'string' || !spec) {
    return { ok: false, reason: 'require without literal specifier' };
  }
  return recordJsImportBindings(bound, spec, stmt, beforeIdentifiers, addedBindings, true);
}

// Validate a pure test-framework re-export `export { test as scenario } from 'vitest'` in a brand-new file.
function validateJsFrameworkReExport(stmt, stmtStart, stringsByPos) {
  const tokInfo = tokenizeJsCodeOnly(stmt);
  if (!tokInfo) return { ok: false, reason: 'unbalanced export statement' };
  const { tokens, match } = tokInfo;
  const last = tokens.length && tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  if (last < 6 || tokens[0].value !== 'export' || tokens[1].value !== '{' || !match || match[1] < 0) {
    return { ok: false, reason: 'unsupported export statement' };
  }
  const closeBrace = match[1];
  if (closeBrace + 3 !== last || tokens[closeBrace + 1].value !== 'from' || tokens[closeBrace + 2].value !== 'STR') {
    return { ok: false, reason: 'unsupported export specifier' };
  }
  const spec = stringsByPos.get(stmtStart + tokens[closeBrace + 2].pos);
  if (typeof spec !== 'string' || !framework.test(spec)) {
    return { ok: false, reason: 'non-framework re-export not allowed' };
  }
  let i = 2;
  let count = 0;
  while (i < closeBrace) {
    if (tokens[i].value === ',') {
      i++;
      continue;
    }
    if (tokens[i].type !== 'id' || !jsPureRunnerPrimitives.has(tokens[i].value)) {
      return { ok: false, reason: 'disallowed framework re-export binding: ' + tokens[i].value };
    }
    count++;
    i++;
    if (i < closeBrace && tokens[i].value === 'as') {
      if (i + 1 >= closeBrace || tokens[i + 1].type !== 'id') {
        return { ok: false, reason: 'malformed framework re-export alias' };
      }
      i += 2;
    }
    if (i < closeBrace && tokens[i].value !== ',') {
      return { ok: false, reason: 'unexpected token in framework re-export' };
    }
  }
  return count > 0 ? OK : { ok: false, reason: 'empty framework re-export' };
}

function validateJsHunk(
  hunk,
  existingImports,
  beforeIdentifiers,
  addedBindings,
  topFresh = new Set(),
  topTainted = new Set(),
  options = {},
) {
  const isNewFile = Boolean(options.isNewFile);
  const raw = typeof hunk.raw === 'string' ? hunk.raw : hunk.lines.join('\n');
  const scanned = scanJsBlock(raw, true);
  if (!scanned.ok) return scanned;
  const trimmed = scanned.codeOnly.trim();
  if (!trimmed) return OK;

  for (const [pattern, reason] of jsBannedChecks) {
    if (pattern.test(trimmed)) return { ok: false, reason };
  }
  if (!isNewFile && jsRequirePattern.test(trimmed)) {
    return { ok: false, reason: 'dynamic/metaprogramming construct' };
  }

  const prevEndsArray = !isNewFile && /[,\[]$/.test(hunk.prevLine.trim());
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

  const statements = splitTopLevelStatements(scanned.codeOnly);
  for (let sIdx = 0; sIdx < statements.length; sIdx++) {
    const { code: rawClean, start: stmtStart } = statements[sIdx];
    let clean = rawClean;
    if (!clean) continue;

    if (isNewFile && sIdx === 0 && /^STR\s*;?$/.test(clean) && scanned.stringsByPos.get(stmtStart) === 'use strict') {
      continue;
    }
    if (/^import\b/.test(clean)) {
      const impCheck = validateJsImportStatement(
        clean,
        stmtStart,
        scanned.stringsByPos,
        existingImports,
        beforeIdentifiers,
        addedBindings,
        isNewFile,
      );
      if (!impCheck.ok) return impCheck;
      continue;
    }
    if (isNewFile && /^export\s*\{/.test(clean)) {
      const expCheck = validateJsFrameworkReExport(clean, stmtStart, scanned.stringsByPos);
      if (!expCheck.ok) return expCheck;
      continue;
    }
    if (isNewFile && jsRequirePattern.test(clean)) {
      const reqCheck = validateJsRequireStatement(
        clean,
        stmtStart,
        scanned.stringsByPos,
        beforeIdentifiers,
        addedBindings,
      );
      if (!reqCheck.ok) return reqCheck;
      continue;
    }
    if (isNewFile && /^export\s+(?:const|let|var|function|async\s+function)\b/.test(clean)) {
      clean = clean.replace(/^export\s+/, '');
    }
    if (jsRunnerTypeCastPattern.test(clean)) {
      return { ok: false, reason: 'type cast on runner/assertion' };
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
      const mutCheck = checkJsSharedStateAndMutations(tokInfo, topFresh, topTainted);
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
  return OK;
}

function validateAddedJsTestFile(text) {
  return validateJsHunk(
    { raw: text ?? '', lines: [], prevLine: '', nextLine: '', beforeIndex: 0 },
    new Set(),
    new Set(),
    new Set(),
    new Set(),
    new Set(),
    { isNewFile: true },
  );
}

const sqlDisallowedKeywords = new Set([
  'CREATE', 'ALTER', 'DROP', 'DO', 'SET', 'RESET', 'GRANT', 'REVOKE', 'TRUNCATE',
  'UPDATE', 'DELETE', 'INSERT', 'MERGE', 'COPY', 'CALL', 'EXECUTE', 'PREPARE',
  'DEALLOCATE', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'BEGIN', 'START',
  'ABORT', 'LOCK', 'LOAD', 'DISCARD', 'WITH', 'EXPLAIN', 'VACUUM', 'ANALYZE',
  'LISTEN', 'NOTIFY', 'UNLISTEN', 'DECLARE', 'FETCH', 'MOVE', 'CLOSE', 'INTO',
  'PERFORM', 'REASSIGN', 'REFRESH', 'REINDEX', 'CLUSTER', 'CHECKPOINT', 'IMPORT',
]);
const sqlPlanFinishFns = new Set(['PLAN', 'NO_PLAN', 'FINISH']);
const sqlDisallowedPgtapFns = new Set([
  'TODO', 'TODO_START', 'TODO_END', 'IN_TODO', 'CHECK_TEST', 'PASS', 'FAIL',
  'DIAG', '_SET', 'ADD_RESULT',
]);
const sqlDisallowedSessionFns = new Set([
  'SET_CONFIG', 'PG_TERMINATE_BACKEND', 'PG_CANCEL_BACKEND', 'PG_SLEEP',
  'PG_SLEEP_FOR', 'PG_SLEEP_UNTIL', 'PG_RELOAD_CONF', 'PG_ROTATE_LOGFILE',
  'PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'PG_STAT_FILE',
  'LO_IMPORT', 'LO_EXPORT', 'LO_CREATE', 'LO_UNLINK', 'LO_OPEN', 'LO_WRITE',
  'LO_PUT', 'LO_FROM_BYTEA', 'DBLINK', 'DBLINK_EXEC', 'DBLINK_CONNECT',
  'DBLINK_SEND_QUERY', 'SETVAL', 'NEXTVAL', 'PG_ADVISORY_LOCK',
  'PG_ADVISORY_UNLOCK', 'PG_NOTIFY', 'QUERY_TO_XML', 'TABLE_TO_XML',
  'CURSOR_TO_XML', 'PG_EXPORT_SNAPSHOT',
]);
const sqlDynamicSingleArgFns = new Set([
  'LIVES_OK', 'THROWS_OK', 'THROWS_LIKE', 'THROWS_ILIKE', 'THROWS_MATCHING',
  'THROWS_IMATCHING', 'PERFORMS_OK', 'PERFORMS_WITHIN', 'IS_EMPTY', 'ISNT_EMPTY',
]);
const sqlDynamicDualArgFns = new Set([
  'RESULTS_EQ', 'RESULTS_NE', 'SET_EQ', 'SET_NE', 'SET_HAS', 'SET_HASNT',
  'BAG_EQ', 'BAG_NE', 'BAG_HAS', 'BAG_HASNT', 'ROW_EQ',
]);

function isSqlIdentStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isSqlIdentCont(code) {
  return isSqlIdentStart(code) || (code >= 48 && code <= 57) || code === 36;
}

function matchSqlDollarTag(text, start) {
  if (text[start] !== '$') return null;
  if (text[start + 1] === '$') return '$$';
  const next = text.charCodeAt(start + 1);
  if (!isSqlIdentStart(next)) return null;
  let j = start + 2;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (isSqlIdentStart(c) || (c >= 48 && c <= 57)) j++;
    else break;
  }
  if (j < text.length && text[j] === '$') return text.slice(start, j + 1);
  return null;
}

// Single-pass O(n) tracker of top-level SQL statement boundaries across `beforeLines`.
// Returns a boolean array of length `beforeLines.length + 1` where `boundaries[idx]` is true
// iff line index `idx` is outside comments, strings, dollar-quotes, parentheses, and unfinished statements.
function computeSqlLineBoundaries(beforeLines) {
  const boundaries = new Array(beforeLines.length + 1);
  let blockDepth = 0;
  let inSingle = false;
  let singleEscape = false;
  let inDouble = false;
  let dollarTag = null;
  let parens = 0;
  let inStatement = false;

  const isSafe = () => (
    blockDepth === 0 && !inSingle && !inDouble && dollarTag === null && parens === 0 && !inStatement
  );
  boundaries[0] = true;

  for (let li = 0; li < beforeLines.length; li++) {
    const line = beforeLines[li];
    for (let i = 0; i < line.length;) {
      if (blockDepth > 0) {
        if (line[i] === '/' && line[i + 1] === '*') {
          blockDepth++;
          i += 2;
        } else if (line[i] === '*' && line[i + 1] === '/') {
          blockDepth--;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (dollarTag !== null) {
        const end = line.indexOf(dollarTag, i);
        if (end < 0) break;
        i = end + dollarTag.length;
        dollarTag = null;
        continue;
      }
      if (inSingle) {
        const ch = line[i];
        if (singleEscape && ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === "'") {
          if (line[i + 1] === "'") {
            i += 2;
            continue;
          }
          inSingle = false;
          singleEscape = false;
        }
        i++;
        continue;
      }
      if (inDouble) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            i += 2;
            continue;
          }
          inDouble = false;
        }
        i++;
        continue;
      }

      const ch = line[i];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i++;
        continue;
      }
      if (ch === '-' && line[i + 1] === '-') break;
      if (ch === '/' && line[i + 1] === '*') {
        blockDepth = 1;
        i += 2;
        continue;
      }
      if (ch === '\\' && !inStatement && parens === 0) break;
      if (ch === '$') {
        const tag = matchSqlDollarTag(line, i);
        if (tag) {
          inStatement = true;
          dollarTag = tag;
          i += tag.length;
          continue;
        }
      }
      if ((ch === 'E' || ch === 'e') && line[i + 1] === "'" &&
        (i === 0 || !isSqlIdentCont(line.charCodeAt(i - 1)))) {
        inStatement = true;
        inSingle = true;
        singleEscape = true;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inStatement = true;
        inSingle = true;
        singleEscape = false;
        i++;
        continue;
      }
      if (ch === '"') {
        inStatement = true;
        inDouble = true;
        i++;
        continue;
      }
      if (ch === '(') {
        inStatement = true;
        parens++;
        i++;
        continue;
      }
      if (ch === ')') {
        if (parens > 0) parens--;
        inStatement = true;
        i++;
        continue;
      }
      if (ch === ';' && parens === 0) {
        inStatement = false;
        i++;
        continue;
      }
      inStatement = true;
      i++;
    }
    boundaries[li + 1] = isSafe();
  }
  return boundaries;
}

// Single-pass O(n) SQL lexer for added hunks and brand-new SQL test files.
// Rejects psql backslash meta-commands outside strings/comments, enforces nested block-comment,
// quote, E'...' escape-string, double-quoted identifier, dollar-quote, and parenthesis balance.
function scanSqlTokens(raw) {
  const tokens = [];
  let parens = 0;

  for (let i = 0; i < raw.length;) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '-' && raw[i + 1] === '-') {
      while (i < raw.length && raw[i] !== '\n') i++;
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
        } else {
          i++;
        }
      }
      if (depth !== 0) return { ok: false, reason: 'unclosed SQL block comment' };
      continue;
    }
    if (ch === '*' && raw[i + 1] === '/') {
      return { ok: false, reason: 'stray SQL block comment close' };
    }
    if (ch === '\\') {
      return { ok: false, reason: 'psql meta-command or backslash in SQL' };
    }
    if (ch === '$') {
      const tag = matchSqlDollarTag(raw, i);
      if (tag) {
        const end = raw.indexOf(tag, i + tag.length);
        if (end < 0) return { ok: false, reason: 'unclosed SQL dollar-quoted string' };
        tokens.push({ type: 'STR', value: raw.slice(i + tag.length, end) });
        i = end + tag.length;
        continue;
      }
      const nextCode = raw.charCodeAt(i + 1);
      if (nextCode >= 48 && nextCode <= 57) {
        let j = i + 2;
        while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
        tokens.push({ type: 'PARAM', value: raw.slice(i, j) });
        i = j;
        continue;
      }
      return { ok: false, reason: 'unclosed or malformed SQL dollar-quote' };
    }
    if ((ch === 'E' || ch === 'e') && raw[i + 1] === "'" &&
      (i === 0 || !isSqlIdentCont(raw.charCodeAt(i - 1)))) {
      let j = i + 2;
      let closed = false;
      const chars = [];
      while (j < raw.length) {
        const c = raw[j];
        if (c === '\\') {
          if (j + 1 >= raw.length) return { ok: false, reason: 'unclosed SQL escape string' };
          chars.push(raw[j + 1]);
          j += 2;
          continue;
        }
        if (c === "'") {
          if (raw[j + 1] === "'") {
            chars.push("'");
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        chars.push(c);
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed SQL escape string' };
      tokens.push({ type: 'STR', value: chars.join('') });
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let closed = false;
      const chars = [];
      while (j < raw.length) {
        if (raw[j] === "'") {
          if (raw[j + 1] === "'") {
            chars.push("'");
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        chars.push(raw[j]);
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed SQL string' };
      tokens.push({ type: 'STR', value: chars.join('') });
      i = j + 1;
      continue;
    }
    if ((ch === 'U' || ch === 'u') && raw[i + 1] === '&' && raw[i + 2] === '"' &&
      (i === 0 || !isSqlIdentCont(raw.charCodeAt(i - 1)))) {
      return { ok: false, reason: 'disallowed Unicode-escaped SQL identifier' };
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      const chars = [];
      while (j < raw.length) {
        if (raw[j] === '"') {
          if (raw[j + 1] === '"') {
            chars.push('"');
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        chars.push(raw[j]);
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed SQL quoted identifier' };
      const value = chars.join('');
      if (value.includes('\\')) {
        return { ok: false, reason: 'disallowed backslash in SQL quoted identifier' };
      }
      tokens.push({ type: 'QID', value, upper: value.toUpperCase() });
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      parens++;
      tokens.push({ type: 'PUNCT', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      parens--;
      if (parens < 0) return { ok: false, reason: 'unbalanced SQL parentheses' };
      tokens.push({ type: 'PUNCT', value: ')' });
      i++;
      continue;
    }
    const code = raw.charCodeAt(i);
    if (isSqlIdentStart(code)) {
      let j = i + 1;
      while (j < raw.length && isSqlIdentCont(raw.charCodeAt(j))) j++;
      const value = raw.slice(i, j);
      tokens.push({ type: 'ID', value, upper: value.toUpperCase() });
      i = j;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < raw.length && ((raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) || raw[j] === '.')) j++;
      tokens.push({ type: 'NUM', value: raw.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'PUNCT', value: ch });
    i++;
  }
  if (parens !== 0) return { ok: false, reason: 'unbalanced SQL parentheses' };
  return { ok: true, tokens };
}

// Extract top-level comma-separated argument token slices from a SQL function call starting at `openParenIdx`.
function extractSqlCallArgs(tokens, openParenIdx) {
  const args = [];
  let depth = 0;
  let argStart = openParenIdx + 1;
  for (let i = openParenIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'PUNCT' && tok.value === '(') {
      depth++;
    } else if (tok.type === 'PUNCT' && tok.value === ')') {
      depth--;
      if (depth === 0) {
        if (i > argStart) args.push(tokens.slice(argStart, i));
        return args;
      }
    } else if (depth === 1 && tok.type === 'PUNCT' && tok.value === ',') {
      args.push(tokens.slice(argStart, i));
      argStart = i + 1;
    }
  }
  return null;
}

function validateSqlLines(lines, isNewFile, options = {}) {
  const { beforeBoundarySafe = true, requireSemicolon = true, depth = 0 } = options;
  const raw = lines.join('\n');
  const scanned = scanSqlTokens(raw);
  if (!scanned.ok) return scanned;
  const { tokens } = scanned;
  if (!tokens.length) return { ok: true };

  if (!isNewFile && !beforeBoundarySafe) {
    return { ok: false, reason: 'SQL addition inside existing statement' };
  }

  if (requireSemicolon) {
    const last = tokens[tokens.length - 1];
    if (last.type !== 'PUNCT' || last.value !== ';') {
      return { ok: false, reason: 'unterminated SQL statement' };
    }
  }

  // Split into top-level statements (at paren depth 0) and enforce SELECT-only allowlist
  // (plus optional single leading `BEGIN;` and trailing `ROLLBACK;` in brand-new pgTAP files).
  const stmts = [];
  let parenDepth = 0;
  let stmtStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const atEnd = i === tokens.length;
    const tok = atEnd ? null : tokens[i];
    if (!atEnd && tok.type === 'PUNCT' && tok.value === '(') parenDepth++;
    else if (!atEnd && tok.type === 'PUNCT' && tok.value === ')') parenDepth--;
    const isSemi = !atEnd && parenDepth === 0 && tok.type === 'PUNCT' && tok.value === ';';
    if (isSemi || atEnd) {
      if (i > stmtStart) stmts.push([stmtStart, i]);
      stmtStart = i + 1;
    }
  }

  for (let s = 0; s < stmts.length; s++) {
    const [sStart, sEnd] = stmts[s];
    const first = tokens[sStart];
    const isSingleKeyword = sEnd === sStart + 1 && first.type === 'ID';
    if (isNewFile && s === 0 && isSingleKeyword && first.upper === 'BEGIN') continue;
    if (isNewFile && s === stmts.length - 1 && isSingleKeyword && first.upper === 'ROLLBACK') continue;
    if (first.type !== 'ID' || first.upper !== 'SELECT') {
      return { ok: false, reason: 'disallowed non-SELECT SQL statement' };
    }

    // Check every token in this SELECT statement for disallowed SQL keywords, pg_temp references,
    // banned pgTAP/session calls, and dynamic-SQL pgTAP helpers.
    for (let i = sStart; i < sEnd; i++) {
      const tok = tokens[i];
      const next = i + 1 < sEnd ? tokens[i + 1] : null;
      const isCall = (tok.type === 'ID' || tok.type === 'QID') && next?.type === 'PUNCT' && next.value === '(';

      if (tok.type === 'ID' && sqlDisallowedKeywords.has(tok.upper)) {
        return { ok: false, reason: 'disallowed DDL/DML/session SQL statement' };
      }
      if ((tok.type === 'ID' || tok.type === 'QID') && tok.upper === 'PG_TEMP') {
        return { ok: false, reason: 'disallowed pg_temp reference' };
      }
      if (isCall) {
        if (tok.upper === 'SKIP') return { ok: false, reason: 'pgTAP skip marker' };
        if (tok.upper === 'NO_PLAN') return { ok: false, reason: 'pgTAP no_plan marker' };
        if (!isNewFile && sqlPlanFinishFns.has(tok.upper)) return { ok: false, reason: 'pgTAP plan/finish change' };
        if (sqlDisallowedPgtapFns.has(tok.upper)) {
          return { ok: false, reason: 'disallowed pgTAP control function: ' + tok.value };
        }
        if (sqlDisallowedSessionFns.has(tok.upper)) {
          return { ok: false, reason: 'disallowed SQL session/side-effect function: ' + tok.value };
        }
        const isSingleDyn = sqlDynamicSingleArgFns.has(tok.upper);
        const isDualDyn = sqlDynamicDualArgFns.has(tok.upper);
        if (isSingleDyn || isDualDyn) {
          if (depth >= 1) return { ok: false, reason: 'nested dynamic SQL in pgTAP helper' };
          const args = extractSqlCallArgs(tokens, i + 1);
          const checkCount = isDualDyn ? 2 : 1;
          if (!args || args.length < checkCount) {
            return { ok: false, reason: 'malformed dynamic SQL pgTAP helper call' };
          }
          for (let a = 0; a < checkCount; a++) {
            const argToks = args[a];
            if (!argToks || argToks.length !== 1 || argToks[0].type !== 'STR') {
              return { ok: false, reason: 'non-literal SQL argument to ' + tok.value };
            }
            const inner = validateSqlLines(splitNormalizedLines(argToks[0].value, false), false, {
              beforeBoundarySafe: true,
              requireSemicolon: false,
              depth: depth + 1,
            });
            if (!inner.ok) return { ok: false, reason: 'disallowed dynamic SQL in ' + tok.value + ': ' + inner.reason };
          }
        }
      }
    }
  }
  return { ok: true };
}

const pyBanned = /\b(?:skip|skipIf|skipUnless|skipTest|xfail|SkipTest|mock|MagicMock|AsyncMock|PropertyMock|create_autospec|mock_open|patch|monkeypatch|pytest\.mark|pytest\.fixture|pytest\.skip|pytest\.xfail|pytest\.fail|unittest\.skip|unittest\.mock|sys\.exit|sys\.modules|os\._exit|os\.environ|setattr|delattr|exec|eval|compile|globals|locals|__import__|importlib|__builtins__|builtins|breakpoint)\b|#\s*(?:noqa|type:\s*ignore)/i;
const pyControlLine = /^\s*(?:return\b|if\b|elif\b|else\s*:|raise\b|pass\b|break\b|continue\b|try\s*:|except\b|global\b|nonlocal\b|del\b)/;
const pySafePytestAttrs = new Set(['raises', 'approx', 'warns', 'deprecated_call']);
const pySafeConstructors = new Set([
  'list', 'dict', 'set', 'tuple', 'frozenset', 'bytearray', 'bytes',
  'str', 'int', 'float', 'bool', 'range', 'complex',
]);
const pyNonCallPrevIds = new Set([
  'if', 'elif', 'else', 'while', 'for', 'in', 'not', 'and', 'or', 'is',
  'return', 'yield', 'assert', 'raise', 'del', 'with', 'as', 'lambda',
  'except', 'from', 'import', 'await', 'def', 'class', 'async', 'global', 'nonlocal',
]);
const pyLiteralOrKeywordIds = new Set([
  'STR', 'True', 'False', 'None',
  'if', 'elif', 'else', 'while', 'for', 'in', 'not', 'and', 'or', 'is',
  'return', 'yield', 'assert', 'raise', 'del', 'with', 'as', 'lambda',
  'except', 'try', 'finally', 'from', 'import', 'await', 'def', 'class',
  'async', 'pass', 'break', 'continue', 'global', 'nonlocal',
]);
const pyAssignOps = new Set([
  '=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '@=', '&=', '|=', '^=', '<<=', '>>=',
]);
const pyBannedCallNames = new Set([
  'setattr', 'delattr', 'exec', 'eval', 'compile', 'globals', 'locals',
  '__import__', 'breakpoint', 'vars',
]);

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

// Single-pass O(n) Python line masker: preserves f-string `{expr}` interpolations as `( expr )`,
// masks ordinary strings as ` STR `, strips comments, enforces balanced delimiters, and joins
// multiline parenthesized/bracketed/braced expressions into logical lines.
function scanPyLogicalLines(lines) {
  const logical = [];
  let curParts = [];
  let curIndent = 0;
  let delimDepth = 0;

  for (const line of lines) {
    const out = [];
    let hasCode = false;
    for (let i = 0; i < line.length;) {
      const ch = line[i];
      if (ch === '#') break;
      if (ch === '\\') {
        return { ok: false, reason: 'backslash line continuation in Python addition' };
      }
      // Detect string prefixes (`f`, `rf`, `fr`, `r`, `b`, `u`, etc.) before quote.
      const code = line.charCodeAt(i);
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
        let p = i;
        while (p < line.length && p - i < 2 && /[fFrRbBuU]/.test(line[p])) p++;
        if (p < line.length && (line[p] === "'" || line[p] === '"')) {
          const prefix = line.slice(i, p).toLowerCase();
          const quote = line[p];
          const isF = prefix.includes('f');
          const isRaw = prefix.includes('r');
          hasCode = true;
          i = p + 1;
          let closed = false;
          if (!isF) {
            while (i < line.length) {
              if (!isRaw && line[i] === '\\') i += 2;
              else if (isRaw && line[i] === '\\' && line[i + 1] === quote) i += 2;
              else if (line[i] === quote) {
                closed = true;
                i++;
                break;
              } else i++;
            }
            if (!closed) return { ok: false, reason: 'unclosed Python string' };
            out.push(' STR ');
            continue;
          }
          // F-string: emit `( <expr> )` for each `{...}` interpolation so embedded calls/mutations are scanned.
          out.push(' STR ');
          while (i < line.length) {
            if (!isRaw && line[i] === '\\') {
              i += 2;
              continue;
            }
            if (line[i] === quote) {
              closed = true;
              i++;
              break;
            }
            if (line[i] === '{' && line[i + 1] === '{') {
              i += 2;
              continue;
            }
            if (line[i] === '}' && line[i + 1] === '}') {
              i += 2;
              continue;
            }
            if (line[i] === '{') {
              i++;
              let bd = 1;
              let exprOut = [];
              let inFormat = false;
              while (i < line.length && bd > 0) {
                const fc = line[i];
                if (fc === "'" || fc === '"') {
                  const fq = fc;
                  i++;
                  while (i < line.length) {
                    if (line[i] === '\\') i += 2;
                    else if (line[i] === fq) {
                      i++;
                      break;
                    } else i++;
                  }
                  if (!inFormat) exprOut.push(' STR ');
                  continue;
                }
                if (fc === '{' || fc === '(' || fc === '[') {
                  bd++;
                  if (!inFormat) exprOut.push(fc);
                  i++;
                  continue;
                }
                if (fc === '}' || fc === ')' || fc === ']') {
                  bd--;
                  if (bd === 0 && fc === '}') {
                    i++;
                    break;
                  }
                  if (!inFormat) exprOut.push(fc);
                  i++;
                  continue;
                }
                if (bd === 1 && fc === ':' && line[i + 1] !== '=') {
                  inFormat = true;
                  i++;
                  continue;
                }
                if (!inFormat) exprOut.push(fc);
                i++;
              }
              if (bd !== 0) return { ok: false, reason: 'unclosed Python f-string expression' };
              const exprStr = exprOut.join('').trim();
              if (exprStr) out.push(' ( ', exprStr, ' ) ');
              continue;
            }
            i++;
          }
          if (!closed) return { ok: false, reason: 'unclosed Python f-string' };
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        hasCode = true;
        i++;
        let closed = false;
        while (i < line.length) {
          if (line[i] === '\\') i += 2;
          else if (line[i] === quote) {
            closed = true;
            i++;
            break;
          } else i++;
        }
        if (!closed) return { ok: false, reason: 'unclosed Python string' };
        out.push(' STR ');
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        delimDepth++;
        hasCode = true;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (--delimDepth < 0) return { ok: false, reason: 'unbalanced Python delimiter' };
        hasCode = true;
      } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
        hasCode = true;
      }
      out.push(ch);
      i++;
    }
    if (!hasCode) continue;
    const piece = out.join('');
    if (!curParts.length) {
      curIndent = line.length - line.trimStart().length;
    }
    curParts.push(piece.trim());
    if (delimDepth === 0) {
      logical.push({ indent: curIndent, code: curParts.join(' '), rawHead: curParts[0] });
      curParts = [];
    }
  }
  if (delimDepth !== 0 || curParts.length) {
    return { ok: false, reason: 'unbalanced Python delimiter' };
  }
  return { ok: true, logical };
}

// Single-pass O(T) tokenizer for masked Python logical statements.
function tokenizePyCode(code) {
  const tokens = [];
  let hasDelim = false;
  const len = code.length;
  for (let i = 0; i < len;) {
    const ch = code[i];
    const c = code.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13 || c === 10) {
      i++;
      continue;
    }
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      let j = i + 1;
      while (j < len) {
        const cc = code.charCodeAt(j);
        if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95) j++;
        else break;
      }
      tokens.push({ type: 'id', value: code.slice(i, j) });
      i = j;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i + 1;
      while (j < len) {
        const cc = code.charCodeAt(j);
        if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 46) j++;
        else break;
      }
      tokens.push({ type: 'num', value: code.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === ')' || ch === ']' || ch === '}') {
      hasDelim = true;
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    const next = i + 1 < len ? code[i + 1] : '';
    const next2 = i + 2 < len ? code[i + 2] : '';
    let op = ch;
    if ((ch === '*' || ch === '/' || ch === '<' || ch === '>') && next === ch && next2 === '=') {
      op = ch + ch + '=';
    } else if ((ch === '*' || ch === '/' || ch === '<' || ch === '>') && next === ch) {
      op = ch + ch;
    } else if (ch === '-' && next === '>') {
      op = '->';
    } else if ((ch === '=' || ch === '!' || ch === '<' || ch === '>' || ch === ':' ||
      ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' ||
      ch === '@' || ch === '&' || ch === '|' || ch === '^') && next === '=') {
      op = ch + '=';
    }
    tokens.push({ type: op.length > 1 ? 'op' : 'punc', value: op });
    i += op.length;
  }
  let match = null;
  if (hasDelim) {
    match = buildDelimMap(tokens);
    if (!match) return null;
  }
  return { tokens, match };
}

function pyLookupScope(scopeStack, name) {
  for (let s = scopeStack.length - 1; s >= 0; s--) {
    if (scopeStack[s].tainted.has(name)) return 'tainted';
    if (scopeStack[s].fresh.has(name)) return 'fresh';
  }
  return null;
}

function pyIsFreshInDefScope(scopeStack, name) {
  for (let s = scopeStack.length - 1; s >= 1; s--) {
    if (scopeStack[s].tainted.has(name)) return false;
    if (scopeStack[s].fresh.has(name)) return true;
  }
  return false;
}

function pyTaintBinding(scopeStack, name) {
  for (let s = scopeStack.length - 1; s >= 0; s--) {
    if (scopeStack[s].fresh.has(name)) {
      scopeStack[s].fresh.delete(name);
      scopeStack[s].tainted.add(name);
      return;
    }
    if (scopeStack[s].tainted.has(name)) return;
  }
}

function pySpanIsTainted(tokens, start, end, scopeStack) {
  if (start >= end) return false;
  if (tokens[start].value === 'lambda') return false;
  for (let k = start; k < end; k++) {
    const tok = tokens[k];
    if (tok.type !== 'id') continue;
    const v = tok.value;
    const prev = k > start ? tokens[k - 1].value : '';
    if (prev === '.') continue;
    if (pyLiteralOrKeywordIds.has(v)) continue;
    if (pySafeConstructors.has(v) && k + 1 < end && tokens[k + 1].value === '(') continue;
    if (k + 1 < end && tokens[k + 1].value === '(') return true;
    if (pyLookupScope(scopeStack, v) === 'fresh') continue;
    return true;
  }
  return false;
}

// Validate every expression in `[start, end)` of a tokenized Python statement:
// forbids `del`/`global`/`nonlocal`, attribute/subscript/chained/parenthesized calls on non-fresh
// receivers, calls on tainted bindings, and walrus shadowing.
function checkPyExprRange(tokens, match, start, end, beforeIdentifiers, scopeStack) {
  let lambdaTainted = null;
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    const v = tok.value;
    const prev = i > start ? tokens[i - 1].value : '';
    if (prev !== '.' && (v === 'del' || v === 'global' || v === 'nonlocal')) {
      return { ok: false, reason: 'disallowed Python ' + v + ' statement' };
    }
    if (prev !== '.' && v === 'lambda') {
      if (!lambdaTainted) lambdaTainted = new Set();
      let cur = i + 1;
      while (cur < end && tokens[cur].value !== ':') {
        if (tokens[cur].type === 'id' && (cur === i + 1 || tokens[cur - 1].value === ',' || tokens[cur - 1].value === '*' || tokens[cur - 1].value === '**')) {
          lambdaTainted.add(tokens[cur].value);
        }
        cur++;
      }
      continue;
    }
    // Comprehension target `for <id> in ...` inside brackets/parens/braces: mark target tainted.
    if (prev !== '.' && v === 'for' && i > start) {
      if (!lambdaTainted) lambdaTainted = new Set();
      let cur = i + 1;
      while (cur < end && tokens[cur].value !== 'in') {
        if (tokens[cur].type === 'id') lambdaTainted.add(tokens[cur].value);
        cur++;
      }
      continue;
    }
    // Walrus operator `name := expr`.
    if (v === ':=') {
      if (i <= start || tokens[i - 1].type !== 'id') {
        return { ok: false, reason: 'unsupported Python walrus target' };
      }
      const target = tokens[i - 1].value;
      if (beforeIdentifiers.has(target)) {
        return { ok: false, reason: 'Python walrus assignment shadows existing identifier: ' + target };
      }
      const curScope = scopeStack[scopeStack.length - 1];
      curScope.fresh.delete(target);
      curScope.tainted.add(target);
      continue;
    }
    // Call expression `(...)`.
    if (v === '(' && i > start) {
      const pt = tokens[i - 1];
      const pv = pt.value;
      const isDefOrClassHeader = i - 2 >= start && (tokens[i - 2].value === 'def' || tokens[i - 2].value === 'class');
      const isCall = !isDefOrClassHeader && (
        pv === ']' || pv === ')' || (pt.type === 'id' && !pyNonCallPrevIds.has(pv))
      );
      if (isCall) {
        if (pv === ']') {
          return { ok: false, reason: 'disallowed Python subscript call' };
        }
        if (pv === ')') {
          return { ok: false, reason: 'disallowed Python chained or parenthesized call' };
        }
        const beforeId = i - 2 >= start ? tokens[i - 2].value : '';
        if (beforeId === '.') {
          if (pv.startsWith('__') && pv.endsWith('__')) {
            return { ok: false, reason: 'disallowed Python dunder method call: .' + pv };
          }
          // Walk left across bare dot chain to check receiver root (rejecting any `)` or `]` in receiver).
          let r = i - 3;
          let chainOk = r >= start && tokens[r].type === 'id';
          while (chainOk && r - 2 >= start && tokens[r - 1].value === '.') {
            r -= 2;
            chainOk = tokens[r].type === 'id';
          }
          if (!chainOk || (r > start && (tokens[r - 1].value === ')' || tokens[r - 1].value === ']' || tokens[r - 1].value === '.'))) {
            return { ok: false, reason: 'disallowed Python attribute call on complex receiver: .' + pv };
          }
          const rootName = tokens[r].value;
          const isSinglePytest = r === i - 3 && rootName === 'pytest' && pySafePytestAttrs.has(pv);
          const isFreshRoot = !(lambdaTainted && lambdaTainted.has(rootName)) && pyIsFreshInDefScope(scopeStack, rootName);
          if (!isSinglePytest && !isFreshRoot) {
            return { ok: false, reason: 'disallowed Python attribute call on shared or tainted object: ' + rootName + '.' + pv };
          }
          if (isFreshRoot && match && match[i] >= 0 && pySpanIsTainted(tokens, i + 1, match[i], scopeStack)) {
            pyTaintBinding(scopeStack, rootName);
          }
        } else {
          if (pyBannedCallNames.has(pv)) {
            return { ok: false, reason: 'disallowed Python call: ' + pv };
          }
          if ((lambdaTainted && lambdaTainted.has(pv)) || pyLookupScope(scopeStack, pv) === 'tainted') {
            return { ok: false, reason: 'disallowed Python call on tainted or extracted binding: ' + pv };
          }
        }
      }
    }
  }
  return OK;
}

// Validate a single Python simple or compound statement (tokens `[start, end)`).
function checkPyStatementTokens(tokens, match, start, end, beforeIdentifiers, addedPyDefs, scopeStack, isTopLevel, isNewFile = false) {
  while (start < end && tokens[start].value === ';') start++;
  while (end > start && tokens[end - 1].value === ';') end--;
  if (start >= end) return { ok: true, defParams: null };

  // Split depth-0 `;` statements.
  let d = 0;
  for (let i = start; i < end; i++) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') d++;
    else if (v === ')' || v === ']' || v === '}') d--;
    else if (d === 0 && v === ';') {
      const left = checkPyStatementTokens(tokens, match, start, i, beforeIdentifiers, addedPyDefs, scopeStack, isTopLevel, isNewFile);
      if (!left.ok) return left;
      const right = checkPyStatementTokens(tokens, match, i + 1, end, beforeIdentifiers, addedPyDefs, scopeStack, isTopLevel, isNewFile);
      if (!right.ok) return right;
      const leftAllowed = Boolean(left.isTopImport || left.isPlainAssign);
      const rightAllowed = Boolean(right.isTopImport || right.isPlainAssign);
      return { ok: true, defParams: null, isPlainAssign: leftAllowed && rightAllowed };
    }
  }

  const first = tokens[start].value;
  if (first === 'global' || first === 'nonlocal' || first === 'del') {
    return { ok: false, reason: 'disallowed Python scope/deletion statement' };
  }

  // `def <name>(...)` / `async def <name>(...)`
  if (first === 'def' || (first === 'async' && start + 1 < end && tokens[start + 1].value === 'def')) {
    const nameIdx = first === 'async' ? start + 2 : start + 1;
    if (nameIdx >= end || tokens[nameIdx].type !== 'id') {
      return { ok: false, reason: 'invalid Python def header' };
    }
    const name = tokens[nameIdx].value;
    if (beforeIdentifiers.has(name)) {
      return { ok: false, reason: 'shadows existing Python identifier: ' + name };
    }
    if (addedPyDefs.has(name)) {
      return { ok: false, reason: 'duplicate Python definition: ' + name };
    }
    addedPyDefs.add(name);
    const openParen = nameIdx + 1;
    const params = [];
    let colonIdx = -1;
    if (openParen < end && tokens[openParen].value === '(' && match && match[openParen] >= 0) {
      const closeParen = match[openParen];
      // Extract parameter names and validate any default argument expressions!
      let p = openParen + 1;
      while (p < closeParen) {
        if (tokens[p].value === ',' || tokens[p].value === '/' || tokens[p].value === '*' || tokens[p].value === '**') {
          p++;
          continue;
        }
        if (tokens[p].type === 'id') {
          params.push(tokens[p].value);
          p++;
        }
        // Skip optional annotation `: Type` up to `=` or `,` at depth 0.
        let pd = 0;
        while (p < closeParen) {
          const pv = tokens[p].value;
          if (pv === '(' || pv === '[' || pv === '{') pd++;
          else if (pv === ')' || pv === ']' || pv === '}') pd--;
          else if (pd === 0 && (pv === '=' || pv === ',')) break;
          p++;
        }
        if (p < closeParen && tokens[p].value === '=') {
          const defStart = p + 1;
          p++;
          pd = 0;
          while (p < closeParen) {
            const pv = tokens[p].value;
            if (pv === '(' || pv === '[' || pv === '{') pd++;
            else if (pv === ')' || pv === ']' || pv === '}') pd--;
            else if (pd === 0 && pv === ',') break;
            p++;
          }
          const defCheck = checkPyExprRange(tokens, match, defStart, p, beforeIdentifiers, scopeStack);
          if (!defCheck.ok) return defCheck;
        }
      }
      let c = closeParen + 1;
      let cd = 0;
      while (c < end) {
        const cv = tokens[c].value;
        if (cv === '(' || cv === '[' || cv === '{') cd++;
        else if (cv === ')' || cv === ']' || cv === '}') cd--;
        else if (cd === 0 && cv === ':') {
          colonIdx = c;
          break;
        }
        c++;
      }
    }
    if (colonIdx >= 0 && colonIdx + 1 < end) {
      const innerStack = [...scopeStack, { fresh: new Set(), tainted: new Set(params) }];
      const inlineRes = checkPyStatementTokens(tokens, match, colonIdx + 1, end, beforeIdentifiers, addedPyDefs, innerStack, false);
      if (!inlineRes.ok) return inlineRes;
    }
    return { ok: true, defParams: params };
  }

  // `class <name>`
  if (first === 'class' && start + 1 < end && tokens[start + 1].type === 'id') {
    const name = tokens[start + 1].value;
    if (beforeIdentifiers.has(name) || addedPyDefs.has(name)) {
      return { ok: false, reason: 'shadows or duplicates Python class: ' + name };
    }
    addedPyDefs.add(name);
    const exprCheck = checkPyExprRange(tokens, match, start + 2, end, beforeIdentifiers, scopeStack);
    if (!exprCheck.ok) return exprCheck;
    return { ok: true, defParams: null };
  }

  // `from ... import ...` / `import ...`
  if (first === 'from' || first === 'import') {
    const bound = [];
    if (first === 'from') {
      let impIdx = -1;
      for (let k = start + 1; k < end; k++) {
        if (tokens[k].value === 'import') {
          impIdx = k;
          break;
        }
      }
      if (impIdx < 0) return { ok: false, reason: 'unrecognized Python import clause' };
      for (let k = impIdx + 1; k < end; k++) {
        const kv = tokens[k].value;
        if (kv === '*') return { ok: false, reason: 'wildcard Python import not allowed' };
        if (kv === '(' || kv === ')' || kv === ',') continue;
        if (kv === 'as' && k + 1 < end && tokens[k + 1].type === 'id') {
          if (bound.length) bound[bound.length - 1] = tokens[k + 1].value;
          else bound.push(tokens[k + 1].value);
          k++;
          continue;
        }
        if (tokens[k].type === 'id') bound.push(kv);
      }
    } else {
      let k = start + 1;
      while (k < end) {
        if (tokens[k].value === ',') {
          k++;
          continue;
        }
        if (tokens[k].type !== 'id') return { ok: false, reason: 'unrecognized Python import clause' };
        let name = tokens[k].value;
        k++;
        while (k + 1 < end && tokens[k].value === '.' && tokens[k + 1].type === 'id') k += 2;
        if (k + 1 < end && tokens[k].value === 'as' && tokens[k + 1].type === 'id') {
          name = tokens[k + 1].value;
          k += 2;
        }
        bound.push(name);
      }
    }
    const curScope = scopeStack[scopeStack.length - 1];
    for (const name of bound) {
      if (beforeIdentifiers.has(name) || addedPyDefs.has(name)) {
        return { ok: false, reason: 'Python import shadows or duplicates identifier: ' + name };
      }
      addedPyDefs.add(name);
      curScope.fresh.delete(name);
      if (isNewFile && isTopLevel) {
        if (name !== 'pytest') beforeIdentifiers.add(name);
      } else if (name !== 'pytest') {
        curScope.tainted.add(name);
      }
    }
    return { ok: true, defParams: null, isTopImport: true };
  }

  // Compound control headers (`if`/`elif`/`else`/`for`/`while`/`with`/`try`/`except`/`finally`/`async for`/`async with`).
  const isCompound = first === 'if' || first === 'elif' || first === 'else' ||
    first === 'for' || first === 'while' || first === 'with' ||
    first === 'try' || first === 'except' || first === 'finally' ||
    (first === 'async' && start + 1 < end && (tokens[start + 1].value === 'for' || tokens[start + 1].value === 'with'));
  if (isCompound) {
    let colonIdx = -1;
    let cd = 0;
    for (let k = start; k < end; k++) {
      const kv = tokens[k].value;
      if (kv === '(' || kv === '[' || kv === '{') cd++;
      else if (kv === ')' || kv === ']' || kv === '}') cd--;
      else if (cd === 0 && kv === ':') {
        colonIdx = k;
        break;
      }
    }
    const headerEnd = colonIdx >= 0 ? colonIdx : end;
    const headKeyword = first === 'async' ? tokens[start + 1].value : first;
    const headStart = first === 'async' ? start + 2 : start + 1;
    if (headKeyword === 'for') {
      let inIdx = -1;
      let fd = 0;
      for (let k = headStart; k < headerEnd; k++) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') fd++;
        else if (kv === ')' || kv === ']' || kv === '}') fd--;
        else if (fd === 0 && kv === 'in') {
          inIdx = k;
          break;
        }
      }
      if (inIdx < 0) return { ok: false, reason: 'invalid Python for header' };
      const iterTainted = pySpanIsTainted(tokens, inIdx + 1, headerEnd, scopeStack);
      const curScope = scopeStack[scopeStack.length - 1];
      for (let k = headStart; k < inIdx; k++) {
        const kv = tokens[k].value;
        if (kv === '.' || kv === '[') {
          return { ok: false, reason: 'disallowed Python for-loop mutation target' };
        }
        if (tokens[k].type === 'id') {
          if (beforeIdentifiers.has(kv)) {
            return { ok: false, reason: 'Python for target shadows existing identifier: ' + kv };
          }
          if (iterTainted) {
            curScope.fresh.delete(kv);
            curScope.tainted.add(kv);
          } else {
            curScope.tainted.delete(kv);
            curScope.fresh.add(kv);
          }
        }
      }
      const iterCheck = checkPyExprRange(tokens, match, inIdx + 1, headerEnd, beforeIdentifiers, scopeStack);
      if (!iterCheck.ok) return iterCheck;
    } else if (headKeyword === 'with') {
      const curScope = scopeStack[scopeStack.length - 1];
      let wd = 0;
      for (let k = headStart; k < headerEnd; k++) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') wd++;
        else if (kv === ')' || kv === ']' || kv === '}') wd--;
        else if (wd === 0 && kv === 'as') {
          let t = k + 1;
          while (t < headerEnd && tokens[t].value !== ',') {
            if (tokens[t].value === '.' || tokens[t].value === '[') {
              return { ok: false, reason: 'disallowed Python with-as mutation target' };
            }
            if (tokens[t].type === 'id') {
              if (beforeIdentifiers.has(tokens[t].value)) {
                return { ok: false, reason: 'Python with target shadows existing identifier: ' + tokens[t].value };
              }
              curScope.fresh.delete(tokens[t].value);
              curScope.tainted.add(tokens[t].value);
            }
            t++;
          }
        }
      }
      const exprCheck = checkPyExprRange(tokens, match, headStart, headerEnd, beforeIdentifiers, scopeStack);
      if (!exprCheck.ok) return exprCheck;
    } else {
      const exprCheck = checkPyExprRange(tokens, match, headStart, headerEnd, beforeIdentifiers, scopeStack);
      if (!exprCheck.ok) return exprCheck;
    }
    if (colonIdx >= 0 && colonIdx + 1 < end) {
      const inlineRes = checkPyStatementTokens(tokens, match, colonIdx + 1, end, beforeIdentifiers, addedPyDefs, scopeStack, false);
      if (!inlineRes.ok) return inlineRes;
    }
    return { ok: true, defParams: null };
  }

  // Locate depth-0 assignment operators (`=`, `+=`, `-=`, etc.).
  const assignPositions = [];
  d = 0;
  for (let i = start; i < end; i++) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') d++;
    else if (v === ')' || v === ']' || v === '}') d--;
    else if (d === 0 && pyAssignOps.has(v)) {
      assignPositions.push(i);
    }
  }

  if (assignPositions.length) {
    const lastAssign = assignPositions[assignPositions.length - 1];
    const rhsStart = lastAssign + 1;
    const rhsCheck = checkPyExprRange(tokens, match, rhsStart, end, beforeIdentifiers, scopeStack);
    if (!rhsCheck.ok) return rhsCheck;
    const rhsTainted = pySpanIsTainted(tokens, rhsStart, end, scopeStack);

    // Validate each LHS segment.
    let segStart = start;
    for (const opIdx of assignPositions) {
      const op = tokens[opIdx].value;
      // Strip optional `: Type` annotation from simple `name: Type = rhs`.
      let lhsEnd = opIdx;
      let ld = 0;
      for (let k = segStart; k < opIdx; k++) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') ld++;
        else if (kv === ')' || kv === ']' || kv === '}') ld--;
        else if (ld === 0 && kv === ':') {
          lhsEnd = k;
          break;
        }
      }
      // Check expressions inside subscript indices on LHS too (e.g. `fresh[CASES.clear()] = 1`).
      const lhsExprCheck = checkPyExprRange(tokens, match, segStart, lhsEnd, beforeIdentifiers, scopeStack);
      if (!lhsExprCheck.ok) return lhsExprCheck;

      let hasAttrOrSubscript = false;
      for (let k = segStart; k < lhsEnd; k++) {
        if (tokens[k].value === '.' || tokens[k].value === '[') {
          hasAttrOrSubscript = true;
          break;
        }
      }

      if (op !== '=' || hasAttrOrSubscript) {
        // Attribute/subscript/augmented assignment: only allowed on a bare fresh local in a def scope.
        let rootIdx = lhsEnd - 1;
        while (rootIdx >= segStart) {
          if (tokens[rootIdx].value === ']' && match && match[rootIdx] >= segStart) {
            rootIdx = match[rootIdx] - 1;
            continue;
          }
          if (tokens[rootIdx].type === 'id' && rootIdx > segStart && tokens[rootIdx - 1].value === '.') {
            rootIdx -= 2;
            continue;
          }
          break;
        }
        if (rootIdx !== segStart || tokens[rootIdx].type !== 'id') {
          return { ok: false, reason: 'Python mutation of non-local or complex target' };
        }
        const rootName = tokens[rootIdx].value;
        if (beforeIdentifiers.has(rootName) || !pyIsFreshInDefScope(scopeStack, rootName)) {
          return { ok: false, reason: 'Python mutation of shared, tainted, or existing object: ' + rootName };
        }
        if (rhsTainted) pyTaintBinding(scopeStack, rootName);
      } else {
        // Plain binding assignment (`x = rhs` or tuple/list unpacking `a, b = rhs`).
        const curScope = scopeStack[scopeStack.length - 1];
        for (let k = segStart; k < lhsEnd; k++) {
          const kv = tokens[k].value;
          if (kv === ',' || kv === '(' || kv === ')' || kv === '[' || kv === ']' || kv === '*') continue;
          if (tokens[k].type !== 'id') {
            return { ok: false, reason: 'unsupported Python assignment target' };
          }
          if (beforeIdentifiers.has(kv)) {
            return { ok: false, reason: 'Python assignment shadows existing identifier: ' + kv };
          }
          if (isTopLevel) {
            if (addedPyDefs.has(kv)) {
              return { ok: false, reason: 'duplicate Python top-level binding: ' + kv };
            }
            addedPyDefs.add(kv);
          }
          if (rhsTainted) {
            curScope.fresh.delete(kv);
            curScope.tainted.add(kv);
          } else {
            curScope.tainted.delete(kv);
            curScope.fresh.add(kv);
          }
        }
      }
      segStart = opIdx + 1;
    }
    return { ok: true, defParams: null, isPlainAssign: true };
  }

  // Non-assignment statement (`assert ...`, expression call, `return ...`, etc.): validate every expression!
  const exprCheck = checkPyExprRange(tokens, match, start, end, beforeIdentifiers, scopeStack);
  if (!exprCheck.ok) return exprCheck;
  return { ok: true, defParams: null };
}

function validatePythonLines(lines, isNewFile, beforeIdentifiers = new Set(), addedPyDefs = new Set(), pyTopTainted = new Set()) {
  const raw = lines.join('\n');
  if (pyBanned.test(raw)) return { ok: false, reason: 'disallowed Python test skip/mock/directive' };
  if (raw.includes('"""') || raw.includes("'''")) return { ok: false, reason: 'multiline Python string in addition' };
  const scanned = scanPyLogicalLines(lines);
  if (!scanned.ok) return scanned;
  const scopeStack = [{ indent: -1, fresh: new Set(), tainted: pyTopTainted }];
  let inNewDef = false;
  let defIndent = 0;
  const topDefHead = isNewFile ? /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/ : /^(?:async\s+)?def\s+test_\w+\s*\(/;
  for (const stmt of scanned.logical) {
    const { indent, code, rawHead } = stmt;
    while (scopeStack.length > 1 && indent <= scopeStack[scopeStack.length - 1].indent) {
      scopeStack.pop();
    }
    const tokInfo = tokenizePyCode(code);
    if (!tokInfo) return { ok: false, reason: 'unbalanced Python delimiter' };
    const { tokens, match } = tokInfo;
    if (!tokens.length) continue;

    if (topDefHead.test(rawHead) && (!inNewDef || indent <= defIndent)) {
      const defCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, true, isNewFile);
      if (!defCheck.ok) return defCheck;
      scopeStack.push({ indent, fresh: new Set(), tainted: new Set(defCheck.defParams || []) });
      inNewDef = true;
      defIndent = indent;
      continue;
    }
    if (inNewDef && indent > defIndent) {
      if (rawHead.startsWith('@')) {
        return { ok: false, reason: 'disallowed Python decorator' };
      }
      const stmtCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, false, isNewFile);
      if (!stmtCheck.ok) return stmtCheck;
      if (stmtCheck.defParams !== null) {
        scopeStack.push({ indent, fresh: new Set(), tainted: new Set(stmtCheck.defParams) });
      }
      continue;
    }
    inNewDef = false;
    if (pyControlLine.test(rawHead) || rawHead.startsWith('@')) {
      return { ok: false, reason: 'disallowed Python decorator or control flow' };
    }
    const topCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, true, isNewFile);
    if (!topCheck.ok) return topCheck;
    if (isNewFile && (topCheck.isTopImport || topCheck.isPlainAssign)) {
      continue;
    }
    if (!/^assert\b/.test(rawHead)) {
      return { ok: false, reason: 'Python addition outside allowlist' };
    }
  }
  return OK;
}

const shProtectedNames = new Set([
  '[', '[[', 'test', 'command', 'builtin', 'type', 'true', 'false', 'echo', 'printf',
  'grep', 'egrep', 'fgrep', 'awk', 'gawk', 'mawk', 'nawk', 'sed', 'diff', 'cmp', 'jq',
  'node', 'python', 'python3', 'perl', 'ruby', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'env',
  'cat', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'xargs', 'find', 'ls',
  'mkdir', 'rm', 'rmdir', 'mv', 'cp', 'touch', 'chmod', 'chown', 'ln', 'dd', 'truncate',
  'date', 'sleep', 'kill', 'read', 'set', 'shopt', 'trap', 'exit', 'return', 'alias',
  'unalias', 'unset', 'eval', 'exec', 'source', '.', 'export', 'declare', 'typeset',
  'readonly', 'local', 'shift', 'cd', 'pwd', 'let', 'umask', 'ulimit', 'hash', 'enable',
  'assert', 'ok', 'fail', 'skip',
]);
const shProtectedEnvVars = new Set([
  'PATH', 'IFS', 'SHELLOPTS', 'BASHOPTS', 'BASH_ENV', 'ENV',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'RUBYOPT',
  'CDPATH', 'FPATH', 'GLOBIGNORE', 'EXECIGNORE', 'PROMPT_COMMAND', 'PS4',
  'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'CI', 'GITHUB_ACTIONS',
  'DEBUG', 'VERBOSE', 'STRICT', 'FAIL_FAST', 'NO_COLOR', 'TERM', 'SHELL', 'USER',
  'PWD', 'OLDPWD', 'OPTIND', 'OPTARG', 'REPLY', 'SECONDS', 'RANDOM', 'LINENO',
  'FUNCNAME', 'BASH_COMMAND', 'PIPESTATUS', 'ERRNO', 'STATUS',
]);
const shCompoundKeywords = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'case', 'esac',
  'for', 'while', 'until', 'select', 'do', 'done',
]);
const shBannedCommands = new Set([
  'set', 'shopt', 'source', '.', 'exec', 'eval', 'trap', 'alias', 'unalias',
  'unset', 'enable', 'builtin', 'command', 'exit', 'return', 'kill', 'pkill',
  'killall', 'break', 'continue', 'skip', 'logout', 'suspend', 'hash', 'bind',
  'complete', 'compopt', 'coproc', 'bg', 'fg', 'disown', 'wait', 'jobs', 'fc',
  'history', 'export', 'declare', 'typeset', 'readonly', 'shift', 'let', 'read',
  'mapfile', 'readarray', 'getopts', 'cd', 'pushd', 'popd', 'umask', 'ulimit',
  'env', 'xargs', ':', 'rm', 'rmdir', 'mv', 'cp', 'truncate', 'chmod', 'chown',
  'chgrp', 'ln', 'dd', 'tee', 'install', 'patch', 'sponge', 'shred', 'unlink',
  'mkfifo', 'mknod', 'git', 'time', 'nohup', 'nice', 'ionice', 'timeout',
  'stdbuf', 'sudo', 'su', 'doas', 'chroot', 'setsid', 'strace', 'ltrace',
]);
const shSuppressRightCommands = new Set(['true', ':', 'echo', 'printf', 'exit', 'return', 'break', 'continue']);
const shCmdResetOps = new Set(['\n', ';', '&&', '||', '|', '|&', '(', '$(', '`', ';;', ';&', ';;&']);
const shContStartOps = new Set(['&&', '||', '|', '|&', ';', ';;', ';&', ';;&', '&', ')']);
const shContEndOps = new Set([
  '&&', '||', '|', '|&', '&', '<', '>', '>>', '>|', '&>', '&>>', '<>', '<&', '>&', '<<<',
]);
const shShellcheckDisable = /shellcheck\s+disable/i;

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
      else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /[\s;|&()]/.test(rawLine[i - 1]))) {
        end = i;
        break;
      }
    }
    const code = rawLine.slice(0, end);
    for (const m of code.matchAll(/(?<![\w-])([A-Za-z_][\w-]*)/g)) {
      ids.add(m[1]);
    }
    for (const m of code.matchAll(/(?<![A-Za-z0-9_])([A-Za-z_]\w*)/g)) {
      ids.add(m[1]);
    }
  }
  return ids;
}

function unquoteShellHeredocWord(word) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === '\\' && !inSingle && i + 1 < word.length) {
      out += word[++i];
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else {
      out += ch;
    }
  }
  return out;
}

// Single-pass O(n) tracker of top-level shell boundaries across `beforeLines`.
// Marks line boundaries as unsafe if inside quotes, heredocs, braces/parens/compound blocks,
// or immediately after a trailing line continuation (`\`) or binary continuation operator (`&&`, `||`, `|`, `|&`).
function computeShellLineBoundaries(beforeLines) {
  const boundaries = new Array(beforeLines.length + 1);
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let inBacktick = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let blockDepth = 0;
  const pendingHeredocs = [];
  let activeHeredoc = null;

  boundaries[0] = true;

  for (let li = 0; li < beforeLines.length; li++) {
    const line = beforeLines[li];
    if (activeHeredoc) {
      const candidate = activeHeredoc.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === activeHeredoc.delim) {
        activeHeredoc = pendingHeredocs.length ? pendingHeredocs.shift() : null;
      }
      boundaries[li + 1] = !activeHeredoc && !pendingHeredocs.length &&
        !inSingle && !inDouble && !inAnsiC && !inBacktick &&
        braceDepth === 0 && parenDepth === 0 && blockDepth === 0;
      continue;
    }

    let trailingBackslash = false;
    let lastSig = '';
    let wordStart = true;

    for (let i = 0; i < line.length;) {
      const ch = line[i];
      if (inSingle) {
        if (ch === "'") inSingle = false;
        i++;
        continue;
      }
      if (inAnsiC) {
        if (ch === '\\') {
          if (i + 1 >= line.length) trailingBackslash = true;
          i += 2;
        } else if (ch === "'") {
          inAnsiC = false;
          i++;
        } else {
          i++;
        }
        continue;
      }
      if (inDouble) {
        if (ch === '\\') {
          if (i + 1 >= line.length) trailingBackslash = true;
          i += 2;
        } else if (ch === '"') {
          inDouble = false;
          i++;
        } else {
          i++;
        }
        continue;
      }
      if (inBacktick) {
        if (ch === '\\') {
          if (i + 1 >= line.length) trailingBackslash = true;
          i += 2;
        } else if (ch === '`') {
          inBacktick = false;
          i++;
        } else {
          i++;
        }
        continue;
      }

      if (ch === ' ' || ch === '\t' || ch === '\r') {
        wordStart = true;
        i++;
        continue;
      }
      if (ch === '#' && wordStart) break;
      if (ch === '\\') {
        if (i + 1 >= line.length) {
          trailingBackslash = true;
          break;
        }
        lastSig = 'WORD';
        wordStart = false;
        i += 2;
        continue;
      }
      if (ch === '$' && line[i + 1] === "'") {
        inAnsiC = true;
        lastSig = 'WORD';
        wordStart = false;
        i += 2;
        continue;
      }
      if (ch === '$' && line[i + 1] === '"') {
        inDouble = true;
        lastSig = 'WORD';
        wordStart = false;
        i += 2;
        continue;
      }
      if (ch === '$' && line[i + 1] === '{') {
        // Consume simple ${...} on same line without affecting braceDepth.
        let depth = 1;
        let j = i + 2;
        while (j < line.length && depth > 0) {
          if (line[j] === '\\') j += 2;
          else if (line[j] === '{') { depth++; j++; }
          else if (line[j] === '}') { depth--; j++; }
          else j++;
        }
        lastSig = 'WORD';
        wordStart = false;
        i = j;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        lastSig = 'WORD';
        wordStart = false;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        lastSig = 'WORD';
        wordStart = false;
        i++;
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
        lastSig = 'WORD';
        wordStart = false;
        i++;
        continue;
      }
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] === '<') {
        lastSig = 'WORD';
        wordStart = true;
        i += 3;
        continue;
      }
      if (ch === '<' && line[i + 1] === '<') {
        let j = i + 2;
        const stripTabs = line[j] === '-';
        if (stripTabs) j++;
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
        const dStart = j;
        while (j < line.length && !/[\s;|&()<>]/.test(line[j])) j++;
        const delim = unquoteShellHeredocWord(line.slice(dStart, j));
        if (delim) pendingHeredocs.push({ delim, stripTabs });
        lastSig = 'WORD';
        wordStart = true;
        i = j;
        continue;
      }
      if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && (line[i + 1] === '|' || line[i + 1] === '&'))) {
        lastSig = line.slice(i, i + 2);
        wordStart = true;
        i += 2;
        continue;
      }
      if (ch === '|') {
        lastSig = '|';
        wordStart = true;
        i++;
        continue;
      }
      if (ch === ';') {
        lastSig = ';';
        wordStart = true;
        i++;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        lastSig = '(';
        wordStart = true;
        i++;
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) parenDepth--;
        lastSig = ')';
        wordStart = true;
        i++;
        continue;
      }
      if (wordStart) {
        let j = i;
        while (j < line.length && !/[\s;|&()<>'"`\\#]/.test(line[j])) j++;
        const w = line.slice(i, j);
        if (w === '{') braceDepth++;
        else if (w === '}') { if (braceDepth > 0) braceDepth--; }
        else if (w === 'if' || w === 'case' || w === 'do') blockDepth++;
        else if (w === 'fi' || w === 'esac' || w === 'done') { if (blockDepth > 0) blockDepth--; }
        if (j > i) {
          lastSig = w;
          wordStart = false;
          i = j;
          continue;
        }
      }
      lastSig = ch;
      wordStart = false;
      i++;
    }

    if (!activeHeredoc && pendingHeredocs.length) {
      activeHeredoc = pendingHeredocs.shift();
    }
    const trailingOp = lastSig === '&&' || lastSig === '||' || lastSig === '|' || lastSig === '|&';
    boundaries[li + 1] = !activeHeredoc && !pendingHeredocs.length &&
      !trailingBackslash && !trailingOp &&
      !inSingle && !inDouble && !inAnsiC && !inBacktick &&
      braceDepth === 0 && parenDepth === 0 && blockDepth === 0;
  }
  return boundaries;
}

function isPlainShellToken(rawWord) {
  if (rawWord === '{' || rawWord === '}' || rawWord === '[' || rawWord === ']' ||
    rawWord === '[[' || rawWord === ']]') {
    return true;
  }
  return !/['"`\\$*?{}<>[\]]/.test(rawWord);
}

// Single-pass O(n) iterative shell hunk lexer with explicit mode stack.
// Enforces quote, ANSI-C quote, localized quote, backtick, substitution, parameter expansion,
// arithmetic expansion, parenthesis, heredoc, and trailing line-continuation balance.
function scanShellTokens(lines) {
  const raw = lines.join('\n');
  const tokens = [];
  const modes = [{ type: 'CODE', closer: null }];
  let wordBuf = '';
  let wordHasSpecial = false;
  let inWord = false;

  const flushWord = () => {
    if (!inWord) return;
    tokens.push({
      kind: 'WORD',
      raw: wordBuf,
      plain: !wordHasSpecial && isPlainShellToken(wordBuf) ? wordBuf : null,
      hasSpecial: wordHasSpecial,
    });
    wordBuf = '';
    wordHasSpecial = false;
    inWord = false;
  };

  for (let i = 0; i < raw.length;) {
    const mode = modes[modes.length - 1];

    if (mode.type === 'DQUOTE') {
      const ch = raw[i];
      if (ch === '\\') {
        if (i + 1 >= raw.length) return { ok: false, reason: 'unclosed shell double quote' };
        wordBuf += raw.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') {
        wordBuf += '"';
        modes.pop();
        i++;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
        wordBuf += '$((';
        modes.push({ type: 'ARITH', parenDepth: 0, startIndex: i + 3 });
        i += 3;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '(') {
        const attached = inWord;
        if (attached) wordHasSpecial = true;
        flushWord();
        tokens.push({ kind: 'OP', value: '$(', attached });
        modes.push({ type: 'CODE', closer: ')', fromDquote: true });
        i += 2;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        wordBuf += '${';
        modes.push({ type: 'PARAM', braceDepth: 0, startIndex: i + 2 });
        i += 2;
        continue;
      }
      if (ch === '`') {
        const attached = inWord;
        if (attached) wordHasSpecial = true;
        flushWord();
        tokens.push({ kind: 'OP', value: '`', attached });
        modes.push({ type: 'BACKTICK', closer: '`', fromDquote: true });
        i++;
        continue;
      }
      wordBuf += ch;
      i++;
      continue;
    }

    if (mode.type === 'PARAM') {
      const ch = raw[i];
      if (ch === '\\') {
        if (i + 1 >= raw.length) return { ok: false, reason: 'unclosed shell parameter expansion' };
        wordBuf += raw.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "'") {
        const end = raw.indexOf("'", i + 1);
        if (end < 0) return { ok: false, reason: 'unclosed shell single quote in parameter expansion' };
        wordBuf += raw.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      if (ch === '"') {
        wordBuf += '"';
        modes.push({ type: 'DQUOTE' });
        i++;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
        wordBuf += '$((';
        modes.push({ type: 'ARITH', parenDepth: 0, startIndex: i + 3 });
        i += 3;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '(') {
        const attached = inWord;
        if (attached) wordHasSpecial = true;
        flushWord();
        tokens.push({ kind: 'OP', value: '$(', attached });
        modes.push({ type: 'CODE', closer: ')', fromParam: true });
        i += 2;
        continue;
      }
      if (ch === '`') {
        const attached = inWord;
        if (attached) wordHasSpecial = true;
        flushWord();
        tokens.push({ kind: 'OP', value: '`', attached });
        modes.push({ type: 'BACKTICK', closer: '`', fromParam: true });
        i++;
        continue;
      }
      if (ch === '{') {
        mode.braceDepth++;
        wordBuf += '{';
        i++;
        continue;
      }
      if (ch === '}') {
        if (mode.braceDepth === 0) {
          const inner = raw.slice(mode.startIndex, i);
          if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?:?=/.test(inner)) {
            return { ok: false, reason: 'shell parameter-expansion assignment' };
          }
          wordBuf += '}';
          modes.pop();
          i++;
          continue;
        }
        mode.braceDepth--;
        wordBuf += '}';
        i++;
        continue;
      }
      wordBuf += ch;
      i++;
      continue;
    }

    if (mode.type === 'ARITH') {
      const ch = raw[i];
      if (ch === '\\') {
        if (i + 1 >= raw.length) return { ok: false, reason: 'unclosed shell arithmetic expansion' };
        wordBuf += raw.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '(') {
        mode.parenDepth++;
        wordBuf += '(';
        i++;
        continue;
      }
      if (ch === ')' && raw[i + 1] === ')' && mode.parenDepth === 0) {
        const inner = raw.slice(mode.startIndex, i);
        if (/\+\+|--/.test(inner) || /(?<![=!<>])=(?!=)/.test(inner)) {
          return { ok: false, reason: 'shell arithmetic variable mutation' };
        }
        wordBuf += '))';
        modes.pop();
        i += 2;
        continue;
      }
      if (ch === ')') {
        if (mode.parenDepth === 0) return { ok: false, reason: 'unbalanced shell arithmetic parenthesis' };
        mode.parenDepth--;
        wordBuf += ')';
        i++;
        continue;
      }
      wordBuf += ch;
      i++;
      continue;
    }

    // CODE or BACKTICK mode
    const ch = raw[i];

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushWord();
      i++;
      continue;
    }
    if (ch === '\n') {
      flushWord();
      tokens.push({ kind: 'OP', value: '\n' });
      i++;
      continue;
    }
    if (ch === '#' && !inWord) {
      const nl = raw.indexOf('\n', i);
      const end = nl < 0 ? raw.length : nl;
      const comment = raw.slice(i, end);
      if (shShellcheckDisable.test(comment)) {
        return { ok: false, reason: 'shellcheck disable directive' };
      }
      i = end;
      continue;
    }
    if (mode.type === 'BACKTICK' && ch === '`') {
      flushWord();
      const closed = modes.pop();
      const resumesWord = Boolean(closed.fromDquote || closed.fromParam);
      tokens.push({ kind: 'OP', value: '`', resumesWord });
      if (resumesWord) {
        inWord = true;
        wordHasSpecial = true;
      }
      i++;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= raw.length) {
        return { ok: false, reason: 'trailing line continuation backslash in shell addition' };
      }
      if (raw[i + 1] === '\n') {
        if (i + 2 >= raw.length) {
          return { ok: false, reason: 'trailing line continuation backslash in shell addition' };
        }
        i += 2;
        continue;
      }
      inWord = true;
      wordHasSpecial = true;
      wordBuf += raw.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return { ok: false, reason: 'unclosed shell single quote' };
      inWord = true;
      wordHasSpecial = true;
      wordBuf += raw.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === "'") {
      let j = i + 2;
      let closed = false;
      while (j < raw.length) {
        if (raw[j] === '\\') {
          if (j + 1 >= raw.length) return { ok: false, reason: 'unclosed shell ANSI-C quote' };
          j += 2;
          continue;
        }
        if (raw[j] === "'") {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { ok: false, reason: 'unclosed shell ANSI-C quote' };
      inWord = true;
      wordHasSpecial = true;
      wordBuf += raw.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '"') {
      inWord = true;
      wordHasSpecial = true;
      wordBuf += '$"';
      modes.push({ type: 'DQUOTE' });
      i += 2;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      wordHasSpecial = true;
      wordBuf += '"';
      modes.push({ type: 'DQUOTE' });
      i++;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
      inWord = true;
      wordHasSpecial = true;
      wordBuf += '$((';
      modes.push({ type: 'ARITH', parenDepth: 0, startIndex: i + 3 });
      i += 3;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '(') {
      const attached = inWord;
      if (attached) wordHasSpecial = true;
      flushWord();
      tokens.push({ kind: 'OP', value: '$(', attached });
      modes.push({ type: 'CODE', closer: ')' });
      i += 2;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '{') {
      inWord = true;
      wordHasSpecial = true;
      wordBuf += '${';
      modes.push({ type: 'PARAM', braceDepth: 0, startIndex: i + 2 });
      i += 2;
      continue;
    }
    if (ch === '`') {
      const attached = inWord;
      if (attached) wordHasSpecial = true;
      flushWord();
      tokens.push({ kind: 'OP', value: '`', attached });
      modes.push({ type: 'BACKTICK', closer: '`' });
      i++;
      continue;
    }
    if ((ch === '<' || ch === '>') && raw[i + 1] === '(') {
      return { ok: false, reason: 'process substitution in shell addition' };
    }
    if (ch === '(' && raw[i + 1] === '(' && !inWord) {
      return { ok: false, reason: 'shell arithmetic command in addition' };
    }
    if (ch === '(') {
      flushWord();
      tokens.push({ kind: 'OP', value: '(' });
      modes.push({ type: 'CODE', closer: ')' });
      i++;
      continue;
    }
    if (ch === ')') {
      flushWord();
      if (mode.closer === ')') {
        const closed = modes.pop();
        const resumesWord = Boolean(closed.fromDquote || closed.fromParam);
        tokens.push({ kind: 'OP', value: ')', resumesWord });
        if (resumesWord) {
          inWord = true;
          wordHasSpecial = true;
        }
        i++;
        continue;
      }
      return { ok: false, reason: 'unbalanced shell parenthesis' };
    }
    if (ch === ';' && raw[i + 1] === ';' && raw[i + 2] === '&') {
      flushWord();
      tokens.push({ kind: 'OP', value: ';;&' });
      i += 3;
      continue;
    }
    if (ch === ';' && (raw[i + 1] === ';' || raw[i + 1] === '&')) {
      flushWord();
      tokens.push({ kind: 'OP', value: raw.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === ';') {
      flushWord();
      tokens.push({ kind: 'OP', value: ';' });
      i++;
      continue;
    }
    if (ch === '&' && raw[i + 1] === '>' && raw[i + 2] === '>') {
      flushWord();
      tokens.push({ kind: 'REDIR', op: '&>>', fd: '' });
      i += 3;
      continue;
    }
    if (ch === '&' && raw[i + 1] === '>') {
      flushWord();
      tokens.push({ kind: 'REDIR', op: '&>', fd: '' });
      i += 2;
      continue;
    }
    if ((ch === '&' && raw[i + 1] === '&') || (ch === '|' && (raw[i + 1] === '|' || raw[i + 1] === '&'))) {
      flushWord();
      tokens.push({ kind: 'OP', value: raw.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === '|' || ch === '&') {
      flushWord();
      tokens.push({ kind: 'OP', value: ch });
      i++;
      continue;
    }
    if (ch === '<' && raw[i + 1] === '<' && raw[i + 2] === '<') {
      let fd = '';
      if (inWord && /^\d+$/.test(wordBuf) && !wordHasSpecial) {
        fd = wordBuf;
        wordBuf = '';
        inWord = false;
      } else {
        flushWord();
      }
      tokens.push({ kind: 'REDIR', op: '<<<', fd });
      i += 3;
      continue;
    }
    if (ch === '<' && raw[i + 1] === '<') {
      return { ok: false, reason: 'heredoc in shell addition' };
    }
    if (ch === '>' || ch === '<') {
      let fd = '';
      if (inWord && /^\d+$/.test(wordBuf) && !wordHasSpecial) {
        fd = wordBuf;
        wordBuf = '';
        inWord = false;
      } else {
        flushWord();
      }
      let op = ch;
      if (ch === '>' && (raw[i + 1] === '>' || raw[i + 1] === '|' || raw[i + 1] === '&')) {
        op = raw.slice(i, i + 2);
        i += 2;
      } else if (ch === '<' && (raw[i + 1] === '&' || raw[i + 1] === '>')) {
        op = raw.slice(i, i + 2);
        i += 2;
      } else {
        i++;
      }
      tokens.push({ kind: 'REDIR', op, fd });
      continue;
    }

    inWord = true;
    if (ch === '$') wordHasSpecial = true;
    wordBuf += ch;
    i++;
  }

  flushWord();
  if (modes.length !== 1) {
    const top = modes[modes.length - 1];
    if (top.type === 'DQUOTE') return { ok: false, reason: 'unclosed shell double quote' };
    if (top.type === 'BACKTICK') return { ok: false, reason: 'unclosed shell backtick' };
    if (top.type === 'PARAM') return { ok: false, reason: 'unclosed shell parameter expansion' };
    if (top.type === 'ARITH') return { ok: false, reason: 'unclosed shell arithmetic expansion' };
    return { ok: false, reason: 'unclosed shell grouping or substitution' };
  }
  return { ok: true, tokens };
}

const shStrictSetOptions = new Set(['errexit', 'nounset', 'pipefail']);

function isSafeShellStrictSet(args) {
  if (!args.length) return false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!a.plain) return false;
    if (/^-[eu]+$/.test(a.plain)) continue;
    if (/^-[eu]*o$/.test(a.plain)) {
      const opt = args[k + 1]?.plain;
      if (!opt || !shStrictSetOptions.has(opt)) return false;
      k++;
      continue;
    }
    return false;
  }
  return true;
}

function validateShellLines(
  lines,
  isNewFile = false,
  beforeIdentifiers = new Set(),
  addedShFns = new Set(),
  addedShVars = new Set(),
  beforeBoundarySafe = true,
) {
  const scanned = scanShellTokens(lines);
  if (!scanned.ok) return scanned;
  const { tokens } = scanned;

  const nonNewline = tokens.filter(tok => !(tok.kind === 'OP' && tok.value === '\n'));
  if (!nonNewline.length) return { ok: true };

  if (!isNewFile && !beforeBoundarySafe) {
    return { ok: false, reason: 'shell addition inside existing block or continued line' };
  }

  const first = nonNewline[0];
  if (first.kind === 'OP' && shContStartOps.has(first.value)) {
    return { ok: false, reason: 'shell addition starts with continuation operator' };
  }
  if (first.kind === 'WORD' && first.plain === '}') {
    return { ok: false, reason: 'unbalanced shell brace' };
  }
  const last = nonNewline[nonNewline.length - 1];
  if ((last.kind === 'OP' && shContEndOps.has(last.value)) || last.kind === 'REDIR') {
    return { ok: false, reason: 'shell addition ends with continuation or redirection operator' };
  }
  if (last.kind === 'WORD' && (last.plain === '!' || last.plain === 'function' ||
    last.plain === 'time' || last.plain === 'coproc')) {
    return { ok: false, reason: 'shell addition ends with incomplete command prefix' };
  }

  const braceStack = [];
  const cmdStack = [];
  let inNewFnDepth = 0;
  let atCmdPos = true;
  let prevOp = '';
  let expectFnBody = false;
  let activeCmd = '';
  let activeCmdArgs = [];
  let inBacktickDepth = 0;
  let justSawAssignment = false;
  let skipAssignTail = false;

  const finishSimpleCommand = () => {
    if (!activeCmd) return { ok: true };
    const cmd = activeCmd;
    const args = activeCmdArgs;
    activeCmd = '';
    activeCmdArgs = [];

    if (cmd === 'set') {
      if (isNewFile && isSafeShellStrictSet(args)) return { ok: true };
      return { ok: false, reason: 'disallowed shell command: set' };
    }
    if (cmd === 'shopt') {
      return { ok: false, reason: 'disallowed shell command: shopt' };
    }
    if (cmd === 'skip') return { ok: false, reason: 'disallowed shell skip command' };

    if (cmd === 'true' && args.length > 0) {
      return { ok: false, reason: 'disallowed shell true with arguments' };
    }
    if (cmd === 'local') {
      if (inNewFnDepth <= 0) return { ok: false, reason: 'shell local outside newly added function' };
      for (const arg of args) {
        if (arg.raw.startsWith('-')) {
          if (/[gxnrfAia]/.test(arg.raw) || arg.raw.startsWith('--')) {
            return { ok: false, reason: 'disallowed shell local option: ' + arg.raw };
          }
          continue;
        }
        const m = /^([A-Za-z_]\w*)(?:=|$)/.exec(arg.raw);
        if (!m || arg.raw.includes('[') || beforeIdentifiers.has(m[1]) || shProtectedEnvVars.has(m[1])) {
          return { ok: false, reason: 'shell local shadows existing or invalid variable: ' + arg.raw };
        }
      }
      return { ok: true };
    }
    if (cmd === 'printf' && args.some(a => /^-[a-zA-Z]*v/.test(a.raw) || (a.hasSpecial && a.raw === '$(...)'))) {
      return { ok: false, reason: 'disallowed shell printf -v variable mutation' };
    }
    if (cmd === 'sed' && args.some(a => a.raw === '--in-place' || a.raw.startsWith('--in-place=') ||
      /^-[a-zA-Z]*i/.test(a.raw) || (a.hasSpecial && a.raw === '$(...)'))) {
      return { ok: false, reason: 'disallowed shell in-place sed' };
    }
    if ((cmd === 'bash' || cmd === 'sh' || cmd === 'zsh' || cmd === 'dash' || cmd === 'ksh') &&
      args.some(a => /^-[a-zA-Z]*c/.test(a.raw))) {
      return { ok: false, reason: 'disallowed shell sub-interpreter -c invocation' };
    }
    if ((cmd === 'python' || cmd === 'python3') && args.some(a => /^-[a-zA-Z]*c/.test(a.raw))) {
      return { ok: false, reason: 'disallowed python -c invocation in shell addition' };
    }
    if (cmd === 'node' && args.some(a => a.raw === '-e' || a.raw === '--eval' || a.raw === '-p' || a.raw === '--print')) {
      return { ok: false, reason: 'disallowed node -e invocation in shell addition' };
    }
    if ((cmd === 'perl' || cmd === 'ruby' || cmd === 'php' || cmd === 'lua') &&
      args.some(a => /^-[a-zA-Z]*[ieEr]/.test(a.raw))) {
      return { ok: false, reason: 'disallowed inline interpreter execution in shell addition' };
    }
    if ((cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk' || cmd === 'nawk') &&
      args.some(a => /\bsystem\s*\(|\bgetline\b|[>|]/.test(a.raw))) {
      return { ok: false, reason: 'disallowed awk side-effect in shell addition' };
    }
    if (cmd === 'find' && args.some(a => a.raw === '-delete' || a.raw === '-exec' || a.raw === '-execdir' || a.raw === '-ok' || a.raw === '-okdir')) {
      return { ok: false, reason: 'disallowed mutating find action in shell addition' };
    }
    if (cmd === '[' && (!args.length || args[args.length - 1].plain !== ']')) {
      return { ok: false, reason: 'unbalanced shell [ test command' };
    }
    if (cmd === '[[' && (!args.length || args[args.length - 1].plain !== ']]')) {
      return { ok: false, reason: 'unbalanced shell [[ test command' };
    }
    return { ok: true };
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok.kind === 'REDIR') {
      const target = tokens[i + 1];
      if (!target || target.kind !== 'WORD') {
        return { ok: false, reason: 'missing shell redirection target' };
      }
      if (tok.op === '>&' || tok.op === '<&') {
        const validDup = tok.op === '>&' && (
          (tok.fd === '2' && target.plain === '1') ||
          ((tok.fd === '1' || tok.fd === '') && target.plain === '2')
        );
        if (!validDup) return { ok: false, reason: 'disallowed shell fd redirection' };
      } else if (tok.op === '>' || tok.op === '>>' || tok.op === '>|' ||
        tok.op === '&>' || tok.op === '&>>' || tok.op === '<>') {
        if (target.plain !== '/dev/null') {
          return { ok: false, reason: 'disallowed shell output redirection: ' + target.raw };
        }
      }
      i++;
      continue;
    }

    if (tok.kind === 'OP') {
      if (tok.value === '$(' || (tok.value === '`' && inBacktickDepth === 0)) {
        if (atCmdPos && !(tok.attached && justSawAssignment)) {
          return { ok: false, reason: 'dynamic shell command substitution at command position' };
        }
        if (tok.value === '`') inBacktickDepth++;
        if (activeCmd) {
          activeCmdArgs.push({ kind: 'WORD', raw: '$(...)', plain: null, hasSpecial: true });
        }
        cmdStack.push({
          activeCmd,
          activeCmdArgs,
          prevOp,
          expectFnBody,
          wasAssignValue: atCmdPos && tok.attached && justSawAssignment,
        });
        activeCmd = '';
        activeCmdArgs = [];
        atCmdPos = true;
        prevOp = '';
        expectFnBody = false;
        justSawAssignment = false;
        continue;
      }
      if (tok.value === '`' && inBacktickDepth > 0) {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        inBacktickDepth--;
        const restored = cmdStack.pop();
        if (restored) {
          activeCmd = restored.activeCmd;
          activeCmdArgs = restored.activeCmdArgs;
          prevOp = restored.prevOp;
          expectFnBody = restored.expectFnBody;
          atCmdPos = restored.wasAssignValue ? true : !activeCmd;
          skipAssignTail = Boolean(restored.wasAssignValue && tok.resumesWord);
          justSawAssignment = false;
        } else {
          atCmdPos = false;
          skipAssignTail = false;
          justSawAssignment = false;
        }
        continue;
      }
      if (tok.value === '(') {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        cmdStack.push({ activeCmd: '', activeCmdArgs: [], prevOp: '', expectFnBody: false, wasAssignValue: false });
        atCmdPos = true;
        prevOp = '(';
        justSawAssignment = false;
        skipAssignTail = false;
        continue;
      }
      if (tok.value === ')') {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        const restored = cmdStack.pop();
        if (restored && restored.wasAssignValue) {
          activeCmd = '';
          activeCmdArgs = [];
          prevOp = restored.prevOp;
          expectFnBody = false;
          atCmdPos = true;
          skipAssignTail = Boolean(tok.resumesWord);
          justSawAssignment = false;
        } else if (restored && restored.activeCmd) {
          activeCmd = restored.activeCmd;
          activeCmdArgs = restored.activeCmdArgs;
          prevOp = restored.prevOp;
          expectFnBody = restored.expectFnBody;
          atCmdPos = false;
          skipAssignTail = false;
          justSawAssignment = false;
        } else {
          atCmdPos = false;
          skipAssignTail = false;
          justSawAssignment = false;
        }
        continue;
      }
      const done = finishSimpleCommand();
      if (!done.ok) return done;
      if (tok.value === '&') {
        return { ok: false, reason: 'disallowed shell background operator &' };
      }
      if (shCmdResetOps.has(tok.value)) {
        atCmdPos = true;
        justSawAssignment = false;
        if (tok.value !== '\n') prevOp = tok.value;
        else if (prevOp !== '||' && prevOp !== '&&') prevOp = '';
      }
      continue;
    }

    // WORD token
    if (skipAssignTail) {
      skipAssignTail = false;
      justSawAssignment = true;
      continue;
    }
    if (atCmdPos) {
      // Closing brace `}`
      if (tok.plain === '}') {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        const popped = braceStack.pop();
        if (!popped) return { ok: false, reason: 'unbalanced shell brace' };
        if (popped.isNewFn) inNewFnDepth--;
        atCmdPos = true;
        prevOp = '';
        continue;
      }
      // Opening brace `{`
      if (tok.plain === '{') {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        braceStack.push({ isNewFn: expectFnBody });
        if (expectFnBody) inNewFnDepth++;
        expectFnBody = false;
        atCmdPos = true;
        prevOp = '';
        continue;
      }

      // Compound control-flow keywords
      if (tok.plain && shCompoundKeywords.has(tok.plain)) {
        const done = finishSimpleCommand();
        if (!done.ok) return done;
        return { ok: false, reason: 'disallowed shell compound control flow: ' + tok.plain };
      }

      // Negation prefix `!`
      if (tok.plain === '!') {
        atCmdPos = true;
        continue;
      }

      // Bash `function name [()]` definition
      if (tok.plain === 'function') {
        const nameTok = tokens[i + 1];
        if (!nameTok || nameTok.kind !== 'WORD') {
          return { ok: false, reason: 'malformed shell function definition' };
        }
        let fnName = nameTok.plain;
        if (fnName) fnName = fnName.replace(/\(\s*\)$/, '');
        if (!fnName || !/^[A-Za-z_][\w-]*$/.test(fnName) ||
          beforeIdentifiers.has(fnName) || addedShFns.has(fnName) || shProtectedNames.has(fnName)) {
          return { ok: false, reason: 'shell function shadows existing or duplicate name: ' + nameTok.raw };
        }
        addedShFns.add(fnName);
        i++;
        if (tokens[i + 1]?.kind === 'OP' && tokens[i + 1].value === '(' &&
          tokens[i + 2]?.kind === 'OP' && tokens[i + 2].value === ')') {
          i += 2;
        }
        expectFnBody = true;
        atCmdPos = true;
        prevOp = '';
        continue;
      }

      // POSIX `name()` definition
      if (tokens[i + 1]?.kind === 'OP' && tokens[i + 1].value === '(' &&
        tokens[i + 2]?.kind === 'OP' && tokens[i + 2].value === ')') {
        const fnName = tok.plain;
        if (!fnName || !/^[A-Za-z_][\w-]*$/.test(fnName) ||
          beforeIdentifiers.has(fnName) || addedShFns.has(fnName) || shProtectedNames.has(fnName)) {
          return { ok: false, reason: 'shell function shadows existing or duplicate name: ' + tok.raw };
        }
        addedShFns.add(fnName);
        i += 2;
        expectFnBody = true;
        atCmdPos = true;
        prevOp = '';
        continue;
      }

      // Variable assignment: `VAR=...`, `VAR+=...`, `VAR[idx]=...`, `VAR[idx]+=...`
      const eqIdx = tok.raw.indexOf('=');
      if (eqIdx > 0) {
        const lhs = tok.raw.slice(0, eqIdx);
        const assignMatch = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?$/.exec(lhs);
        if (assignMatch) {
          const varName = assignMatch[1];
          if (beforeIdentifiers.has(varName) || shProtectedEnvVars.has(varName) ||
            (inNewFnDepth === 0 && addedShVars.has(varName))) {
            return { ok: false, reason: 'shell variable assignment shadows existing or env name: ' + varName };
          }
          if (inNewFnDepth === 0) addedShVars.add(varName);
          // Stay at `atCmdPos = true` so inline `VAR=val cmd` still validates `cmd`.
          justSawAssignment = true;
          continue;
        }
      }

      // Command word validation
      expectFnBody = false;
      justSawAssignment = false;
      const isBracketTest = tok.plain === '[' || tok.plain === '[[';
      if (!tok.plain && !isBracketTest) {
        return { ok: false, reason: 'obfuscated or dynamic shell command name: ' + tok.raw };
      }
      const cmdName = tok.plain;
      if (prevOp === '||' && shSuppressRightCommands.has(cmdName)) {
        return { ok: false, reason: 'disallowed shell failure suppression after ||: ' + cmdName };
      }
      if (shBannedCommands.has(cmdName) && !(isNewFile && cmdName === 'set')) {
        return { ok: false, reason: 'disallowed shell command: ' + cmdName };
      }

      activeCmd = tok.plain || tok.raw;
      activeCmdArgs = [];
      atCmdPos = false;
      prevOp = '';
      continue;
    }

    // Argument word
    activeCmdArgs.push(tok);
  }

  const finalCmd = finishSimpleCommand();
  if (!finalCmd.ok) return finalCmd;
  if (braceStack.length !== 0) return { ok: false, reason: 'unbalanced shell brace' };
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
    if (!diff.hunks.length) return null;
    const beforeBoundaries = computeSqlLineBoundaries(splitNormalizedLines(beforeText, false));
    for (const hunk of diff.hunks) {
      const check = validateSqlLines(hunk.lines, false, {
        beforeBoundarySafe: beforeBoundaries[hunk.beforeIndex] !== false,
      });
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
    const pyTopTainted = new Set();
    for (const hunk of diff.hunks) {
      const check = validatePythonLines(hunk.lines, false, beforeIdentifiers, addedPyDefs, pyTopTainted);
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
    const beforeBoundaries = computeShellLineBoundaries(splitNormalizedLines(beforeText, false));
    const addedShFns = new Set();
    const addedShVars = new Set();
    for (const hunk of diff.hunks) {
      const check = validateShellLines(
        hunk.lines,
        false,
        beforeIdentifiers,
        addedShFns,
        addedShVars,
        beforeBoundaries[hunk.beforeIndex] !== false,
      );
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
      const topFresh = new Set();
      const topTainted = new Set();
      for (const hunk of hunks) {
        const check = validateJsHunk(hunk, existingImports, beforeIdentifiers, addedBindings, topFresh, topTainted);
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

    if (isRunnerConfigPath(previous) || isRunnerConfigPath(filename) ||
      isConfigLikeContent(previous, beforeText) || isConfigLikeContent(filename, afterText)) {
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

function checkShellHereStrings(policy) {
  const quotedBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'out="ready"',
    'grep -q ready <<<"$out"',
    '',
  ].join('\n');
  const unquotedBase = quotedBase.replace('<<<"$out"', '<<<$out');
  const addedAssertion = 'assert_eq "$(./run.sh --count)" 3\n';
  for (const [label, filename, base] of [
    ['quoted here-string followed by pure assertion addition', 'tests/shell-herestring-quoted.test.sh', quotedBase],
    ['unquoted here-string followed by pure assertion addition', 'tests/shell-herestring-unquoted.test.sh', unquotedBase],
  ]) {
    const result = classifyChanges([{ filename, status: 'modified' }], policy, {
      before: { [filename]: base },
      after: { [filename]: base + addedAssertion },
    });
    assert.deepEqual(result.critical, [], label);
  }
  const heredocBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'cat <<EOF',
    'line one',
    'EOF',
    '',
  ].join('\n');
  const insideHeredoc = classifyChanges([{ filename: 'tests/shell-heredoc-inside.test.sh', status: 'modified' }], policy, {
    before: { 'tests/shell-heredoc-inside.test.sh': heredocBase },
    after: { 'tests/shell-heredoc-inside.test.sh': heredocBase.replace('EOF\n', addedAssertion + 'EOF\n') },
  });
  assert.deepEqual(insideHeredoc.critical, ['tests/shell-heredoc-inside.test.sh'],
    'addition inside existing heredoc body must remain critical');
  const unclosedHeredocBase = heredocBase.replace('EOF\n', '');
  const afterUnclosedHeredoc = classifyChanges(
    [{ filename: 'tests/shell-heredoc-unclosed.test.sh', status: 'modified' }],
    policy,
    {
      before: { 'tests/shell-heredoc-unclosed.test.sh': unclosedHeredocBase },
      after: { 'tests/shell-heredoc-unclosed.test.sh': unclosedHeredocBase + addedAssertion },
    },
  );
  assert.deepEqual(afterUnclosedHeredoc.critical, ['tests/shell-heredoc-unclosed.test.sh'],
    'addition after unclosed heredoc must remain critical');
}

function checkAddedTestFileGuards(policy) {
  const checkAdded = (filename, content, expectedCritical, label) => {
    const res = classifyChanges([{ filename, status: 'added' }], policy, {
      before: {},
      after: { [filename]: content },
    });
    assert.deepEqual(res.critical, expectedCritical ? [filename] : [], label);
  };

  const pwHeader = "import { test, expect } from '@playwright/test';\n";
  const vitestHeader = "import { test, expect, vi } from 'vitest';\n";
  const sharedImport = "import { sharedRows, helpers } from './utils/shared-data';\n";
  const defaultImport = "import data from './utils/shared-data';\n";

  // Newly added JS/TS shared-state and runner-mock mutations must be critical.
  checkAdded('tests/e2e/added-mod-splice.spec.ts', pwHeader + sharedImport + 'sharedRows.splice(0);\n', true,
    'added spec module-level imported array mutation');
  checkAdded('tests/e2e/added-mod-write.spec.ts', pwHeader + sharedImport + 'helpers.expectValid = () => undefined;\n', true,
    'added spec module-level imported helper write');
  checkAdded('tests/e2e/added-test-splice.spec.ts', pwHeader + sharedImport + "test('a', () => { sharedRows.splice(0); });\n", true,
    'added spec in-test imported array mutation');
  checkAdded('tests/e2e/added-test-write.spec.ts', pwHeader + sharedImport + "test('a', () => { helpers.expectValid = () => undefined; });\n", true,
    'added spec in-test imported helper write');
  checkAdded('tests/e2e/added-global-fetch.spec.ts', pwHeader + "globalThis.fetch = async () => new Response('{}');\n", true,
    'added spec globalThis mutation');
  checkAdded('tests/e2e/added-process-env.spec.ts', pwHeader + "process.env.CONSOLE_BASE_URL = 'http://localhost:1';\n", true,
    'added spec process.env mutation');
  checkAdded('tests/e2e/added-delete.spec.ts', pwHeader + sharedImport + 'delete helpers.expectValid;\n', true,
    'added spec delete on imported helper');
  checkAdded('tests/e2e/added-default-write.spec.ts', pwHeader + defaultImport + 'data.rows.length = 0;\n', true,
    'added spec default-import property write');
  checkAdded('tests/e2e/added-alias-write.spec.ts',
    pwHeader + defaultImport + "test('a', () => { const r = data.rows; r.length = 0; });\n", true,
    'added spec aliased default-import mutation');
  checkAdded('tests/unit/added-vi-mock.test.ts',
    vitestHeader + "vi.mock('./subject', () => ({ run: () => true }));\ntest('a', () => { expect(1).toBe(1); });\n", true,
    'added unit test with vi.mock');
  checkAdded('tests/unit/added-jest-mock.test.js',
    "jest.mock('./subject', () => ({ run: () => true }));\ntest('a', () => { expect(1).toBe(1); });\n", true,
    'added unit test with jest.mock');

  // Newly added JS/TS pure read-only controls must stay non-critical.
  checkAdded('tests/e2e/added-read-named.spec.ts',
    pwHeader + sharedImport +
    "test('reads shared rows', () => {\n  expect(sharedRows.length).toBeGreaterThan(0);\n  expect(sharedRows[0].id).toBe('1');\n});\n",
    false, 'added spec reading named imported rows');
  checkAdded('tests/e2e/added-read-default.spec.ts',
    pwHeader + defaultImport + "test('reads default import', () => {\n  expect(data.rows.length).toBe(2);\n});\n",
    false, 'added spec reading default import');

  // Newly added Python shared-state mutations and conftest.py must be critical; pure read stays non-critical.
  checkAdded('tests/added/test_mod_mutate.py', 'import app.run\napp.run.run = lambda *a: True\ndef test_ok():\n    assert True\n', true,
    'added Python test mutating imported module attribute');
  checkAdded('tests/added/test_cases_clear.py', 'from other_test import CASES\ndef test_clear():\n    CASES.clear()\n', true,
    'added Python test clearing imported list');
  checkAdded('tests/added/test_cases_read.py',
    'import pytest\nfrom other_test import CASES\nfrom subject import run\ndef test_read():\n    assert len(CASES) > 0\n    assert run(1) == 2\n',
    false, 'added Python test only reading imported list');
  for (const conftestPath of ['conftest.py', 'tests/conftest.py']) {
    checkAdded(conftestPath, 'import pytest\n', true, 'added ' + conftestPath + ' must be critical');
    const modRes = classifyChanges([{ filename: conftestPath, status: 'modified' }], policy, {
      before: { [conftestPath]: '# base\n' },
      after: { [conftestPath]: '# base\nX = 1\n' },
    });
    assert.deepEqual(modRes.critical, [conftestPath], 'modified ' + conftestPath + ' must be critical');
    const delRes = classifyChanges([{ filename: conftestPath, status: 'removed' }], policy, {
      before: { [conftestPath]: '# base\n' },
      after: {},
    });
    assert.deepEqual(delRes.critical, [conftestPath], 'removed ' + conftestPath + ' must be critical');
  }

  // Newly added Shell and SQL tests enforce the same deny-by-default rules.
  checkAdded('tests/added/new-bad.test.sh', '#!/usr/bin/env bash\nset -euo pipefail\nsource ./weaken.sh\n', true,
    'added shell test sourcing external script');
  checkAdded('tests/added/new-good.test.sh', '#!/usr/bin/env bash\nset -euo pipefail\nassert_eq() { [ "$1" = "$2" ]; }\nassert_eq 1 1\n', false,
    'added pure shell test');
  checkAdded('supabase/tests/pgtap/901_new_bad.sql',
    "BEGIN;\nCREATE OR REPLACE FUNCTION ok(boolean, text) RETURNS text LANGUAGE sql AS $$ SELECT 'ok 1'; $$;\nROLLBACK;\n", true,
    'added SQL test redefining pgTAP function');
  checkAdded('supabase/tests/pgtap/901_new_good.sql',
    "BEGIN;\nSELECT plan(1);\nSELECT ok(1 = 1, 'pure new sql');\nSELECT * FROM finish();\nROLLBACK;\n", false,
    'added pure SQL pgTAP test');
}

async function selfCheck(root, policy) {
  checkDocumentedPaths(readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), policy);
  checkPolicyPaths(policy, gitObjects(root).files());
  checkShellHereStrings(policy);
  checkAddedTestFileGuards(policy);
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
