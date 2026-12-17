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
const tsLikeFile = /\.[cm]?tsx?$/i;
const jsxCapableFile = /\.[cm]?(?:tsx|jsx?)$/i;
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
  'in', 'instanceof', 'new', 'do', 'else', 'default', 'of',
]);
const jsValueKeywords = new Set(['this', 'true', 'false', 'null', 'super']);
const jsOtherKeywords = new Set([
  'break', 'catch', 'class', 'const', 'continue', 'debugger', 'enum',
  'export', 'extends', 'finally', 'for', 'function', 'if', 'import',
  'let', 'switch', 'try', 'var', 'while', 'with',
]);
const jsRegexAfterOps = new Set([
  '+', '-', '*', '/', '%', '**', '=', '==', '===', '!=', '!==',
  '<', '<=', '>', '>=', '&', '|', '^', '~', '<<', '>>', '>>>',
  '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=',
  '&=', '^=', '|=', '&&=', '||=', '??=', '=>', '...',
]);
const jsRegexAfterPunc = new Set(['(', '[', '{', ',', ':', ';', '?', '${']);

function normalizeJsScanOpts(opts) {
  if (typeof opts === 'string') {
    return { isTs: tsLikeFile.test(opts), mayHaveJsx: jsxCapableFile.test(opts) };
  }
  if (opts && typeof opts === 'object') {
    return { isTs: Boolean(opts.isTs), mayHaveJsx: Boolean(opts.mayHaveJsx) };
  }
  return { isTs: true, mayHaveJsx: Boolean(opts) };
}

function createJsLexState() {
  return {
    prevKind: 'start',
    prevVal: '',
    prevAfterDot: false,
    prevPrevVal: '',
    prevPrevAfterDot: false,
    afterDot: false,
    hadNewline: false,
  };
}

function advanceJsLexState(lex, kind, val, nextAfterDot = false) {
  lex.prevPrevVal = lex.prevVal;
  lex.prevPrevAfterDot = lex.prevAfterDot;
  lex.prevAfterDot = kind === 'id' ? lex.afterDot : false;
  lex.prevKind = kind;
  lex.prevVal = val;
  lex.afterDot = nextAfterDot;
  lex.hadNewline = false;
}

function isJsControlParen(lex) {
  if (lex.prevKind !== 'id' || lex.prevAfterDot) return false;
  if (lex.prevVal === 'if' || lex.prevVal === 'while' || lex.prevVal === 'for' || lex.prevVal === 'with') {
    return true;
  }
  return lex.prevVal === 'await' && lex.prevPrevVal === 'for' && !lex.prevPrevAfterDot;
}

function classifyJsBang(lex) {
  if (lex.hadNewline) return 'prefix_bang';
  const k = lex.prevKind;
  if (k === 'num' || k === 'str' || k === 'tpl' || k === 'close_bracket' ||
    k === 'close_expr_paren' || k === 'postfix_bang') {
    return 'postfix_bang';
  }
  if (k === 'id') {
    if (lex.prevAfterDot || jsValueKeywords.has(lex.prevVal)) return 'postfix_bang';
    if (!jsRegexAfterKeywords.has(lex.prevVal) && !jsOtherKeywords.has(lex.prevVal)) return 'postfix_bang';
    return 'prefix_bang';
  }
  if (k === 'close_brace' || k === 'update_op' || k === 'reg') return 'ambiguous_bang';
  return 'prefix_bang';
}

function readJsOperator(text, i) {
  const len = text.length;
  const ch = text[i];
  const next = i + 1 < len ? text[i + 1] : '';
  const next2 = i + 2 < len ? text[i + 2] : '';
  if (ch === '=') {
    if (next === '=' && next2 === '=') return '===';
    if (next === '=') return '==';
    if (next === '>') return '=>';
  } else if (ch === '!') {
    if (next === '=' && next2 === '=') return '!==';
    if (next === '=') return '!=';
  } else if (ch === '+') {
    if (next === '+') return '++';
    if (next === '=') return '+=';
  } else if (ch === '-') {
    if (next === '-') return '--';
    if (next === '=') return '-=';
  } else if (ch === '*') {
    if (next === '*' && next2 === '=') return '**=';
    if (next === '*') return '**';
    if (next === '=') return '*=';
  } else if (ch === '/' || ch === '%' || ch === '^') {
    if (next === '=') return ch + '=';
  } else if (ch === '&' || ch === '|') {
    if (next === ch && next2 === '=') return ch + ch + '=';
    if (next === ch) return ch + ch;
    if (next === '=') return ch + '=';
  } else if (ch === '?') {
    if (next === '?' && next2 === '=') return '??=';
    if (next === '?') return '??';
    if (next === '.' && !(text.charCodeAt(i + 2) >= 48 && text.charCodeAt(i + 2) <= 57)) return '?.';
  } else if (ch === '<') {
    if (next === '<' && next2 === '=') return '<<=';
    if (next === '<') return '<<';
    if (next === '=') return '<=';
  } else if (ch === '>') {
    if (next === '>' && next2 === '>' && text[i + 3] === '=') return '>>>=';
    if (next === '>' && next2 === '>') return '>>>';
    if (next === '>' && next2 === '=') return '>>=';
    if (next === '>') return '>>';
    if (next === '=') return '>=';
  } else if (ch === '.') {
    if (next === '.' && next2 === '.') return '...';
  }
  return ch;
}

// Single shared deny-by-default classifier for `/` (not `//` or `/*`) used by BOTH
// `scanJsBlock` and `tokenizeJsForShadowScan`. Returns `'div'`, `'regex'`, or `'fail_closed'`.
function classifyJsSlash(lex, nextChar, scanOpts) {
  if (scanOpts.mayHaveJsx) {
    if (lex.prevKind === 'op' && lex.prevVal === '<') return 'fail_closed';
    if (nextChar === '>') return 'fail_closed';
  }
  const k = lex.prevKind;
  if (k === 'start' || k === 'prefix_bang' || k === 'close_control_paren') return 'regex';
  if (k === 'punc' && jsRegexAfterPunc.has(lex.prevVal)) return 'regex';
  if (k === 'op' && jsRegexAfterOps.has(lex.prevVal)) return 'regex';
  if (k === 'id') {
    if (lex.prevAfterDot) return 'div';
    if (jsRegexAfterKeywords.has(lex.prevVal)) return 'regex';
    if (jsValueKeywords.has(lex.prevVal)) return 'div';
    if (jsOtherKeywords.has(lex.prevVal)) return 'fail_closed';
    return 'div';
  }
  if (k === 'num' || k === 'str' || k === 'close_bracket' || k === 'close_expr_paren') return 'div';
  if (k === 'postfix_bang') return scanOpts.isTs ? 'div' : 'fail_closed';
  return 'fail_closed';
}

// Single-pass O(n) iterative JS/TS code scanner for added hunks and brand-new test files.
// Enforces balanced delimiters, closed strings/templates/regexes/comments, rejects unicode
// identifier escapes, and ensures no control-flow executes outside a newly created
// function/class/arrow body (when `forbidTopLevelControlFlow` is true).
function scanJsBlock(text, forbidTopLevelControlFlow, scanOptsInput = false) {
  if (jsRawBanned.test(text)) return { ok: false, reason: 'disallowed comment or directive' };
  if (jsLineContinuation.test(text)) return { ok: false, reason: 'line continuation backslash' };
  const scanOpts = normalizeJsScanOpts(scanOptsInput);

  const out = [];
  let outLen = 0;
  const stringsByPos = new Map();
  const emit = piece => {
    out.push(piece);
    outLen += piece.length;
  };
  const delimStack = [];
  const lex = createJsLexState();
  let fnScopeDepth = 0;
  let inFnHeader = false;
  let inClassHeader = false;
  let inDeclare = false;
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
        delimStack.push({ close: '}', isFnScope: false, isTplExpr: true, isClassBody: false, isControlParen: false });
        tplExprDepth++;
        advanceJsLexState(lex, 'punc', '${');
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

    if (ch === ' ' || ch === '\t') {
      emit(' ');
      i++;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] !== '\n') lex.hadNewline = true;
      emit(' ');
      i++;
      continue;
    }
    if (ch === '\n') {
      lex.hadNewline = true;
      if (delimStack.length === 0) {
        inDeclare = false;
        if (lex.prevVal !== ')' && lex.prevVal !== '=>' && lex.prevVal !== 'extends' && lex.prevVal !== 'implements') {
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
      const nl = text.indexOf('\n', i + 2);
      const cr = text.indexOf('\r', i + 2);
      if ((nl >= 0 && nl < end) || (cr >= 0 && cr < end)) lex.hadNewline = true;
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
      advanceJsLexState(lex, 'str', 'STR');
      continue;
    }
    if (ch === '`') {
      const res = consumeTemplateText(i + 1);
      if (!res.ok) return res;
      i = res.nextIndex;
      if (!res.enteredExpr) {
        advanceJsLexState(lex, 'tpl', 'TPL');
      }
      continue;
    }
    if (ch === '/') {
      const nextCh = i + 1 < text.length ? text[i + 1] : '';
      const slashKind = classifyJsSlash(lex, nextCh, scanOpts);
      if (slashKind === 'fail_closed') {
        return { ok: false, reason: 'ambiguous / or JSX tag token' };
      }
      if (slashKind === 'regex') {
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
        advanceJsLexState(lex, 'reg', 'REG');
        continue;
      }
      const op = nextCh === '=' ? '/=' : '/';
      emit(op);
      i += op.length;
      advanceJsLexState(lex, 'op', op);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      if (forbidTopLevelControlFlow && ch === '(' && tplExprDepth > 0) {
        return { ok: false, reason: 'call or group inside template substitution' };
      }
      const close = ch === '(' ? ')' : (ch === '[' ? ']' : '}');
      const isControlParen = ch === '(' && isJsControlParen(lex);
      let isFnScope = false;
      let isClassBody = false;
      if (ch === '{') {
        const enclosing = delimStack.length ? delimStack[delimStack.length - 1] : null;
        if (lex.prevVal === '=>' || inFnHeader) {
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
      delimStack.push({ close, isFnScope, isTplExpr: false, isClassBody, isControlParen });
      if (isFnScope) fnScopeDepth++;
      emit(ch);
      i++;
      advanceJsLexState(lex, 'punc', ch);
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
          advanceJsLexState(lex, 'tpl', 'TPL');
        }
        continue;
      }
      emit(ch);
      i++;
      if (ch === ')') advanceJsLexState(lex, top.isControlParen ? 'close_control_paren' : 'close_expr_paren', ')');
      else if (ch === ']') advanceJsLexState(lex, 'close_bracket', ']');
      else advanceJsLexState(lex, 'close_brace', '}');
      continue;
    }
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < text.length && isIdentCont(text.charCodeAt(j))) j++;
      const word = text.slice(i, j);
      if (!lex.afterDot) {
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
      advanceJsLexState(lex, 'id', word);
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < text.length && (isIdentCont(text.charCodeAt(j)) || text[j] === '.')) j++;
      emit(text.slice(i, j));
      i = j;
      advanceJsLexState(lex, 'num', 'NUM');
      continue;
    }
    if (ch === ';') {
      inFnHeader = false;
      inClassHeader = false;
      inDeclare = false;
      emit(';');
      i++;
      advanceJsLexState(lex, 'punc', ';');
      continue;
    }
    if (ch === ',' || ch === ':') {
      emit(ch);
      i++;
      advanceJsLexState(lex, 'punc', ch);
      continue;
    }
    const op = readJsOperator(text, i);
    emit(op);
    i += op.length;
    if (op === '!') {
      advanceJsLexState(lex, classifyJsBang(lex), '!');
    } else if (op === '++' || op === '--') {
      advanceJsLexState(lex, 'update_op', op);
    } else if (op === '.' || op === '?.') {
      advanceJsLexState(lex, 'dot', op, true);
    } else if (op === '?') {
      advanceJsLexState(lex, 'punc', '?');
    } else {
      advanceJsLexState(lex, 'op', op);
    }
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
  [/(?<![\w$.])expect\s*(?:\.|\?\.)\s*(?:extend|addSnapshotSerializer|addEqualityTesters|setState|soft|assertions|hasAssertions)\b/, 'expect mutation/config/soft API'],
  [/(?<![\w$.])(?:vi|jest|mock|sinon)\s*(?:\.|\?\.)\s*(?:setConfig|retryTimes|setTimeout|mock|doMock|unmock|spyOn|stubGlobal|stubEnv|resetModules|useFakeTimers|useRealTimers|clearAllMocks|resetAllMocks|restoreAllMocks|mockObject|disableAutomock|enableAutomock|dontMock|setMock|hoisted|unstable_mockModule|setSystemTime|module|stub|replace)\b/, 'runner config/mock/spy API'],
  [/(?<![\w$.])(?:test|it|describe|suite)(?:\s*\.\s*[\w$]+){0,3}\s*(?:\.|\?\.)\s*(?:setTimeout|use|configure|slow|extend)\b/, 'runner timeout/config API'],
  [/(?<![\w$.])(?:globalThis|global|window|self)\b/, 'global object access'],
  [/(?<![\w$.])process\s*(?:\.|\?\.)\s*(?:env|exit|abort|kill|chdir)\b/, 'process env/exit access'],
  [/(?<![\w$.])(?:test|it|describe|suite|expect|assert|vi|jest)\s*=(?!=)/, 'runner/assertion reassignment'],
  [/\b(?:const|let|var|function|class)\s+(?:test|it|describe|suite|expect|assert|vi|jest)\b/, 'runner/assertion shadowing'],
  [/(?<![=<>!])=\s*(?:test|it|describe|suite|expect|assert|process|vi|jest)\b/, 'runner/process aliasing'],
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
  'any', 'anything',
  'arrayContaining', 'objectContaining', 'stringContaining', 'stringMatching', 'closeTo', 'not',
]);
const jsExpectChainModifiers = new Set(['not', 'resolves', 'rejects']);
const jsAssertAllowedMethods = new Set([
  'equal', 'notEqual', 'strictEqual', 'notStrictEqual',
  'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual',
  'ok', 'ifError', 'throws', 'doesNotThrow', 'rejects', 'doesNotReject',
  'match', 'doesNotMatch', 'partialDeepStrictEqual',
]);
const jsSafeBuiltinStaticMethods = new Map([
  ['Promise', new Set(['resolve', 'reject'])],
  ['JSON', new Set(['stringify', 'parse'])],
  ['Math', new Set([
    'abs', 'acos', 'acosh', 'asin', 'asinh', 'atan', 'atan2', 'atanh', 'cbrt', 'ceil', 'clz32',
    'cos', 'cosh', 'exp', 'expm1', 'floor', 'fround', 'hypot', 'imul', 'log', 'log10', 'log1p',
    'log2', 'max', 'min', 'pow', 'random', 'round', 'sign', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc',
  ])],
  ['Number', new Set(['isFinite', 'isNaN', 'isInteger', 'isSafeInteger', 'parseInt', 'parseFloat'])],
  ['Array', new Set(['isArray'])],
  ['Object', new Set(['keys', 'values', 'entries'])],
  ['String', new Set(['fromCharCode', 'fromCodePoint', 'raw'])],
]);
const jsAllowlistBuiltinRoots = new Set(jsSafeBuiltinStaticMethods.keys());
const jsAllowlistFrameworkRoots = new Set([
  'expect', 'assert', 'describe', 'it', 'test', 'suite', 'context',
]);
const jsAllowlistAllRoots = new Set([
  ...jsAllowlistBuiltinRoots,
  ...jsAllowlistFrameworkRoots,
]);
const jsAssertPkg = /^(?:node:assert|assert)(?:\/|$)/;
const jsControlHeaderKeywords = new Set([
  'if', 'while', 'for', 'switch', 'catch', 'with', 'return', 'throw', 'else', 'do',
  'try', 'finally', 'case', 'default', 'new', 'typeof', 'void', 'delete', 'in',
  'instanceof', 'of', 'await', 'yield', 'function', 'class', 'import', 'export',
]);
const jsParamModifiers = new Set(['public', 'private', 'protected', 'readonly', 'override']);
const jsShadowInitContPrev = new Set([
  '=', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '&', '|', '^', '<<', '>>', '>>>',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '?', ':', '=>', '.', '?.', '!', '~',
  'typeof', 'void', 'await', 'new', 'in', 'instanceof', 'as', 'satisfies',
]);
const jsShadowInitContNext = new Set([
  '.', '?.', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '?', ':', 'as', 'satisfies', ',',
]);
const jsShadowTypeContPrev = new Set(['=', '|', '&', '?', ':', '=>', 'extends', 'keyof', 'typeof', 'readonly', 'infer']);
const jsShadowTypeContNext = new Set(['|', '&', '?', ':', 'extends']);
const jsPrimitiveTypeKeywords = new Set([
  'number', 'string', 'boolean', 'void', 'undefined', 'null',
  'never', 'any', 'unknown', 'bigint', 'symbol', 'object', 'const',
]);
const jsGenericAbortKeywords = new Set([
  'let', 'var', 'function', 'class', 'enum', 'return', 'if', 'else', 'for', 'while',
  'do', 'switch', 'try', 'catch', 'finally', 'throw', 'export', 'break', 'continue',
  'debugger', 'with', 'delete', 'yield',
]);
const jsGenericNestedAbortKeywords = new Set([
  'const', 'let', 'var', 'function', 'class', 'return', 'throw', 'if', 'for', 'while', 'try', 'catch',
]);
const jsTypeDeclNonNameNext = new Set(['as', 'satisfies', 'in', 'instanceof']);
const jsGenericParenAllowedPrev = new Set([
  'import', 'new', 'readonly', 'keyof', 'typeof', 'extends', 'infer', 'is', 'asserts', 'unique', 'in', 'out',
]);
const jsGenericLineContPrev = new Set([
  '<', ',', '|', '&', '?', ':', '=>', '=', 'extends', 'keyof', 'typeof', 'readonly', 'infer',
]);
const jsGenericLineContNext = new Set(['>', '>>', '>>>', ',', '|', '&', '?', ':', 'extends', '=']);
const jsArrowReturnStop = new Set([
  ';', '{', '}', '=>', '=', ',', '?', '&&', '||', '??', '+', '-', '*', '/', '%', '**',
  '==', '!=', '===', '!==', 'return', 'throw', 'await', 'yield',
]);
const emptySet = new Set();
const jsNonCallPrevIds = new Set([
  'if', 'while', 'for', 'switch', 'catch', 'with', 'return', 'throw', 'yield', 'await',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'case', 'else', 'do', 'new',
  'function', 'async', 'export', 'default', 'import', 'as', 'satisfies',
]);
const jsRunnerAllowedProps = new Set(['each']);
const jsBannedCallRoots = new Set([
  'test', 'it', 'describe', 'suite', 'expect', 'assert', 'vi', 'jest', 'sinon', 'mock',
  'Reflect', 'Proxy', 'Function', 'eval', 'require', 'import', 'process',
  'globalThis', 'global', 'window', 'self', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
]);
const jsBannedCallMethods = new Set([
  'call', 'apply', 'bind', 'extend', 'addSnapshotSerializer', 'addEqualityTesters', 'setState',
  'soft', 'assertions', 'hasAssertions',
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
const tsStopSemi = new Set([';']);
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

function buildDelimMapLenient(tokens, state) {
  const match = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') {
      stack.push({ idx: i, close: v === '(' ? ')' : (v === '[' ? ']' : '}') });
    } else if (v === ')' || v === ']' || v === '}') {
      if (stack.length && stack[stack.length - 1].close === v) {
        const open = stack.pop().idx;
        match[open] = i;
        match[i] = open;
      } else if (state) {
        state.unbalanced = true;
      }
    }
  }
  if (stack.length && state) state.unbalanced = true;
  return match;
}

// Single-pass O(n) JS/TS tokenizer for full-file binding/shadowing scans.
// Uses the exact same deny-by-default `/` classifier (`classifyJsSlash`) as `scanJsBlock`.
function tokenizeJsForShadowScan(text, scanOptsInput = false) {
  const scanOpts = normalizeJsScanOpts(scanOptsInput);
  const tokens = [];
  const len = text.length;
  let line = 0;
  let unclosed = false;
  const tplBraces = [];
  const parenControlStack = [];
  const lex = createJsLexState();

  const pushTok = (type, value, str) => {
    tokens.push({ type, value, line, str });
  };

  const consumeTemplate = start => {
    let j = start;
    while (j < len) {
      const c = text[j];
      if (c === '\\') {
        if (j + 1 < len && (text[j + 1] === '\n' || text[j + 1] === '\u2028' || text[j + 1] === '\u2029')) line++;
        j += 2;
      } else if (c === '\n' || c === '\u2028' || c === '\u2029') {
        line++;
        j++;
      } else if (c === '\r') {
        if (text[j + 1] !== '\n') line++;
        j++;
      } else if (c === '`') {
        return { nextIndex: j + 1, enteredExpr: false, unclosed: false };
      } else if (c === '$' && text[j + 1] === '{') {
        tplBraces.push(0);
        return { nextIndex: j + 2, enteredExpr: true, unclosed: false };
      } else {
        j++;
      }
    }
    return { nextIndex: len, enteredExpr: false, unclosed: true };
  };

  let startIdx = 0;
  if (len >= 2 && text[0] === '#' && text[1] === '!') {
    startIdx = 2;
    while (startIdx < len && text[startIdx] !== '\n' && text[startIdx] !== '\r' &&
      text[startIdx] !== '\u2028' && text[startIdx] !== '\u2029') {
      startIdx++;
    }
  }

  for (let i = startIdx; i < len;) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) {
      i++;
      continue;
    }
    if (code === 13) {
      if (text[i + 1] !== '\n') {
        line++;
        lex.hadNewline = true;
      }
      i++;
      continue;
    }
    if (code === 10 || code === 0x2028 || code === 0x2029) {
      line++;
      lex.hadNewline = true;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < len && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '\u2028' && text[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < len) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (text[i] === '\n' || text[i] === '\u2028' || text[i] === '\u2029') {
          line++;
          lex.hadNewline = true;
        } else if (text[i] === '\r' && text[i + 1] !== '\n') {
          line++;
          lex.hadNewline = true;
        }
        i++;
      }
      if (!closed) {
        unclosed = true;
        break;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const c = text[j];
        if (c === '\\') {
          if (j + 1 < len && text[j + 1] === '\n') {
            line++;
            j += 2;
            continue;
          }
          j += 2;
          continue;
        }
        if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') break;
        if (c === quote) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        const keepStr = lex.prevVal === 'from' || lex.prevVal === 'import' ||
          (lex.prevVal === '(' && lex.prevPrevVal === 'require');
        pushTok('str', 'STR', keepStr ? text.slice(i + 1, j) : '');
        advanceJsLexState(lex, 'str', 'STR');
        i = j + 1;
      } else {
        i++;
      }
      continue;
    }
    if (ch === '`') {
      const res = consumeTemplate(i + 1);
      if (res.unclosed) {
        unclosed = true;
        break;
      }
      i = res.nextIndex;
      pushTok('tpl', 'TPL', '');
      if (res.enteredExpr) {
        advanceJsLexState(lex, 'punc', '${');
      } else {
        advanceJsLexState(lex, 'tpl', 'TPL');
      }
      continue;
    }
    if (ch === '/') {
      const nextCh = i + 1 < len ? text[i + 1] : '';
      const slashKind = classifyJsSlash(lex, nextCh, scanOpts);
      if (slashKind === 'fail_closed') {
        unclosed = true;
        break;
      }
      if (slashKind === 'regex') {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const c = text[j];
          if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') break;
          if (c === '\\') {
            if (j + 1 >= len || text[j + 1] === '\n') break;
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
        if (!closed) {
          unclosed = true;
          break;
        }
        j++;
        while (j < len && text[j] >= 'a' && text[j] <= 'z') j++;
        pushTok('reg', 'REG', '');
        advanceJsLexState(lex, 'reg', 'REG');
        i = j;
        continue;
      }
      const op = nextCh === '=' ? '/=' : '/';
      pushTok(op.length > 1 ? 'op' : 'punc', op, '');
      advanceJsLexState(lex, 'op', op);
      i += op.length;
      continue;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) {
      let j = i + 1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) j++;
        else break;
      }
      const word = text.slice(i, j);
      pushTok('id', word, '');
      advanceJsLexState(lex, 'id', word);
      i = j;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46) j++;
        else break;
      }
      pushTok('num', text.slice(i, j), '');
      advanceJsLexState(lex, 'num', 'NUM');
      i = j;
      continue;
    }
    if (ch === '{') {
      if (tplBraces.length) tplBraces[tplBraces.length - 1]++;
      pushTok('punc', '{', '');
      advanceJsLexState(lex, 'punc', '{');
      i++;
      continue;
    }
    if (ch === '}') {
      if (tplBraces.length) {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          const res = consumeTemplate(i + 1);
          if (res.unclosed) {
            unclosed = true;
            break;
          }
          i = res.nextIndex;
          if (res.enteredExpr) {
            advanceJsLexState(lex, 'punc', '${');
          } else {
            pushTok('tpl', 'TPL', '');
            advanceJsLexState(lex, 'tpl', 'TPL');
          }
          continue;
        }
        tplBraces[tplBraces.length - 1]--;
      }
      pushTok('punc', '}', '');
      advanceJsLexState(lex, 'close_brace', '}');
      i++;
      continue;
    }
    if (ch === '(') {
      parenControlStack.push(isJsControlParen(lex));
      pushTok('punc', '(', '');
      advanceJsLexState(lex, 'punc', '(');
      i++;
      continue;
    }
    if (ch === ')') {
      const isCtrl = parenControlStack.length ? parenControlStack.pop() : false;
      pushTok('punc', ')', '');
      advanceJsLexState(lex, isCtrl ? 'close_control_paren' : 'close_expr_paren', ')');
      i++;
      continue;
    }
    if (ch === '[' || ch === ']') {
      pushTok('punc', ch, '');
      advanceJsLexState(lex, ch === '[' ? 'punc' : 'close_bracket', ch);
      i++;
      continue;
    }
    if (ch === ';' || ch === ',' || ch === ':') {
      pushTok('punc', ch, '');
      advanceJsLexState(lex, 'punc', ch);
      i++;
      continue;
    }
    const op = readJsOperator(text, i);
    pushTok(op.length > 1 ? 'op' : 'punc', op, '');
    i += op.length;
    if (op === '!') {
      advanceJsLexState(lex, classifyJsBang(lex), '!');
    } else if (op === '++' || op === '--') {
      advanceJsLexState(lex, 'update_op', op);
    } else if (op === '.' || op === '?.') {
      advanceJsLexState(lex, 'dot', op, true);
    } else if (op === '?') {
      advanceJsLexState(lex, 'punc', '?');
    } else {
      advanceJsLexState(lex, 'op', op);
    }
  }

  if (tplBraces.length) unclosed = true;
  if (unclosed) return { tokens, match: new Int32Array(0), unbalanced: true };
  const delimState = { unbalanced: false };
  const match = buildDelimMapLenient(tokens, delimState);
  return { tokens, match, unbalanced: delimState.unbalanced };
}

function isShadowDeclStart(tokens, i) {
  if (i === 0) return true;
  const prev = tokens[i - 1].value;
  if (prev === ';' || prev === '{' || prev === '}' || prev === 'export' || prev === 'declare') return true;
  if (tokens[i].line > tokens[i - 1].line && !jsShadowInitContPrev.has(prev) &&
    prev !== '(' && prev !== '[' && prev !== ',' && prev !== 'return' && prev !== 'throw') {
    return true;
  }
  return false;
}

function skipShadowDefaultExpr(tokens, start, close, match, failLimit, onFailClosed) {
  let i = start;
  while (i < close) {
    const v = tokens[i].value;
    if (v === ';') {
      onFailClosed();
      return -1;
    }
    if (v === '(' || v === '[' || v === '{') {
      const c = match[i];
      if (c < 0 || c >= close) {
        onFailClosed();
        return -1;
      }
      i = c + 1;
      continue;
    }
    if (v === '<') {
      const ca = matchGenericAngle(tokens, i, failLimit);
      if (ca >= 0 && ca < close) {
        i = ca + 1;
        continue;
      }
    }
    if (v === ',') break;
    i++;
  }
  return i;
}

function extractShadowBindingPattern(tokens, start, match, names, depth = 0, onFailClosed, failLimit) {
  const fail = () => {
    if (onFailClosed) onFailClosed();
    return -1;
  };
  if (depth > 32 || start >= tokens.length) return fail();
  const tok = tokens[start];
  if (tok.type === 'id') {
    names.push(tok.value);
    return start + 1;
  }
  if (tok.value === '{') {
    const close = match[start];
    if (close < 0) return fail();
    let i = start + 1;
    while (i < close) {
      if (tokens[i].value === ',') {
        i++;
        continue;
      }
      if (tokens[i].value === '...') {
        const sub = extractShadowBindingPattern(tokens, i + 1, match, names, depth + 1, onFailClosed, failLimit);
        if (sub < 0) return -1;
        i = sub;
      } else {
        if (tokens[i].value === '[') {
          const closeKey = match[i];
          if (closeKey < 0 || closeKey >= close) return fail();
          i = closeKey + 1;
          if (i < close && tokens[i].value === ':') {
            const sub = extractShadowBindingPattern(tokens, i + 1, match, names, depth + 1, onFailClosed, failLimit);
            if (sub < 0) return -1;
            i = sub;
          } else {
            return fail();
          }
        } else if (i + 1 < close && tokens[i + 1].value === ':') {
          const sub = extractShadowBindingPattern(tokens, i + 2, match, names, depth + 1, onFailClosed, failLimit);
          if (sub < 0) return -1;
          i = sub;
        } else if (tokens[i].type === 'id') {
          names.push(tokens[i].value);
          i++;
        } else {
          return fail();
        }
        if (i < close && tokens[i].value === '=') {
          const next = skipShadowDefaultExpr(tokens, i + 1, close, match, failLimit, () => {
            if (onFailClosed) onFailClosed();
          });
          if (next < 0) return -1;
          i = next;
        }
      }
      if (i < close && tokens[i].value === ',') i++;
      else if (i < close) return fail();
      else break;
    }
    return close + 1;
  }
  if (tok.value === '[') {
    const close = match[start];
    if (close < 0) return fail();
    let i = start + 1;
    while (i < close) {
      if (tokens[i].value === ',') {
        i++;
        continue;
      }
      if (tokens[i].value === '...') i++;
      const sub = extractShadowBindingPattern(tokens, i, match, names, depth + 1, onFailClosed, failLimit);
      if (sub < 0) return -1;
      i = sub;
      if (i < close && tokens[i].value === '=') {
        const next = skipShadowDefaultExpr(tokens, i + 1, close, match, failLimit, () => {
          if (onFailClosed) onFailClosed();
        });
        if (next < 0) return -1;
        i = next;
      }
      if (i < close && tokens[i].value === ',') i++;
      else if (i < close) return fail();
      else break;
    }
    return close + 1;
  }
  return fail();
}

function skipShadowTsType(
  tokens,
  start,
  match,
  stopTokens,
  stopAtArrow,
  failLimit,
  onFailClosed,
  allowLessThanOp,
) {
  if (start >= tokens.length) {
    onFailClosed();
    return -1;
  }
  let i = start;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (i > start && tokens[i].line > tokens[i - 1].line &&
      !jsShadowTypeContPrev.has(tokens[i - 1].value) && !jsShadowTypeContNext.has(v)) {
      break;
    }
    if (v === ';') {
      if (stopTokens.has(';')) break;
      onFailClosed();
      return -1;
    }
    if (stopTokens.has(v)) break;
    if (stopAtArrow && v === '=>') break;
    if (v === '(' || v === '[' || v === '{') {
      const close = match[i];
      if (close < 0) {
        onFailClosed();
        return -1;
      }
      i = close + 1;
      continue;
    }
    if (v === ')' || v === ']' || v === '}') break;
    if (v === '<') {
      if (allowLessThanOp && i > start && jsPrimitiveTypeKeywords.has(tokens[i - 1].value)) {
        break;
      }
      const ca = matchGenericAngle(tokens, i, failLimit);
      if (ca >= 0) {
        i = ca + 1;
        continue;
      }
      if (allowLessThanOp) break;
      onFailClosed();
      return -1;
    }
    if (v === '>' || v === '>>' || v === '>>>') break;
    i++;
  }
  if (i === tokens.length && i > start && jsShadowTypeContPrev.has(tokens[i - 1].value)) {
    onFailClosed();
    return -1;
  }
  return i;
}

function collectShadowParamNames(
  tokens,
  openParen,
  match,
  recordShadowed,
  markTypeSpan,
  failLimit,
  onFailClosed,
) {
  const close = match[openParen];
  if (close < 0) {
    onFailClosed();
    return;
  }
  let i = openParen + 1;
  while (i < close) {
    if (tokens[i].value === ',') {
      i++;
      continue;
    }
    while (i + 1 < close && jsParamModifiers.has(tokens[i].value) &&
      (tokens[i + 1].type === 'id' || tokens[i + 1].value === '{' || tokens[i + 1].value === '[')) {
      i++;
    }
    if (tokens[i].value === '...') i++;
    const names = [];
    const nextIdx = extractShadowBindingPattern(tokens, i, match, names, 0, onFailClosed, failLimit);
    if (nextIdx < 0) return;
    for (const n of names) recordShadowed(n, false);
    i = nextIdx;
    if (i < close && tokens[i].value === '?') i++;
    if (i < close && tokens[i].value === ':') {
      const typeStart = i + 1;
      const typeEnd = skipShadowTsType(
        tokens,
        typeStart,
        match,
        tsStopCommaEq,
        false,
        failLimit,
        onFailClosed,
        false,
      );
      if (typeEnd < 0 || typeEnd > close) {
        onFailClosed();
        return;
      }
      markTypeSpan(typeStart, typeEnd);
      i = typeEnd;
    }
    if (i < close && tokens[i].value === '=') {
      const next = skipShadowDefaultExpr(tokens, i + 1, close, match, failLimit, onFailClosed);
      if (next < 0) return;
      i = next;
    }
    if (i < close && tokens[i].value !== ',') {
      onFailClosed();
      return;
    }
  }
}

function skipShadowInterfaceDecl(tokens, start, match, failLimit, markTypeSpan, onFailClosed) {
  const len = tokens.length;
  let cur = start + 2;
  while (cur < len) {
    const cv = tokens[cur].value;
    if (cv === '{') {
      if (match[cur] < 0) {
        onFailClosed();
        return;
      }
      markTypeSpan(start + 1, match[cur] + 1);
      return;
    }
    if (cv === ';') {
      onFailClosed();
      return;
    }
    if (cv === '<') {
      const ca = matchGenericAngle(tokens, cur, failLimit, true);
      if (ca < 0) {
        onFailClosed();
        return;
      }
      cur = ca + 1;
      continue;
    }
    if (cv === '(' || cv === '[') {
      if (match[cur] < 0) {
        onFailClosed();
        return;
      }
      cur = match[cur] + 1;
      continue;
    }
    cur++;
  }
  onFailClosed();
}

function skipShadowTypeAliasDecl(tokens, start, match, failLimit, markTypeSpan, onFailClosed) {
  const len = tokens.length;
  let cur = start + 2;
  if (cur < len && tokens[cur].value === '<') {
    const ca = matchGenericAngle(tokens, cur, failLimit, true);
    if (ca < 0) {
      onFailClosed();
      return;
    }
    cur = ca + 1;
  }
  if (cur >= len || tokens[cur].value !== '=') {
    onFailClosed();
    return;
  }
  const typeStart = cur + 1;
  const typeEnd = skipShadowTsType(
    tokens,
    typeStart,
    match,
    tsStopSemi,
    false,
    failLimit,
    onFailClosed,
    false,
  );
  if (typeEnd > typeStart) markTypeSpan(typeStart, typeEnd);
}

function skipShadowImportDecl(tokens, start, match, delimDepth, recordShadowed, markTypeSpan, onFailClosed) {
  const len = tokens.length;
  if (tokens[start + 1].type === 'str') return;
  if (tokens[start + 1].value === 'type' && start + 2 < len &&
    tokens[start + 2].value !== 'from' && tokens[start + 2].value !== ',') {
    let cur = start + 2;
    while (cur < len && tokens[cur].value !== ';') {
      if (tokens[cur].value === 'from' && cur + 1 < len && tokens[cur + 1].type === 'str') {
        markTypeSpan(start + 1, cur + 2);
        return;
      }
      if (tokens[cur].value === '{' || tokens[cur].value === '(' || tokens[cur].value === '[') {
        if (match[cur] < 0) {
          onFailClosed();
          return;
        }
        cur = match[cur] + 1;
        continue;
      }
      cur++;
    }
    onFailClosed();
    return;
  }
  let fromIdx = -1;
  let cur = start + 1;
  while (cur < len) {
    const cv = tokens[cur].value;
    if (cv === ';') break;
    if (cv === 'from' && cur + 1 < len && tokens[cur + 1].type === 'str') {
      fromIdx = cur;
      break;
    }
    if (cv === '{') {
      if (match[cur] < 0) {
        onFailClosed();
        return;
      }
      cur = match[cur] + 1;
      continue;
    }
    cur++;
  }
  if (fromIdx <= start) {
    onFailClosed();
    return;
  }
  const spec = tokens[fromIdx + 1].str || '';
  const isTop = delimDepth === 0;
  const isFrameworkPkg = isTop && jsRunnerOrAssertionPkg.test(spec);
  const isAssertPkg = isTop && jsAssertPkg.test(spec);
  const isNodeTestPkg = isTop && spec === 'node:test';
  let k = start + 1;
  while (k < fromIdx) {
    const kv = tokens[k].value;
    if (kv === ',') {
      k++;
      continue;
    }
    if (kv === '*' && k + 2 < fromIdx && tokens[k + 1].value === 'as' && tokens[k + 2].type === 'id') {
      const local = tokens[k + 2].value;
      recordShadowed(local, isAssertPkg && local === 'assert');
      k += 3;
      continue;
    }
    if (kv === '{') {
      const closeBrace = match[k];
      if (closeBrace < 0 || closeBrace >= fromIdx) {
        onFailClosed();
        return;
      }
      let m = k + 1;
      while (m < closeBrace) {
        if (tokens[m].value === ',') {
          m++;
          continue;
        }
        if (tokens[m].value === 'type' && m + 1 < closeBrace &&
          (tokens[m + 1].type === 'id' || tokens[m + 1].type === 'str') &&
          tokens[m + 1].value !== 'as') {
          m += 2;
          if (m + 1 < closeBrace && tokens[m].value === 'as') m += 2;
          continue;
        }
        const importedTok = tokens[m];
        m++;
        if (m + 1 < closeBrace && tokens[m].value === 'as' && tokens[m + 1].type === 'id') {
          const local = tokens[m + 1].value;
          const imported = importedTok.type === 'id' ? importedTok.value : '';
          const isCanonical = isFrameworkPkg && (
            (imported === local && jsAllowlistFrameworkRoots.has(local)) ||
            (isAssertPkg && imported === 'strict' && local === 'assert')
          );
          recordShadowed(local, isCanonical);
          m += 2;
        } else if (importedTok.type === 'id') {
          recordShadowed(importedTok.value, isFrameworkPkg && jsAllowlistFrameworkRoots.has(importedTok.value));
        }
      }
      k = closeBrace + 1;
      continue;
    }
    if (tokens[k].type === 'id') {
      const local = tokens[k].value;
      recordShadowed(local, (isAssertPkg && local === 'assert') || (isNodeTestPkg && local === 'test'));
    }
    k++;
  }
  markTypeSpan(start + 1, fromIdx + 2);
}

function skipShadowVarInitializer(tokens, initStart, match, failLimit, onFailClosed) {
  const len = tokens.length;
  if (initStart >= len) {
    onFailClosed();
    return -1;
  }
  let cur = initStart;
  while (cur < len) {
    const tv = tokens[cur].value;
    if (cur > initStart && tokens[cur].line > tokens[cur - 1].line &&
      !jsShadowInitContPrev.has(tokens[cur - 1].value) && !jsShadowInitContNext.has(tv)) {
      break;
    }
    if (tv === ';' || tv === ',' || tv === ')' || tv === ']' || tv === '}') break;
    if (tv === '(' || tv === '[' || tv === '{') {
      if (match[cur] < 0) {
        onFailClosed();
        return -1;
      }
      cur = match[cur] + 1;
      continue;
    }
    if (tv === '<') {
      const ca = matchGenericAngle(tokens, cur, failLimit);
      if (ca >= 0) {
        cur = ca + 1;
        continue;
      }
    }
    cur++;
  }
  return cur;
}

function skipShadowArrowReturnParen(tokens, arrowIdx, match, onFailClosed) {
  if (arrowIdx > 0 && tokens[arrowIdx - 1].value === ')') {
    if (match[arrowIdx - 1] < 0) {
      onFailClosed();
      return -2;
    }
    return match[arrowIdx - 1];
  }
  let p = arrowIdx - 1;
  let angle = 0;
  while (p >= 0) {
    const pv = tokens[p].value;
    if (pv === ';' && angle > 0) {
      onFailClosed();
      return -2;
    }
    if (angle === 0 && jsArrowReturnStop.has(pv)) break;
    if (pv === ')' || pv === ']' || pv === '}') {
      if (match[p] < 0) {
        onFailClosed();
        return -2;
      }
      p = match[p] - 1;
      continue;
    }
    if (pv === '(' || pv === '[' || pv === '{') {
      if (angle > 0) {
        onFailClosed();
        return -2;
      }
      break;
    }
    if (pv === '>') angle++;
    else if (pv === '>>') angle += 2;
    else if (pv === '>>>') angle += 3;
    else if (pv === '<') {
      if (angle === 0) {
        onFailClosed();
        return -2;
      }
      angle--;
    } else if (angle === 0 && pv === ':') {
      if (p > 0 && tokens[p - 1].value === ')') {
        if (match[p - 1] < 0) {
          onFailClosed();
          return -2;
        }
        const openParen = match[p - 1];
        const beforeOpen = openParen > 0 ? tokens[openParen - 1].value : '';
        if (beforeOpen !== '?') return openParen;
      }
      break;
    }
    p--;
  }
  if (angle > 0) {
    onFailClosed();
    return -2;
  }
  return -1;
}

// Single-pass O(n) collector of allowlist root identifiers bound/shadowed anywhere in `text`.
// Pure static builtins (`Object`, `Array`, `JSON`, `Math`, `Number`, `String`, `Promise`) are
// shadowed by ANY binding (including any import/require). Framework/assertion roots (`expect`,
// `assert`, `describe`, `it`, `test`, `suite`, `context`) are shadowed by every binding EXCEPT
// a top-level canonical import/require from an allowlisted framework/assert module.
// Any unbalanced skip, unclosed construct, or statement-boundary overrun fails closed by
// treating every allowlisted root as shadowed.
function collectJsShadowedAllowlistRoots(text, scanOpts = false) {
  const shadowed = new Set();
  if (typeof text !== 'string' || !text.length) return shadowed;
  const markAllShadowed = () => {
    for (const root of jsAllowlistAllRoots) shadowed.add(root);
  };
  const { tokens, match, unbalanced } = tokenizeJsForShadowScan(text, scanOpts);
  if (unbalanced) {
    markAllShadowed();
    return shadowed;
  }
  const len = tokens.length;
  if (!len) return shadowed;

  const inTypePos = new Uint8Array(len);
  const markTypeSpan = (start, end) => {
    const limit = Math.min(end, len);
    for (let k = start; k < limit; k++) inTypePos[k] = 1;
  };
  const recordShadowed = (name, isAllowedFrameworkImport) => {
    if (!jsAllowlistAllRoots.has(name)) return;
    if (isAllowedFrameworkImport && jsAllowlistFrameworkRoots.has(name)) return;
    shadowed.add(name);
  };

  const delimStack = [];
  let delimDepth = 0;
  let pendingClassDepth = -1;
  const failLimit = { value: -1 };

  const recordRequireDestructure = (openBrace, spec) => {
    const close = match[openBrace];
    if (close < 0) {
      markAllShadowed();
      return;
    }
    const isFrameworkPkg = jsRunnerOrAssertionPkg.test(spec);
    const isAssertPkg = jsAssertPkg.test(spec);
    let k = openBrace + 1;
    while (k < close) {
      if (tokens[k].value === ',') {
        k++;
        continue;
      }
      if (tokens[k].value === '...') {
        const restNames = [];
        const sub = extractShadowBindingPattern(tokens, k + 1, match, restNames, 0, markAllShadowed, failLimit);
        if (sub < 0) return;
        for (const n of restNames) recordShadowed(n, false);
        k = sub;
      } else if (tokens[k].value === '[') {
        const ck = match[k];
        if (ck < 0 || ck >= close) {
          markAllShadowed();
          return;
        }
        k = ck + 1;
        if (k < close && tokens[k].value === ':') {
          const subNames = [];
          const sub = extractShadowBindingPattern(tokens, k + 1, match, subNames, 0, markAllShadowed, failLimit);
          if (sub < 0) return;
          for (const n of subNames) recordShadowed(n, false);
          k = sub;
        } else {
          markAllShadowed();
          return;
        }
      } else if (k + 1 < close && tokens[k + 1].value === ':') {
        const keyTok = tokens[k];
        const targetTok = tokens[k + 2];
        const isSimpleTarget = k + 2 < close && targetTok.type === 'id';
        const subNames = [];
        const sub = extractShadowBindingPattern(tokens, k + 2, match, subNames, 0, markAllShadowed, failLimit);
        if (sub < 0) return;
        const hasDefault = sub < close && tokens[sub].value === '=';
        if (isSimpleTarget && !hasDefault && isFrameworkPkg && keyTok.type === 'id') {
          const key = keyTok.value;
          const target = targetTok.value;
          const isCanonical = (key === target && jsAllowlistFrameworkRoots.has(target)) ||
            (isAssertPkg && key === 'strict' && target === 'assert');
          recordShadowed(target, isCanonical);
        } else {
          for (const n of subNames) recordShadowed(n, false);
        }
        k = sub;
      } else if (tokens[k].type === 'id') {
        const tok = tokens[k];
        const hasDefault = k + 1 < close && tokens[k + 1].value === '=';
        recordShadowed(tok.value, !hasDefault && isFrameworkPkg && jsAllowlistFrameworkRoots.has(tok.value));
        k++;
      } else {
        markAllShadowed();
        return;
      }
      if (k < close && tokens[k].value === '=') {
        const next = skipShadowDefaultExpr(tokens, k + 1, close, match, failLimit, markAllShadowed);
        if (next < 0) return;
        k = next;
      }
      if (k < close && tokens[k].value === ',') k++;
      else if (k < close) {
        markAllShadowed();
        return;
      } else break;
    }
  };

  for (let i = 0; i < len; i++) {
    if (shadowed.size === jsAllowlistAllRoots.size) break;
    const tok = tokens[i];
    const v = tok.value;
    const prev = i > 0 ? tokens[i - 1].value : '';

    if (v === '(' || v === '[') {
      delimDepth++;
      delimStack.push('other');
      continue;
    }
    if (v === '{') {
      let kind = 'block';
      if (pendingClassDepth === delimDepth) {
        kind = 'class';
        pendingClassDepth = -1;
      } else if (prev === '=' || prev === ':' || prev === '(' || prev === '[' || prev === ',' ||
        prev === 'return' || prev === '?' || prev === '&&' || prev === '||' || prev === '??') {
        kind = 'obj';
      }
      delimDepth++;
      delimStack.push(kind);
      continue;
    }
    if (v === ')' || v === ']' || v === '}') {
      if (delimDepth > 0) delimDepth--;
      if (delimStack.length) delimStack.pop();
      continue;
    }

    if (inTypePos[i]) continue;
    if (v === ';') {
      if (pendingClassDepth === delimDepth) pendingClassDepth = -1;
      continue;
    }
    const afterDot = prev === '.' || prev === '?.';
    if (afterDot) continue;

    // TypeScript `interface Name ... { ... }` — type-only, skip body so property names do not shadow.
    if (v === 'interface' && !isObjectKeyPosition(tokens, i) && isShadowDeclStart(tokens, i) &&
      i + 1 < len && tokens[i + 1].type === 'id' && tokens[i + 1].line === tok.line &&
      !jsTypeDeclNonNameNext.has(tokens[i + 1].value)) {
      skipShadowInterfaceDecl(tokens, i, match, failLimit, markTypeSpan, markAllShadowed);
      continue;
    }

    // TypeScript `type Name [<...>] = <Type>` — type-only, skip RHS so type properties/fn types do not shadow.
    if (v === 'type' && !isObjectKeyPosition(tokens, i) && isShadowDeclStart(tokens, i) &&
      prev !== 'import' && prev !== '{' && prev !== ',' &&
      i + 1 < len && tokens[i + 1].type === 'id' && tokens[i + 1].line === tok.line &&
      !jsTypeDeclNonNameNext.has(tokens[i + 1].value)) {
      skipShadowTypeAliasDecl(tokens, i, match, failLimit, markTypeSpan, markAllShadowed);
      continue;
    }

    // TypeScript `as <Type>` / `satisfies <Type>` (outside import/export clauses).
    if ((v === 'as' || v === 'satisfies') && !isObjectKeyPosition(tokens, i) &&
      prev !== '*' && prev !== 'import') {
      const typeStart = i + 1;
      const typeEnd = skipShadowTsType(
        tokens,
        typeStart,
        match,
        tsStopSuffix,
        false,
        failLimit,
        markAllShadowed,
        true,
      );
      if (typeEnd > typeStart) markTypeSpan(typeStart, typeEnd);
      continue;
    }

    // ESM `import` declarations.
    if (v === 'import' && !isObjectKeyPosition(tokens, i) && i + 1 < len &&
      tokens[i + 1].value !== '(' && tokens[i + 1].value !== '.') {
      skipShadowImportDecl(tokens, i, match, delimDepth, recordShadowed, markTypeSpan, markAllShadowed);
      continue;
    }

    const enclosing = delimStack.length ? delimStack[delimStack.length - 1] : 'top';

    // `const` / `let` / `var` declarations (excluding `as const`, `const enum`, and method names).
    if ((v === 'const' || v === 'let' || v === 'var') && !isObjectKeyPosition(tokens, i) && prev !== 'as') {
      if (v === 'const' && i + 1 < len && tokens[i + 1].value === 'enum') continue;
      if ((enclosing === 'class' || enclosing === 'obj') && i + 1 < len && tokens[i + 1].value === '(') {
        // Method named const/let/var falls through to method handler below.
      } else {
        let cur = i + 1;
        if (cur >= len) {
          markAllShadowed();
          continue;
        }
        while (cur < len) {
          const patStart = cur;
          const names = [];
          const patNext = extractShadowBindingPattern(tokens, cur, match, names, 0, markAllShadowed, failLimit);
          if (patNext < 0) break;
          cur = patNext;
          if (cur < len && tokens[cur].value === '!') cur++;
          if (cur < len && tokens[cur].value === ':') {
            const typeStart = cur + 1;
            const typeEnd = skipShadowTsType(
              tokens,
              typeStart,
              match,
              tsStopEqCommaSemi,
              false,
              failLimit,
              markAllShadowed,
              false,
            );
            if (typeEnd < 0) break;
            markTypeSpan(typeStart, typeEnd);
            cur = typeEnd;
          }
          if (cur < len && tokens[cur].value === '=') {
            const initStart = cur + 1;
            const initEnd = skipShadowVarInitializer(tokens, initStart, match, failLimit, markAllShadowed);
            if (initEnd < 0) break;
            cur = initEnd;
            const isTopRequire = delimDepth === 0 && initEnd >= initStart + 4 &&
              tokens[initStart].value === 'require' &&
              tokens[initStart + 1].value === '(' &&
              tokens[initStart + 2].type === 'str' &&
              tokens[initStart + 3].value === ')';
            const isPlainRequire = isTopRequire && initEnd === initStart + 4;
            const isStrictRequire = isTopRequire && initEnd === initStart + 6 &&
              tokens[initStart + 4].value === '.' && tokens[initStart + 5].value === 'strict';
            if (isPlainRequire || isStrictRequire) {
              const spec = tokens[initStart + 2].str || '';
              if (tokens[patStart].type === 'id') {
                const local = tokens[patStart].value;
                const isAllowed = isStrictRequire
                  ? (jsAssertPkg.test(spec) && local === 'assert')
                  : ((jsAssertPkg.test(spec) && local === 'assert') || (spec === 'node:test' && local === 'test'));
                recordShadowed(local, isAllowed);
              } else if (isPlainRequire && tokens[patStart].value === '{') {
                recordRequireDestructure(patStart, spec);
              } else {
                for (const n of names) recordShadowed(n, false);
              }
            } else {
              for (const n of names) recordShadowed(n, false);
            }
          } else {
            for (const n of names) recordShadowed(n, false);
          }
          if (cur < len && tokens[cur].value === ',') {
            cur++;
            if (cur >= len) {
              markAllShadowed();
              break;
            }
            continue;
          }
          break;
        }
        continue;
      }
    }

    // `function` declarations and expressions.
    if (v === 'function' && !isObjectKeyPosition(tokens, i)) {
      let cur = i + 1;
      if (cur < len && tokens[cur].value === '*') cur++;
      if (cur < len && tokens[cur].type === 'id') {
        recordShadowed(tokens[cur].value, false);
        cur++;
      }
      if (cur < len && tokens[cur].value === '<') {
        const ca = matchGenericAngle(tokens, cur, failLimit, true);
        if (ca < 0) {
          markAllShadowed();
          continue;
        }
        markTypeSpan(cur, ca + 1);
        cur = ca + 1;
      }
      if (cur >= len || tokens[cur].value !== '(' || match[cur] < 0) {
        markAllShadowed();
        continue;
      }
      collectShadowParamNames(tokens, cur, match, recordShadowed, markTypeSpan, failLimit, markAllShadowed);
      cur = match[cur] + 1;
      if (cur < len && tokens[cur].value === ':') {
        const typeEnd = skipShadowTsType(
          tokens,
          cur + 1,
          match,
          tsStopBraceSemi,
          false,
          failLimit,
          markAllShadowed,
          false,
        );
        if (typeEnd > cur + 1) markTypeSpan(cur + 1, typeEnd);
      }
      continue;
    }

    // `class` declarations and expressions.
    if (v === 'class' && !isObjectKeyPosition(tokens, i)) {
      pendingClassDepth = delimDepth;
      if (i + 1 < len && tokens[i + 1].type === 'id' &&
        tokens[i + 1].value !== 'extends' && tokens[i + 1].value !== 'implements') {
        recordShadowed(tokens[i + 1].value, false);
      }
      continue;
    }

    // `enum` declarations.
    if (v === 'enum' && !isObjectKeyPosition(tokens, i)) {
      if (i + 1 < len && tokens[i + 1].type === 'id') {
        recordShadowed(tokens[i + 1].value, false);
      }
      continue;
    }

    // `catch (binding)` bindings.
    if (v === 'catch' && !isObjectKeyPosition(tokens, i) && i + 1 < len &&
      tokens[i + 1].value === '(') {
      if (match[i + 1] < 0) {
        markAllShadowed();
      } else {
        collectShadowParamNames(tokens, i + 1, match, recordShadowed, markTypeSpan, failLimit, markAllShadowed);
      }
      continue;
    }

    // Arrow function parameters: `(...) =>`, `(...): ReturnType =>`, and `id =>`.
    if (v === '=>') {
      const foundReturnParen = skipShadowArrowReturnParen(tokens, i, match, markAllShadowed);
      if (foundReturnParen >= 0) {
        collectShadowParamNames(
          tokens,
          foundReturnParen,
          match,
          recordShadowed,
          markTypeSpan,
          failLimit,
          markAllShadowed,
        );
      } else if (foundReturnParen === -1 && i > 0 && tokens[i - 1].type === 'id') {
        recordShadowed(tokens[i - 1].value, false);
      }
      continue;
    }

    // Class / object literal methods and setters (`m(x) {}`, `set x(v) {}`, `[sym](x) {}`).
    if ((enclosing === 'class' || enclosing === 'obj') && !isObjectKeyPosition(tokens, i) &&
      ((tok.type === 'id' && !jsControlHeaderKeywords.has(v)) || v === ']')) {
      const isMethodPrev = (prevTokVal, idx) => prevTokVal === '{' || prevTokVal === '}' ||
        prevTokVal === ',' || prevTokVal === ';' || prevTokVal === 'async' || prevTokVal === '*' ||
        prevTokVal === 'get' || prevTokVal === 'set' || prevTokVal === 'static' ||
        jsParamModifiers.has(prevTokVal) ||
        (enclosing === 'class' && idx > 0 && tokens[idx].line > tokens[idx - 1].line);
      let isMethodName = false;
      if (v === ']') {
        if (match[i] < 0) {
          markAllShadowed();
          continue;
        }
        const openIdx = match[i];
        const openPrev = openIdx > 0 ? tokens[openIdx - 1].value : '';
        isMethodName = isMethodPrev(openPrev, openIdx);
      } else {
        isMethodName = isMethodPrev(prev, i);
      }
      if (isMethodName) {
        let cur = i + 1;
        if (cur < len && tokens[cur].value === '<') {
          const ca = matchGenericAngle(tokens, cur, failLimit, true);
          if (ca < 0) {
            markAllShadowed();
            continue;
          }
          markTypeSpan(cur, ca + 1);
          cur = ca + 1;
        }
        if (cur < len && tokens[cur].value === '(') {
          if (match[cur] < 0) {
            markAllShadowed();
            continue;
          }
          let after = match[cur] + 1;
          if (after < len && tokens[after].value === ':') {
            const typeEnd = skipShadowTsType(
              tokens,
              after + 1,
              match,
              tsStopBraceSemi,
              false,
              failLimit,
              markAllShadowed,
              false,
            );
            if (typeEnd < 0) continue;
            if (typeEnd > after + 1) {
              markTypeSpan(after + 1, typeEnd);
              after = typeEnd;
            }
          }
          if (after >= 0 && after < len && tokens[after].value === '{') {
            collectShadowParamNames(tokens, cur, match, recordShadowed, markTypeSpan, failLimit, markAllShadowed);
          }
        }
      }
    }
  }

  return shadowed;
}

function isObjectKeyPosition(tokens, idx) {
  const prev = idx > 0 ? tokens[idx - 1].value : '';
  const next = idx + 1 < tokens.length ? tokens[idx + 1].value : '';
  return (prev === '{' || prev === ',') && next === ':';
}

// Skip balanced `<...>` generic type arguments at `start` if closed by `>` within type syntax.
// Amortized O(n) via per-token failure memoization on `failedLimitRef`.
function matchGenericAngle(tokens, start, failedLimitRef, allowDefaultEq = false) {
  if (start >= tokens.length || tokens[start].value !== '<') return -1;
  const cacheKey = allowDefaultEq ? 'failedDecl' : 'failed';
  if (failedLimitRef) {
    if (failedLimitRef.tokens !== tokens) {
      failedLimitRef.tokens = tokens;
      failedLimitRef.failed = null;
      failedLimitRef.failedDecl = null;
    }
    if (failedLimitRef[cacheKey] && failedLimitRef[cacheKey][start]) return -1;
  }
  const openStack = [];
  let parenDepth = 0;
  const markFailed = () => {
    if (!failedLimitRef) return -1;
    if (!failedLimitRef[cacheKey]) failedLimitRef[cacheKey] = new Uint8Array(tokens.length);
    for (let k = 0; k < openStack.length; k++) failedLimitRef[cacheKey][openStack[k]] = 1;
    return -1;
  };
  for (let i = start; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === '=' && !(allowDefaultEq && parenDepth === 0)) return markFailed();
    if (v === '(' || v === '[' || v === '{') {
      if (parenDepth === 0 && v === '(' && i > start && tokens[i - 1].type === 'id' &&
        !jsGenericParenAllowedPrev.has(tokens[i - 1].value)) {
        return markFailed();
      }
      parenDepth++;
      continue;
    }
    if (v === ')' || v === ']' || v === '}') {
      if (parenDepth === 0) return markFailed();
      parenDepth--;
      continue;
    }
    if (parenDepth > 0) {
      if (jsGenericNestedAbortKeywords.has(v)) {
        const nextVal = i + 1 < tokens.length ? tokens[i + 1].value : '';
        if (nextVal !== ':' && nextVal !== '?') return markFailed();
      }
      continue;
    }
    if (v === ';') return markFailed();
    if (i > start && tokens[i].line !== undefined && tokens[i].line > tokens[i - 1].line &&
      !jsGenericLineContPrev.has(tokens[i - 1].value) && !jsGenericLineContNext.has(v)) {
      return markFailed();
    }
    if (v === '<') {
      openStack.push(i);
    } else if (v === '>') {
      openStack.pop();
      if (openStack.length === 0) return i;
    } else if (v === '>>') {
      if (openStack.length < 2) return markFailed();
      openStack.length -= 2;
      if (openStack.length === 0) return i;
    } else if (v === '>>>') {
      if (openStack.length < 3) return markFailed();
      openStack.length -= 3;
      if (openStack.length === 0) return i;
    } else if (v === '&&' || v === '||' || v === '==' || v === '!=' || v === '===' || v === '!==' ||
      v === '+' || v === '-' || v === '*' || v === '/' || jsGenericAbortKeywords.has(v)) {
      return markFailed();
    }
  }
  return markFailed();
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
function skipTsType(tokens, start, match, stopTokens, stopAtArrow, failLimit) {
  const allowLessThanOp = stopTokens === tsStopSuffix;
  const limitRef = failLimit || { value: -1 };
  let i = start;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (v === ';') {
      if (stopTokens.has(';')) break;
      return -1;
    }
    if (stopTokens.has(v)) break;
    if (stopAtArrow && v === '=>') break;
    if (v === '(' || v === '[' || v === '{') {
      const close = match[i];
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (v === ')' || v === ']' || v === '}') break;
    if (v === '<') {
      if (allowLessThanOp && i > start && jsPrimitiveTypeKeywords.has(tokens[i - 1].value)) {
        break;
      }
      const ca = matchGenericAngle(tokens, i, limitRef);
      if (ca >= 0) {
        i = ca + 1;
        continue;
      }
      if (allowLessThanOp) break;
      return -1;
    }
    if (v === '>' || v === '>>' || v === '>>>') break;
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
// mutates state via ANY member write/update/delete or calls ANY non-allowlisted member method,
// tagged template, member constructor, for-in/of target, or extracted/non-function binding.
function checkJsSharedStateAndMutations(tokInfo, topCallable, topNonCallable, shadowedRoots = emptySet) {
  const { tokens, match, assignCount, hasUpdate, hasCallOrMember } = tokInfo;
  if (!tokens.length) return OK;

  // Fast O(T) zero-allocation path for simple non-function declarations (e.g. `const v_0 = 0 + 1;`).
  if (!hasCallOrMember && !hasUpdate && assignCount === 1 && tokens.length >= 3 &&
    (tokens[0].value === 'const' || tokens[0].value === 'let' || tokens[0].value === 'var') &&
    tokens[1].type === 'id' && tokens[2].value === '=') {
    topCallable.delete(tokens[1].value);
    topNonCallable.add(tokens[1].value);
    return OK;
  }

  const safeAssignIndices = new Set();
  const nonCallParenIndices = new Set();
  const scopePushAtBrace = new Map();
  const arrowExprParams = new Map();
  const genericOpenForClose = new Map();
  const failLimit = { value: -1 };

  // Recognize top-level `[export] [declare] [const] enum Name { ... }` so member `=` separators
  // are marked as declaration `=` while Pass 2 still validates every initializer expression.
  let enumIdx = 0;
  if (tokens[enumIdx]?.value === 'export') enumIdx++;
  if (tokens[enumIdx]?.value === 'declare') enumIdx++;
  if (tokens[enumIdx]?.value === 'const' && tokens[enumIdx + 1]?.value === 'enum') enumIdx++;
  if (tokens[enumIdx]?.value === 'enum' && enumIdx + 2 < tokens.length &&
    tokens[enumIdx + 1].type === 'id' && tokens[enumIdx + 2].value === '{' &&
    match && match[enumIdx + 2] >= 0) {
    const open = enumIdx + 2;
    const close = match[open];
    let k = open + 1;
    while (k < close) {
      if (tokens[k].value === ',') {
        k++;
        continue;
      }
      if (tokens[k].type === 'id') {
        k++;
        if (k < close && tokens[k].value === '=') {
          safeAssignIndices.add(k);
          k++;
          let d = 0;
          while (k < close) {
            const tv = tokens[k].value;
            if (tv === '(' || tv === '[' || tv === '{') d++;
            else if (tv === ')' || tv === ']' || tv === '}') {
              if (d === 0) break;
              d--;
            } else if (d === 0 && tv === ',') break;
            k++;
          }
        }
      } else {
        break;
      }
      if (k < close && tokens[k].value === ',') k++;
      else break;
    }
  }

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

  const scopeStack = [{
    callable: topCallable,
    nonCallable: topNonCallable,
    localMutables: new Set(),
    inFn: false,
    isBrace: false,
    exprAtDepth: -1,
  }];
  const recvMemo = new Map();
  let delimDepth = 0;

  const isNonCallable = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].nonCallable.has(name)) return true;
      if (scopeStack[s].callable.has(name)) return false;
    }
    return false;
  };

  const isDeclaredInScope = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].nonCallable.has(name) || scopeStack[s].callable.has(name)) return true;
    }
    return false;
  };

  const isLocalMutableInFnScope = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].localMutables.has(name)) return scopeStack[s].inFn;
      if (scopeStack[s].nonCallable.has(name) || scopeStack[s].callable.has(name)) return false;
    }
    return false;
  };

  const markNonCallable = name => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].callable.has(name) || scopeStack[s].nonCallable.has(name)) {
        scopeStack[s].callable.delete(name);
        scopeStack[s].nonCallable.add(name);
        return;
      }
    }
  };

  // True iff `[start, end)` is strictly a function expression or arrow function spanning the entire span.
  const isSpanPureFunction = (start, end) => {
    if (start >= end) return false;
    let cur = start;
    if (tokens[cur].value === 'async') cur++;
    if (cur < end && tokens[cur].value === 'function') {
      cur++;
      if (cur < end && tokens[cur].value === '*') cur++;
      if (cur < end && tokens[cur].type === 'id') cur++;
      if (cur < end && tokens[cur].value === '<') {
        const ca = matchGenericAngle(tokens, cur, failLimit);
        if (ca < 0 || ca + 1 >= end) return false;
        cur = ca + 1;
      }
      if (cur >= end || tokens[cur].value !== '(' || !match || match[cur] < 0 || match[cur] >= end) return false;
      cur = match[cur] + 1;
      if (cur < end && tokens[cur].value === ':') {
        cur = skipTsType(tokens, cur + 1, match, tsStopBraceSemi, false);
        if (cur < 0 || cur >= end) return false;
      }
      return tokens[cur].value === '{' && match[cur] === end - 1;
    }
    if (cur < end && tokens[cur].value === '<') {
      const ca = matchGenericAngle(tokens, cur, failLimit);
      if (ca >= 0 && ca + 1 < end) cur = ca + 1;
    }
    let arrowIdx = -1;
    if (cur < end && tokens[cur].type === 'id' && cur + 1 < end && tokens[cur + 1].value === '=>') {
      arrowIdx = cur + 1;
    } else if (cur < end && tokens[cur].value === '(' && match && match[cur] >= 0 && match[cur] < end) {
      let after = match[cur] + 1;
      if (after < end && tokens[after].value === ':') {
        after = skipTsType(tokens, after + 1, match, tsStopArrow, true);
      }
      if (after >= 0 && after < end && tokens[after].value === '=>') arrowIdx = after;
    }
    if (arrowIdx < 0 || arrowIdx + 1 >= end) return false;
    if (tokens[arrowIdx + 1].value === '{') {
      return Boolean(match && match[arrowIdx + 1] === end - 1);
    }
    return true;
  };

  // Strictly O(1) amortized (memoized per token index) deny-by-default receiver classifier.
  // NO fresh-local receiver exemption: only the tiny pure static/assertion/runner allowlist is recognized.
  const classifyReceiver = idx => {
    if (idx < 0 || idx >= tokens.length) return { kind: 'disallowed' };
    if (recvMemo.has(idx)) return recvMemo.get(idx);
    let res = { kind: 'disallowed' };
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
            res = (name === 'expect' && !shadowedRoots.has('expect')) ? { kind: 'expect_chain' } : { kind: 'disallowed' };
          } else if (prevBefore === '.') {
            const parent = classifyReceiver(before - 2);
            if (parent.kind === 'runner' && name === 'each') res = { kind: 'runner_each' };
            else res = { kind: 'disallowed' };
          }
        }
      }
    } else if (tok.type === 'id') {
      const name = tok.value;
      const prev = idx > 0 ? tokens[idx - 1].value : '';
      if (prev !== '.' && prev !== '?.') {
        if (shadowedRoots.has(name)) res = { kind: 'disallowed' };
        else if (name === 'expect') res = { kind: 'expect' };
        else if (name === 'assert') res = { kind: 'assert' };
        else if (name === 'test' || name === 'it' || name === 'describe' || name === 'suite' ||
          (name === 'context' && !isDeclaredInScope(name))) res = { kind: 'runner' };
        else if (jsSafeBuiltinStaticMethods.has(name)) res = { kind: 'builtin_static', name };
        else res = { kind: 'disallowed' };
      } else if (prev === '.') {
        const parent = classifyReceiver(idx - 2);
        if (parent.kind === 'expect' && name === 'not') res = { kind: 'expect_not' };
        else if (parent.kind === 'expect_chain' && jsExpectChainModifiers.has(name)) res = { kind: 'expect_chain' };
        else if (parent.kind === 'assert' && name === 'strict') res = { kind: 'assert' };
        else res = { kind: 'disallowed' };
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

  // Pass 2: walk every token enforcing unconditional member-write rejection and deny-by-default member calls.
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
        callable: new Set(),
        nonCallable: new Set(pushInfo ? pushInfo.params : []),
        localMutables: new Set(),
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
                  ((recv.kind === 'expect' || recv.kind === 'expect_not') && pv !== 'not' && jsExpectAllowedProps.has(pv)) ||
                  (recv.kind === 'expect_chain' && !jsExpectChainModifiers.has(pv)) ||
                  (recv.kind === 'assert' && jsAssertAllowedMethods.has(pv)) ||
                  (recv.kind === 'runner' && jsRunnerAllowedProps.has(pv)) ||
                  (recv.kind === 'builtin_static' && Boolean(jsSafeBuiltinStaticMethods.get(recv.name)?.has(pv)));
                if (!allowedMemberCall) {
                  return { ok: false, reason: 'disallowed member call: .' + pv };
                }
              } else {
                if (shadowedRoots.has(pv)) {
                  return { ok: false, reason: 'call on shadowed allowlist root: ' + pv };
                }
                if (pv !== 'expect' && pv !== 'assert' && pv !== 'test' && pv !== 'it' &&
                  pv !== 'describe' && pv !== 'suite' && pv !== 'context') {
                  if (jsBannedCallRoots.has(pv)) {
                    return { ok: false, reason: 'disallowed call root: ' + pv };
                  }
                  if (isNonCallable(pv)) {
                    return { ok: false, reason: 'call on non-function or extracted binding: ' + pv };
                  }
                } else if (pv === 'context' && isNonCallable(pv)) {
                  return { ok: false, reason: 'call on non-function or extracted binding: ' + pv };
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
      scopeStack.push({
        callable: new Set(),
        nonCallable: new Set(arrowExprParams.get(i)),
        localMutables: new Set(),
        inFn: true,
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
            !shadowedRoots.has('String') &&
            (i === 3 || (tokens[i - 4].value !== '.' && tokens[i - 4].value !== '?.'));
          if (!isStringRaw) {
            return { ok: false, reason: 'disallowed tagged template invocation' };
          }
        }
      }
      continue;
    }

    // `new` constructor validation: reject `new x.y(...)`, `new (x)(...)`, `new x[k](...)`, non-callable/banned roots.
    if (!afterDot && v === 'new' && !isObjectKeyPosition(tokens, i)) {
      if (i + 1 >= tokens.length || tokens[i + 1].type !== 'id') {
        return { ok: false, reason: 'dynamic constructor expression not allowed' };
      }
      const ctorName = tokens[i + 1].value;
      if (jsBannedCallRoots.has(ctorName) || isNonCallable(ctorName) || shadowedRoots.has(ctorName)) {
        return { ok: false, reason: 'disallowed or non-function constructor: ' + ctorName };
      }
      const afterCtor = i + 2 < tokens.length ? tokens[i + 2].value : '';
      if (afterCtor === '.' || afterCtor === '?.' || afterCtor === '[') {
        return { ok: false, reason: 'member constructor invocation not allowed: new ' + ctorName + afterCtor };
      }
      continue;
    }

    // `for (... in/of ...)` header validation: reject member/non-local targets and mark loop vars non-callable.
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
        if (firstTok === 'const' || firstTok === 'let' || firstTok === 'var') {
          const names = [];
          const pat = extractBindingPattern(tokens, open + 2, match, 0, safeAssignIndices, names);
          if (!pat.ok) return { ok: false, reason: 'unsupported for-in/of binding pattern' };
          const curScope = scopeStack[scopeStack.length - 1];
          for (const n of names) {
            curScope.callable.delete(n);
            curScope.nonCallable.add(n);
            if (firstTok !== 'const') curScope.localMutables.add(n);
          }
          const declIdx = open + 1;
          safeAssignIndices.add(-declIdx - 1);
        } else {
          // Reject any member target like `for (rows.length of [0])` or outer/non-local target.
          if (inOfIdx !== open + 2 || tokens[open + 1].type !== 'id' || !isLocalMutableInFnScope(tokens[open + 1].value)) {
            return { ok: false, reason: 'disallowed for-in/of target' };
          }
          markNonCallable(tokens[open + 1].value);
        }
      }
      continue;
    }

    // `const` / `let` / `var` declarations (excluding `const enum`).
    if (!afterDot && (v === 'const' || v === 'let' || v === 'var')) {
      if (v === 'const' && i + 1 < tokens.length && tokens[i + 1].value === 'enum') continue;
      const skipDecl = safeAssignIndices.has(-i - 1);
      const isMutable = v === 'let' || v === 'var';
      let cur = i + 1;
      const curScope = scopeStack[scopeStack.length - 1];
      while (cur < tokens.length) {
        const isDestructured = tokens[cur]?.value === '{' || tokens[cur]?.value === '[';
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
          const isPureFn = !isDestructured && initStart >= 0 && isSpanPureFunction(initStart, initEnd);
          for (const n of names) {
            if (isPureFn) {
              curScope.nonCallable.delete(n);
              curScope.callable.add(n);
            } else {
              curScope.callable.delete(n);
              curScope.nonCallable.add(n);
            }
            if (isMutable) curScope.localMutables.add(n);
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

    // Local function declarations: register name in current scope as callable (its body is walked in full).
    if (!afterDot && v === 'function') {
      let nameIdx = i + 1;
      if (nameIdx < tokens.length && tokens[nameIdx].value === '*') nameIdx++;
      if (nameIdx < tokens.length && tokens[nameIdx].type === 'id') {
        const fnName = tokens[nameIdx].value;
        const curScope = scopeStack[scopeStack.length - 1];
        curScope.nonCallable.delete(fnName);
        curScope.callable.add(fnName);
      }
      continue;
    }

    // Assignments (excluding declaration initializers and default parameter `=`).
    // UNCONDITIONAL: ANY member write (`x.y = ...`, `x[k] = ...`, compound `+=`, etc.) is CRITICAL regardless of receiver.
    if (jsAssignOps.has(v)) {
      if (safeAssignIndices.has(i)) continue;
      const lhs = i - 1;
      if (lhs < 0) return { ok: false, reason: 'unexpected assignment operator' };
      const lhsTok = tokens[lhs];
      if (lhsTok.value === ']' || (lhsTok.type === 'id' && lhs > 0 &&
        (tokens[lhs - 1].value === '.' || tokens[lhs - 1].value === '?.'))) {
        return { ok: false, reason: 'member write/assignment not allowed' };
      }
      if (lhsTok.value === '}' || lhsTok.value === ')') {
        return { ok: false, reason: 'destructuring or parenthesized assignment not allowed' };
      }
      if (lhsTok.type !== 'id') {
        return { ok: false, reason: 'unsupported assignment target' };
      }
      const rootName = lhsTok.value;
      if (!isLocalMutableInFnScope(rootName)) {
        return { ok: false, reason: 'assignment to shared, const, or outer binding: ' + rootName };
      }
      // If a bare local mutable is reassigned to a non-function expression, mark it non-callable.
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
      if (v !== '=' || !isSpanPureFunction(i + 1, rhsEnd)) markNonCallable(rootName);
      continue;
    }

    // Update operators (`++` / `--`).
    // UNCONDITIONAL: ANY update on a member expression (`x.y++`, `++x.y`, `x[k]--`, `--x[k]`) is CRITICAL.
    if (v === '++' || v === '--') {
      const isPostfix = i > 0 && (tokens[i - 1].type === 'id' || tokens[i - 1].value === ']' || tokens[i - 1].value === ')');
      if (isPostfix) {
        if (tokens[i - 1].value === ']' || (tokens[i - 1].type === 'id' && i > 1 &&
          (tokens[i - 2].value === '.' || tokens[i - 2].value === '?.'))) {
          return { ok: false, reason: 'member update operator not allowed' };
        }
        if (tokens[i - 1].type !== 'id' || !isLocalMutableInFnScope(tokens[i - 1].value)) {
          return { ok: false, reason: 'update operator on shared, const, or outer binding' };
        }
      } else {
        if (i + 1 >= tokens.length || tokens[i + 1].type !== 'id') {
          return { ok: false, reason: 'member or unsupported prefix update operator not allowed' };
        }
        const afterTarget = i + 2 < tokens.length ? tokens[i + 2].value : '';
        if (afterTarget === '.' || afterTarget === '?.' || afterTarget === '[' || afterTarget === '(' || afterTarget === '!') {
          return { ok: false, reason: 'member update operator not allowed' };
        }
        if (!isLocalMutableInFnScope(tokens[i + 1].value)) {
          return { ok: false, reason: 'update operator on shared, const, or outer binding' };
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
    const next = skipTsType(tokens, state.pos, match, tsStopSuffix, false, state.failLimit);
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
      if (rootIdent && jsBannedCallRoots.has(rootIdent)) {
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

const jsConstEnumBinaryOps = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
const jsConstEnumUnaryOps = new Set(['+', '-', '~']);

function parseConstEnumExpr(state, depth) {
  if (depth > 64) return { ok: false, reason: 'enum initializer nesting too deep' };
  const first = parseConstEnumUnary(state, depth + 1);
  if (!first.ok) return first;
  while (state.pos < state.end && jsConstEnumBinaryOps.has(state.tokens[state.pos].value)) {
    state.pos++;
    const right = parseConstEnumUnary(state, depth + 1);
    if (!right.ok) return right;
  }
  return OK;
}

function parseConstEnumUnary(state, depth) {
  if (depth > 64) return { ok: false, reason: 'enum initializer nesting too deep' };
  while (state.pos < state.end && jsConstEnumUnaryOps.has(state.tokens[state.pos].value)) {
    state.pos++;
  }
  return parseConstEnumPrimary(state, depth + 1);
}

function parseConstEnumPrimary(state, depth) {
  if (depth > 64 || state.pos >= state.end) {
    return { ok: false, reason: 'missing constant literal in enum initializer' };
  }
  const tok = state.tokens[state.pos];
  if (tok.type === 'num' || (tok.type === 'id' && tok.value === 'STR')) {
    state.pos++;
    return OK;
  }
  if (tok.value === '(') {
    const close = state.match ? state.match[state.pos] : -1;
    if (close < 0 || close >= state.end) {
      return { ok: false, reason: 'unbalanced parentheses in enum initializer' };
    }
    state.pos++;
    const savedEnd = state.end;
    state.end = close;
    const inner = parseConstEnumExpr(state, depth + 1);
    state.end = savedEnd;
    if (!inner.ok) return inner;
    if (state.pos !== close) {
      return { ok: false, reason: 'non-constant token in enum initializer' };
    }
    state.pos = close + 1;
    return OK;
  }
  return { ok: false, reason: 'non-constant enum initializer: ' + tok.value };
}

function isStrictConstEnumInitializer(tokens, start, end, match) {
  if (start >= end) return { ok: false, reason: 'empty enum initializer' };
  const state = { pos: start, end, tokens, match };
  const res = parseConstEnumExpr(state, 0);
  if (!res.ok) return res;
  if (state.pos !== state.end) {
    return { ok: false, reason: 'non-constant trailing token in enum initializer: ' + tokens[state.pos].value };
  }
  return OK;
}

function validateJsEnumDecl(tokens, enumIdx, last, match, beforeIdentifiers, addedBindings) {
  if (enumIdx + 1 >= last || tokens[enumIdx + 1].type !== 'id') {
    return { ok: false, reason: 'invalid enum declaration' };
  }
  const nameCheck = checkBindingAllowed(tokens[enumIdx + 1].value, beforeIdentifiers, addedBindings);
  if (!nameCheck.ok) return nameCheck;
  const open = enumIdx + 2;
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
      const initRes = isStrictConstEnumInitializer(tokens, initStart, initEnd, match);
      if (!initRes.ok) return initRes;
      cur = initEnd;
    }
    if (cur < close) {
      if (tokens[cur].value !== ',') return { ok: false, reason: 'unexpected token in enum body' };
      cur++;
    }
  }
  return OK;
}

// Validate a local declaration statement (`const`/`let`/`var`/`function`/`type`/`interface`/`enum`/`declare`).
function validateJsLocalDecl(tokens, match, beforeIdentifiers, addedBindings) {
  if (!tokens.length) return { ok: false, reason: 'empty declaration' };
  const last = tokens[tokens.length - 1].value === ';' ? tokens.length - 1 : tokens.length;
  const first = tokens[0].value;

  if (first === 'const' && tokens[1]?.value === 'enum') {
    return validateJsEnumDecl(tokens, 1, last, match, beforeIdentifiers, addedBindings);
  }

  if (first === 'export' || first === 'type' || first === 'interface' || first === 'enum') {
    let idx = first === 'export' ? 1 : 0;
    if (tokens[idx]?.value === 'const' && tokens[idx + 1]?.value === 'enum') {
      return validateJsEnumDecl(tokens, idx + 1, last, match, beforeIdentifiers, addedBindings);
    }
    const kind = tokens[idx]?.value;
    if (kind === 'type' || kind === 'interface') return { ok: true };
    if (kind === 'enum') {
      return validateJsEnumDecl(tokens, idx, last, match, beforeIdentifiers, addedBindings);
    }
    return { ok: false, reason: 'unsupported type/enum declaration' };
  }

  if (first === 'declare') {
    const kind = tokens[1]?.value;
    if (kind === 'class') return { ok: false, reason: 'class declaration in added hunk' };
    if (kind === 'type' || kind === 'interface') return { ok: true };
    if (kind === 'enum') {
      return validateJsEnumDecl(tokens, 1, last, match, beforeIdentifiers, addedBindings);
    }
    if (kind === 'const' && tokens[2]?.value === 'enum') {
      return validateJsEnumDecl(tokens, 2, last, match, beforeIdentifiers, addedBindings);
    }
    if (['const', 'let', 'var', 'function'].includes(kind) && tokens[2]?.type === 'id') {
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

const allowTestCallHead = /^(?:test|it|describe|suite|context)(?:\s*\.\s*each(?:\s*<[^>\n]{0,80}>)?\s*\([^)]*\))?\s*\(/;
const allowAssertionHead = /^(?:await\s+)?(?:expect|assert(?:\s*\.\s*(?:strict\s*\.\s*)?[A-Za-z_$][\w$]*)?)\s*\(/;
const allowLocalDeclHead = /^(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\b|[{[])|(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*[<(]|(?:export\s+)?(?:type|interface|(?:const\s+)?enum)\s+[A-Za-z_$][\w$]*\b|declare\s+(?:const\s+enum|(?:const|let|var|type|interface|function|enum))\s+[A-Za-z_$][\w$]*\b)/;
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
  topCallable = new Set(),
  topNonCallable = new Set(),
  options = {},
) {
  const isNewFile = Boolean(options.isNewFile);
  const scanOpts = options.scanOpts !== undefined ? options.scanOpts : Boolean(options.isJsx);
  const shadowedRoots = options.shadowedRoots || emptySet;
  const raw = typeof hunk.raw === 'string' ? hunk.raw : hunk.lines.join('\n');
  const scanned = scanJsBlock(raw, true, scanOpts);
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
    const isTsTypeOnlyDecl = /^(?:(?:export\s+)?(?:type|interface)\b|declare\s+(?:const(?!\s+enum\b)|let|var|type|interface|function)\b)/.test(clean);
    if (!isTsTypeOnlyDecl) {
      const mutCheck = checkJsSharedStateAndMutations(tokInfo, topCallable, topNonCallable, shadowedRoots);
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

function validateAddedJsTestFile(text, scanOpts = false) {
  const shadowedRoots = collectJsShadowedAllowlistRoots(text ?? '', scanOpts);
  return validateJsHunk(
    { raw: text ?? '', lines: [], prevLine: '', nextLine: '', beforeIndex: 0 },
    new Set(),
    new Set(),
    new Set(),
    new Set(),
    new Set(),
    { isNewFile: true, shadowedRoots, scanOpts },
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

// Single-pass O(n) check whether `pytest` is shadowed/bound by any non-canonical binding in a Python file.
function isPytestShadowed(text) {
  if (typeof text !== 'string' || !text.includes('pytest')) return false;
  const tokens = [];
  const len = text.length;
  let delimDepth = 0;
  for (let i = 0; i < len;) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      i += text[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (ch === '\n') {
      if (delimDepth === 0) tokens.push({ type: 'nl', value: '\n' });
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < len && text[i] !== '\n') i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (text[i + 1] === ch && text[i + 2] === ch) {
        const delim = ch + ch + ch;
        i += 3;
        while (i < len) {
          if (text[i] === '\\') i += 2;
          else if (text.startsWith(delim, i)) {
            i += 3;
            break;
          } else i++;
        }
      } else {
        i++;
        while (i < len && text[i] !== '\n') {
          if (text[i] === '\\') i += 2;
          else if (text[i] === ch) {
            i++;
            break;
          } else i++;
        }
      }
      tokens.push({ type: 'str', value: 'STR' });
      continue;
    }
    const c = text.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      let j = i + 1;
      while (j < len) {
        const cc = text.charCodeAt(j);
        if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95) j++;
        else break;
      }
      const word = text.slice(i, j);
      if ((word === 'f' || word === 'r' || word === 'b' || word === 'u' ||
        word === 'F' || word === 'R' || word === 'B' || word === 'U' ||
        word === 'rf' || word === 'fr' || word === 'rb' || word === 'br') &&
        (text[j] === "'" || text[j] === '"')) {
        i = j;
        continue;
      }
      tokens.push({ type: 'id', value: word });
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      delimDepth++;
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (delimDepth > 0) delimDepth--;
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    const next = i + 1 < len ? text[i + 1] : '';
    if ((ch === ':' || ch === '=' || ch === '!' || ch === '<' || ch === '>' ||
      ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' ||
      ch === '@' || ch === '&' || ch === '|' || ch === '^') && next === '=') {
      tokens.push({ type: 'op', value: ch + '=' });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punc', value: ch });
    i++;
  }
  const match = buildDelimMapLenient(tokens);

  const checkStmt = (start, end) => {
    while (start < end && tokens[start].value === ';') start++;
    while (end > start && tokens[end - 1].value === ';') end--;
    if (start >= end) return false;

    // Walrus `pytest := ...`, `lambda ... pytest ...:`, or `for ... pytest ... in ...` anywhere in statement.
    for (let i = start; i < end; i++) {
      const prev = i > start ? tokens[i - 1].value : '';
      if (tokens[i].value === 'pytest' && prev !== '.' && i + 1 < end && tokens[i + 1].value === ':=') {
        return true;
      }
      if (tokens[i].value === 'for' && prev !== '.') {
        let k = i + 1;
        let fd = 0;
        while (k < end) {
          const kv = tokens[k].value;
          if (kv === '(' || kv === '[' || kv === '{') fd++;
          else if (kv === ')' || kv === ']' || kv === '}') {
            if (fd === 0) break;
            fd--;
          } else if (fd === 0 && kv === 'in') break;
          else if (kv === 'pytest' && tokens[k - 1].value !== '.') return true;
          k++;
        }
      }
      if (tokens[i].value === 'lambda' && prev !== '.') {
        let k = i + 1;
        while (k < end && tokens[k].value !== ':') {
          if (tokens[k].value === 'pytest' &&
            (k === i + 1 || tokens[k - 1].value === ',' || tokens[k - 1].value === '*' || tokens[k - 1].value === '/')) {
            return true;
          }
          if (tokens[k].value === '=') {
            k++;
            while (k < end && tokens[k].value !== ',' && tokens[k].value !== ':') {
              if ((tokens[k].value === '(' || tokens[k].value === '[' || tokens[k].value === '{') && match[k] >= 0) {
                k = match[k] + 1;
                continue;
              }
              k++;
            }
            continue;
          }
          k++;
        }
      }
    }

    const first = tokens[start].value;
    if (first === 'def' || (first === 'async' && start + 1 < end && tokens[start + 1].value === 'def')) {
      const nameIdx = first === 'async' ? start + 2 : start + 1;
      if (nameIdx < end && tokens[nameIdx].value === 'pytest') return true;
      const openParen = nameIdx + 1;
      if (openParen < end && tokens[openParen].value === '(' && match[openParen] >= 0) {
        const closeParen = match[openParen];
        let p = openParen + 1;
        while (p < closeParen) {
          if (tokens[p].value === ',' || tokens[p].value === '/' || tokens[p].value === '*') {
            p++;
            continue;
          }
          if (tokens[p].value === 'pytest') return true;
          if (tokens[p].type === 'id') p++;
          while (p < closeParen && tokens[p].value !== ',') {
            if ((tokens[p].value === '(' || tokens[p].value === '[' || tokens[p].value === '{') && match[p] >= 0) {
              p = match[p] + 1;
              continue;
            }
            p++;
          }
        }
      }
      return false;
    }
    if (first === 'class' && start + 1 < end && tokens[start + 1].value === 'pytest') return true;
    if (first === 'from') {
      let impIdx = -1;
      for (let k = start + 1; k < end; k++) {
        if (tokens[k].value === 'import') {
          impIdx = k;
          break;
        }
      }
      if (impIdx >= 0) {
        const bound = [];
        for (let k = impIdx + 1; k < end; k++) {
          const kv = tokens[k].value;
          if (kv === '(' || kv === ')' || kv === ',' || kv === '*') continue;
          if (kv === 'as' && k + 1 < end && tokens[k + 1].type === 'id') {
            if (bound.length) bound[bound.length - 1] = tokens[k + 1].value;
            else bound.push(tokens[k + 1].value);
            k++;
            continue;
          }
          if (tokens[k].type === 'id') bound.push(kv);
        }
        if (bound.includes('pytest')) return true;
      }
      return false;
    }
    if (first === 'import') {
      let k = start + 1;
      while (k < end) {
        if (tokens[k].value === ',') {
          k++;
          continue;
        }
        if (tokens[k].type !== 'id') break;
        const modRoot = tokens[k].value;
        let dotted = modRoot;
        k++;
        while (k + 1 < end && tokens[k].value === '.' && tokens[k + 1].type === 'id') {
          dotted += '.' + tokens[k + 1].value;
          k += 2;
        }
        if (k + 1 < end && tokens[k].value === 'as' && tokens[k + 1].type === 'id') {
          const alias = tokens[k + 1].value;
          if (alias === 'pytest' && dotted !== 'pytest') return true;
          k += 2;
        }
      }
      return false;
    }
    if (first === 'for' || (first === 'async' && start + 1 < end && tokens[start + 1].value === 'for')) {
      let k = first === 'async' ? start + 2 : start + 1;
      let d = 0;
      while (k < end) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') d++;
        else if (kv === ')' || kv === ']' || kv === '}') d--;
        else if (d === 0 && kv === 'in') break;
        else if (kv === 'pytest' && (k === start + 1 || tokens[k - 1].value !== '.')) return true;
        k++;
      }
      return false;
    }
    if (first === 'with' || first === 'except' ||
      (first === 'async' && start + 1 < end && tokens[start + 1].value === 'with')) {
      let d = 0;
      for (let k = start + 1; k < end; k++) {
        const kv = tokens[k].value;
        if (kv === '(' || kv === '[' || kv === '{') d++;
        else if (kv === ')' || kv === ']' || kv === '}') d--;
        else if (d === 0 && kv === ':') break;
        else if (d === 0 && kv === 'as') {
          let t = k + 1;
          while (t < end && tokens[t].value !== ',' && tokens[t].value !== ':') {
            if (tokens[t].value === 'pytest' && tokens[t - 1].value !== '.') return true;
            t++;
          }
        }
      }
      return false;
    }

    // Plain / annotated assignment `pytest = ...`, `a, pytest = ...`, `pytest: T = ...`.
    let d = 0;
    let segStart = start;
    for (let i = start; i < end; i++) {
      const v = tokens[i].value;
      if (v === '(' || v === '[' || v === '{') d++;
      else if (v === ')' || v === ']' || v === '}') d--;
      else if (d === 0 && v === '=') {
        let lhsEnd = i;
        let ld = 0;
        for (let k = segStart; k < i; k++) {
          const kv = tokens[k].value;
          if (kv === '(' || kv === '[' || kv === '{') ld++;
          else if (kv === ')' || kv === ']' || kv === '}') ld--;
          else if (ld === 0 && kv === ':') {
            lhsEnd = k;
            break;
          }
        }
        let bd = 0;
        for (let k = segStart; k < lhsEnd; k++) {
          const kv = tokens[k].value;
          if (kv === '[') {
            bd++;
            continue;
          }
          if (kv === ']') {
            if (bd > 0) bd--;
            continue;
          }
          if (bd === 0 && kv === 'pytest' && (k === segStart || tokens[k - 1].value !== '.') &&
            (k + 1 >= lhsEnd || (tokens[k + 1].value !== '.' && tokens[k + 1].value !== '['))) {
            return true;
          }
        }
        segStart = i + 1;
      }
    }
    return false;
  };

  let stmtStart = 0;
  let d = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const atEnd = i === tokens.length;
    const tok = atEnd ? null : tokens[i];
    if (!atEnd && (tok.value === '(' || tok.value === '[' || tok.value === '{')) d++;
    else if (!atEnd && (tok.value === ')' || tok.value === ']' || tok.value === '}')) {
      if (d > 0) d--;
    } else if (atEnd || tok.type === 'nl' || (d === 0 && tok.value === ';')) {
      if (checkStmt(stmtStart, i)) return true;
      stmtStart = i + 1;
    }
  }
  return false;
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
// forbids `del`/`global`/`nonlocal`, ANY non-allowlisted attribute/subscript/chained/parenthesized call
// (no fresh-local exemption), calls on tainted bindings, and walrus shadowing.
function checkPyExprRange(tokens, match, start, end, beforeIdentifiers, scopeStack, pytestShadowed = false) {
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
          const isSinglePytest = r === i - 3 && rootName === 'pytest' &&
            !pytestShadowed && pyLookupScope(scopeStack, 'pytest') === null && pySafePytestAttrs.has(pv);
          if (!isSinglePytest) {
            return { ok: false, reason: 'disallowed Python attribute call: ' + rootName + '.' + pv };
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
function checkPyStatementTokens(
  tokens,
  match,
  start,
  end,
  beforeIdentifiers,
  addedPyDefs,
  scopeStack,
  isTopLevel,
  isNewFile = false,
  pytestShadowed = false,
) {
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
      const left = checkPyStatementTokens(tokens, match, start, i, beforeIdentifiers, addedPyDefs, scopeStack, isTopLevel, isNewFile, pytestShadowed);
      if (!left.ok) return left;
      const right = checkPyStatementTokens(tokens, match, i + 1, end, beforeIdentifiers, addedPyDefs, scopeStack, isTopLevel, isNewFile, pytestShadowed);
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
          const defCheck = checkPyExprRange(tokens, match, defStart, p, beforeIdentifiers, scopeStack, pytestShadowed);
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
      const inlineRes = checkPyStatementTokens(tokens, match, colonIdx + 1, end, beforeIdentifiers, addedPyDefs, innerStack, false, isNewFile, pytestShadowed);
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
    const exprCheck = checkPyExprRange(tokens, match, start + 2, end, beforeIdentifiers, scopeStack, pytestShadowed);
    if (!exprCheck.ok) return exprCheck;
    return { ok: true, defParams: null };
  }

  // `from ... import ...` / `import ...`
  if (first === 'from' || first === 'import') {
    const bound = [];
    let isCanonicalPytestImport = false;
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
        let dotted = name;
        k++;
        while (k + 1 < end && tokens[k].value === '.' && tokens[k + 1].type === 'id') {
          dotted += '.' + tokens[k + 1].value;
          k += 2;
        }
        if (k + 1 < end && tokens[k].value === 'as' && tokens[k + 1].type === 'id') {
          name = tokens[k + 1].value;
          k += 2;
        }
        if (name === 'pytest' && dotted === 'pytest') isCanonicalPytestImport = true;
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
      const keepPytest = name === 'pytest' && isCanonicalPytestImport;
      if (isNewFile && isTopLevel) {
        if (!keepPytest) beforeIdentifiers.add(name);
      } else if (!keepPytest) {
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
      const iterCheck = checkPyExprRange(tokens, match, inIdx + 1, headerEnd, beforeIdentifiers, scopeStack, pytestShadowed);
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
      const exprCheck = checkPyExprRange(tokens, match, headStart, headerEnd, beforeIdentifiers, scopeStack, pytestShadowed);
      if (!exprCheck.ok) return exprCheck;
    } else {
      const exprCheck = checkPyExprRange(tokens, match, headStart, headerEnd, beforeIdentifiers, scopeStack, pytestShadowed);
      if (!exprCheck.ok) return exprCheck;
    }
    if (colonIdx >= 0 && colonIdx + 1 < end) {
      const inlineRes = checkPyStatementTokens(tokens, match, colonIdx + 1, end, beforeIdentifiers, addedPyDefs, scopeStack, false, isNewFile, pytestShadowed);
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
    const rhsCheck = checkPyExprRange(tokens, match, rhsStart, end, beforeIdentifiers, scopeStack, pytestShadowed);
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
      const lhsExprCheck = checkPyExprRange(tokens, match, segStart, lhsEnd, beforeIdentifiers, scopeStack, pytestShadowed);
      if (!lhsExprCheck.ok) return lhsExprCheck;

      let hasAttrOrSubscript = false;
      for (let k = segStart; k < lhsEnd; k++) {
        if (tokens[k].value === '.' || tokens[k].value === '[') {
          hasAttrOrSubscript = true;
          break;
        }
      }

      if (op !== '=' || hasAttrOrSubscript) {
        return { ok: false, reason: 'Python attribute, subscript, or augmented assignment not allowed' };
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
  const exprCheck = checkPyExprRange(tokens, match, start, end, beforeIdentifiers, scopeStack, pytestShadowed);
  if (!exprCheck.ok) return exprCheck;
  return { ok: true, defParams: null };
}

function validatePythonLines(
  lines,
  isNewFile,
  beforeIdentifiers = new Set(),
  addedPyDefs = new Set(),
  pyTopTainted = new Set(),
  pytestShadowed = false,
) {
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
      const defCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, true, isNewFile, pytestShadowed);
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
      const stmtCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, false, isNewFile, pytestShadowed);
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
    const topCheck = checkPyStatementTokens(tokens, match, 0, tokens.length, beforeIdentifiers, addedPyDefs, scopeStack, true, isNewFile, pytestShadowed);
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
    const baseCmd = path.posix.basename(cmd);
    const args = activeCmdArgs;
    activeCmd = '';
    activeCmdArgs = [];

    if (cmd.includes('/')) {
      return { ok: false, reason: 'disallowed shell command path containing /: ' + cmd };
    }
    if (baseCmd === 'set') {
      if (isNewFile && isSafeShellStrictSet(args)) return { ok: true };
      return { ok: false, reason: 'disallowed shell command: set' };
    }
    if (baseCmd === 'shopt') {
      return { ok: false, reason: 'disallowed shell command: shopt' };
    }
    if (baseCmd === 'skip') return { ok: false, reason: 'disallowed shell skip command' };

    if (baseCmd === 'true' && args.length > 0) {
      return { ok: false, reason: 'disallowed shell true with arguments' };
    }
    if (baseCmd === 'local') {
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
    if (baseCmd === 'printf' && args.some(a => /^-[a-zA-Z]*v/.test(a.raw) || (a.hasSpecial && a.raw === '$(...)'))) {
      return { ok: false, reason: 'disallowed shell printf -v variable mutation' };
    }
    if (baseCmd === 'sed' && args.some(a => a.raw === '--in-place' || a.raw.startsWith('--in-place=') ||
      /^-[a-zA-Z]*i/.test(a.raw) || (a.hasSpecial && a.raw === '$(...)'))) {
      return { ok: false, reason: 'disallowed shell in-place sed' };
    }
    if ((baseCmd === 'bash' || baseCmd === 'sh' || baseCmd === 'zsh' || baseCmd === 'dash' || baseCmd === 'ksh') &&
      args.some(a => /^-[a-zA-Z]*c/.test(a.raw) || a.raw.includes('/'))) {
      return { ok: false, reason: 'disallowed shell sub-interpreter invocation' };
    }
    if ((baseCmd === 'python' || baseCmd === 'python3') && args.some(a => /^-[a-zA-Z]*c/.test(a.raw))) {
      return { ok: false, reason: 'disallowed python -c invocation in shell addition' };
    }
    if (baseCmd === 'node' && args.some(a => a.raw === '-e' || a.raw === '--eval' || a.raw === '-p' || a.raw === '--print')) {
      return { ok: false, reason: 'disallowed node -e invocation in shell addition' };
    }
    if ((baseCmd === 'perl' || baseCmd === 'ruby' || baseCmd === 'php' || baseCmd === 'lua') &&
      args.some(a => /^-[a-zA-Z]*[ieEr]/.test(a.raw))) {
      return { ok: false, reason: 'disallowed inline interpreter execution in shell addition' };
    }
    if ((baseCmd === 'awk' || baseCmd === 'gawk' || baseCmd === 'mawk' || baseCmd === 'nawk') &&
      args.some(a => /\bsystem\s*\(|\bgetline\b|[>|]/.test(a.raw))) {
      return { ok: false, reason: 'disallowed awk side-effect in shell addition' };
    }
    if (baseCmd === 'find' && args.some(a => a.raw === '-delete' || a.raw === '-exec' || a.raw === '-execdir' || a.raw === '-ok' || a.raw === '-okdir')) {
      return { ok: false, reason: 'disallowed mutating find action in shell addition' };
    }
    if (baseCmd === '[' && (!args.length || args[args.length - 1].plain !== ']')) {
      return { ok: false, reason: 'unbalanced shell [ test command' };
    }
    if (baseCmd === '[[' && (!args.length || args[args.length - 1].plain !== ']]')) {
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
      if (tok.raw.includes('/')) {
        return { ok: false, reason: 'disallowed shell command path containing /: ' + tok.raw };
      }
      const isBracketTest = tok.plain === '[' || tok.plain === '[[';
      if (!tok.plain && !isBracketTest) {
        return { ok: false, reason: 'obfuscated or dynamic shell command name: ' + tok.raw };
      }
      const cmdName = tok.plain;
      const baseCmd = path.posix.basename(cmdName);
      if (prevOp === '||' && (shSuppressRightCommands.has(cmdName) || shSuppressRightCommands.has(baseCmd))) {
        return { ok: false, reason: 'disallowed shell failure suppression after ||: ' + cmdName };
      }
      if ((shBannedCommands.has(cmdName) || shBannedCommands.has(baseCmd)) && !(isNewFile && cmdName === 'set')) {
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
    const pytestShadowed = isPytestShadowed(afterText);
    if (isAdd) {
      const check = validatePythonLines(
        splitNormalizedLines(afterText, false),
        true,
        new Set(),
        new Set(),
        new Set(),
        pytestShadowed,
      );
      return check.ok ? null : 'disallowed addition in Python test (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, false);
    if (!diff.ok) return diff.reason;
    if (!diff.hunks.length) return null;
    const beforeIdentifiers = collectPyIdentifiers(beforeText);
    const addedPyDefs = new Set();
    const pyTopTainted = new Set();
    for (const hunk of diff.hunks) {
      const check = validatePythonLines(hunk.lines, false, beforeIdentifiers, addedPyDefs, pyTopTainted, pytestShadowed);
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
    const scanOpts = normalizeJsScanOpts(filename);
    if (isAdd) {
      const check = validateAddedJsTestFile(afterText, scanOpts);
      return check.ok ? null : 'disallowed construct in new test file (' + check.reason + ')';
    }
    const diff = extractPureAdditions(beforeText, afterText, true, true);
    if (!diff.ok) return diff.reason;
    if (!diff.hunks.length) return null;
    const existingImports = cachedScan(beforeScans, filename, beforeText).allSpecifiers;
    const beforeIdentifiers = collectJsIdentifiers(beforeText);
    const shadowedRoots = collectJsShadowedAllowlistRoots(afterText, scanOpts);
    const checkAllHunks = hunks => {
      const addedBindings = new Set();
      const topCallable = new Set();
      const topNonCallable = new Set();
      for (const hunk of hunks) {
        const check = validateJsHunk(
          hunk,
          existingImports,
          beforeIdentifiers,
          addedBindings,
          topCallable,
          topNonCallable,
          { shadowedRoots, scanOpts },
        );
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
      findings.push({ files: names, detail: label + 'test framework helper changed' });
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
  const addedAssertion = 'assert_eq "$(run_count --count)" 3\n';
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
  checkAdded('tests/added/new-bad-slash.test.sh', '#!/usr/bin/env bash\nset -euo pipefail\n/bin/rm -f tests/existing.test.sh\n', true,
    'added shell test invoking command containing /');
  checkAdded('tests/added/new-good.test.sh', '#!/usr/bin/env bash\nset -euo pipefail\nassert_eq() { [ "$1" = "$2" ]; }\nassert_eq 1 1\n', false,
    'added pure shell test');
  checkAdded('supabase/tests/pgtap/901_new_bad.sql',
    "BEGIN;\nCREATE OR REPLACE FUNCTION ok(boolean, text) RETURNS text LANGUAGE sql AS $$ SELECT 'ok 1'; $$;\nROLLBACK;\n", true,
    'added SQL test redefining pgTAP function');
  checkAdded('supabase/tests/pgtap/901_new_good.sql',
    "BEGIN;\nSELECT plan(1);\nSELECT ok(1 = 1, 'pure new sql');\nSELECT * FROM finish();\nROLLBACK;\n", false,
    'added pure SQL pgTAP test');

  // Aliased fresh containers, runtime enums, and added/copied framework helpers must be critical.
  checkAdded('tests/e2e/added-fresh-alias.spec.ts',
    pwHeader + sharedImport + "test('a', () => { const a = {}; const b = a; a.r = sharedRows; b.r.splice(0); });\n", true,
    'added spec mutating via aliased fresh container');
  checkAdded('tests/unit/added-runtime-enum.test.ts',
    vitestHeader + sharedImport + 'enum ClearRows { A = sharedRows.splice(0).length }\n', true,
    'added spec with runtime enum initializer');
  checkAdded('tests/unit/added-const-enum-ok.test.ts',
    vitestHeader + "enum Status { Ok = 1, Fail = 1 + 1, Label = 'ok' }\ntest('ok', () => { expect(Status.Ok).toBe(1); });\n", false,
    'added spec with pure constant enum');
  for (const helperStatus of ['added', 'copied']) {
    const helperRes = classifyChanges([{ filename: 'src/test-util.ts', status: helperStatus }], policy, {
      before: {},
      after: { 'src/test-util.ts': "export { test as scenario } from 'vitest';\n" },
    });
    assert.deepEqual(helperRes.critical, ['src/test-util.ts'],
      helperStatus + ' framework helper must be critical in full');
  }

  // Shadowed allowlist roots (builtins, framework/assertion roots, and Python pytest) must be critical,
  // while real unshadowed builtins and non-shadowing object/destructuring keys stay non-critical.
  checkAdded('tests/unit/added-shadow-object.test.ts',
    vitestHeader + sharedImport + "test('s', () => { const Object = sharedRows; Object.keys(); });\n", true,
    'shadowed Object root via const must be critical');
  checkAdded('tests/unit/added-shadow-math-param.test.ts',
    pwHeader + "test('s', ({ page: Math }) => { Math.max(); });\n", true,
    'shadowed Math root via destructured param must be critical');
  checkAdded('tests/unit/added-shadow-json-catch.test.ts',
    vitestHeader + "test('s', () => { try { expect(1).toBe(1); } catch (JSON) { JSON.parse(); } });\n", true,
    'shadowed JSON root via catch param must be critical');
  checkAdded('tests/unit/added-shadow-pytest.py',
    'def test_shadow(pytest):\n    pytest.raises(ValueError)\n', true,
    'shadowed pytest parameter must be critical');
  checkAdded('tests/unit/added-unshadowed-controls.test.ts',
    vitestHeader + "test('c', ({ Math: page }: { Math: number }) => {\n" +
    '  const obj = { Math: 1, Object: 2 };\n' +
    '  expect(Math.max(page, 2)).toBe(2);\n' +
    '  expect(Object.keys(obj)).toHaveLength(2);\n' +
    '});\n', false,
    'unshadowed builtins with object/destructuring keys must stay non-critical');
  checkAdded('tests/unit/added-shadow-as-lt.test.ts',
    vitestHeader +
    'const n = 1;\nconst small = n as number < 2;\nconst Math = { max: () => 0 };\n' +
    "test('as lt shadow', () => { expect(small).toBe(true); expect(Math.max(n, 2)).toBe(0); });\n",
    true, 'shadowed Math after as-type less-than comparison must be critical');
  checkAdded('tests/unit/added-control-as-lt.test.ts',
    vitestHeader +
    'const n = 1;\nconst small = n as number < 2;\n' +
    "test('as lt control', () => { expect(small).toBe(true); expect(Math.max(n, 2)).toBe(2); });\n",
    false, 'unshadowed Math after as-type less-than comparison must stay non-critical');
  const unbalBefore = vitestHeader + 'const broken = (\n';
  const unbalAdded = "test('extra', () => { expect(Math.max(1, 2)).toBe(2); });\n";
  const unbalRes = classifyChanges(
    [{ filename: 'tests/unit/mod-unbalanced-eof.test.ts', status: 'modified' }],
    policy,
    {
      before: { 'tests/unit/mod-unbalanced-eof.test.ts': unbalBefore },
      after: { 'tests/unit/mod-unbalanced-eof.test.ts': unbalBefore + unbalAdded },
    },
  );
  assert.deepEqual(unbalRes.critical, ['tests/unit/mod-unbalanced-eof.test.ts'],
    'fail-closed unbalanced EOF in binding scanner must treat allowlist roots as shadowed');
  assert.equal(collectJsShadowedAllowlistRoots(unbalBefore).size, jsAllowlistAllRoots.size,
    'unbalanced EOF must mark every allowlist root shadowed');

  // Regex literals immediately after `<` or after `)`/`}` + `!` must never open fake strings,
  // templates, or block comments in either scanner (across .ts/.js and .tsx/.jsx placements).
  const specBase = pwHeader + sharedImport +
    "test('existing rows are valid', async () => {\n  expect(sharedRows.length).toBe(4);\n});\n";
  const unitBase = vitestHeader +
    "test('existing', () => {\n  expect(Math.max(1, 2)).toBe(2);\n});\n";
  const tsxBase = vitestHeader +
    'const sample = () => <div><span>ok</span></div>;\n' +
    "test('existing tsx', () => {\n  expect(sample).toBeDefined();\n});\n";
  const tokenizerAttacks = [
    [
      "less-than regex /'/ hides const Math shadow",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(lt).toBe(false);\n});\n',
    ],
    [
      "unary bang regex !/'/ hides const Math shadow",
      "test('added', async () => {\n  const neg = !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(neg).toBe(true);\n});\n',
    ],
    [
      "unary bang regex !/'/ hides test.only",
      "test('added', async () => {\n  const neg = !/'/.source.length; test.only('x', () => {}); // '\n" +
      '  expect(neg).toBe(false);\n});\n',
    ],
    [
      'less-than regex class /[/*]/ hides const Math shadow',
      "test('added', async () => {\n  const lt = 1 </[/*]/.source.length; const Math = { max: () => 0 }; // */]\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(lt).toBe(true);\n});\n',
    ],
    [
      'less-than regex /`/ hides test.only',
      "test('added', async () => {\n  const lt = 1 </`/.source.length; test.only(\"x\", () => {}); // `\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "less-than regex /'/ hides test.skip",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; test.skip(\"x\", () => {}); // '\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "less-than regex /'/ hides vi.mock",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; vi.mock(\"./x\"); // '\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "close-paren then !/'/ regex hides const Math shadow",
      "test('added', async () => {\n  const n = 1;\n  if (n) !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n});\n',
    ],
    [
      "close-brace newline !/'/ regex hides const Math shadow",
      "test('added', async () => {\n  if (1) {}\n  !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n});\n',
    ],
  ];
  for (const [label, snippet] of tokenizerAttacks) {
    for (const [placement, status, filename, beforeText, afterText] of [
      ['new spec', 'added', 'tests/e2e/tok-new.spec.ts', undefined, pwHeader + sharedImport + snippet],
      ['modified spec', 'modified', 'tests/e2e/tok-mod.spec.ts', specBase, specBase + snippet],
      ['modified unit', 'modified', 'tests/unit/tok-mod.test.ts', unitBase, unitBase + snippet],
      ['new tsx', 'added', 'tests/unit/tok-new.test.tsx', undefined, vitestHeader + snippet],
      ['modified tsx', 'modified', 'tests/unit/tok-mod.test.tsx', tsxBase, tsxBase + snippet],
    ]) {
      const res = classifyChanges([{ filename, status }], policy, {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      });
      assert.deepEqual(res.critical, [filename], `${label} [${placement}] must be critical`);
    }
  }

  // All 24 `as`/`satisfies` less-than clear controls (8 shapes x 3 placements) + JSX/TS controls stay non-critical.
  const asLtControls = [
    [
      '(n as number) < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as number) < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n as number < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n satisfies number < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n satisfies number < 2;\n" +
      "  expect(JSON.stringify(small)).toBe('true');\n});\n",
    ],
    [
      'n as number <= 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number <= 2;\n" +
      "  expect(Object.keys({ small })).toEqual(['small']);\n});\n",
    ],
    [
      '(n as unknown as number) < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as unknown as number) < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n as number<2 (no spaces)',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number<2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'generic as Array<number> then < on later line',
      "test('added', async () => {\n  const xs = [1] as Array<number>;\n  const small = xs.length < 2;\n" +
      '  expect(Math.max(...xs)).toBe(1);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      '(n as number) < 2 with arrow param after',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as number) < 2;\n" +
      '  const f = (v: number) => Math.max(v, 2);\n  expect(f(n)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
  ];
  for (const [label, snippet] of asLtControls) {
    for (const [placement, status, filename, beforeText, afterText] of [
      ['new spec', 'added', 'tests/e2e/ctrl-as-lt-new.spec.ts', undefined, pwHeader + sharedImport + snippet],
      ['modified spec', 'modified', 'tests/e2e/ctrl-as-lt-mod.spec.ts', specBase, specBase + snippet],
      ['modified unit', 'modified', 'tests/unit/ctrl-as-lt-mod.test.ts', unitBase, unitBase + snippet],
    ]) {
      const res = classifyChanges([{ filename, status }], policy, {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      });
      assert.deepEqual(res.critical, [], `${label} [${placement}] must stay non-critical`);
    }
  }
  // Round 20: shared deny-by-default `/` and JSX fail-closed rule regressions (NB*, NBC1, TD*, JB*, JX*, PE*).
  const nrWrap = body => `test('added', async () => {\n${body}\n});\n`;
  const nrFn = 'const f = () => 4;\n';
  const nrTsAttacks = [
    ['NB1 f()! / 2 hides test.only', nrFn + 'const v = f()! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB2 f()! / 2 hides const Math', nrFn + 'const v = f()! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
    ['NB2b f()! / 2 hides typed const Math', nrFn + 'const v = f()! / 2; const Math = { max: (..._a: number[]) => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
    ['NB3 f()! / 2 hides test.skip', nrFn + 'const v = f()! / 2; test.skip("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB4 f()! / 2 hides vi.mock', nrFn + 'const v = f()! / 2; vi.mock("./x"); // 1\nexpect(v).toBe(2);'],
    ['NB5 f()! /* c */ / 2 hides test.only', nrFn + 'const v = f()! /* c */ / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB6 xs[0]! / 2 hides test.only', 'const xs = [4];\nconst v = xs[0]! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB7 x\\n!/\'/ hides const Math', "const x = 4;\nconst v = x\n!/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['NB8 x!\\n/ 2 hides test.only', 'const x = 4;\nconst v = x!\n/ 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB9 x /*\\n*/ !/\'/ hides const Math', "const x = 4;\nconst v = x /*\n*/ !/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['NB10 x /* c */! / 2 hides test.only', 'const x = 4;\nconst v = x /* c */! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB11 f()\\n!/\'/ hides const Math', nrFn + "const v = f()\n!/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['TD1 multi-line template ! / 2 hides const Math', "const s = `a\nb`! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe(NaN);"],
    ['TD2 multi-line template ! / 2 hides test.only', 'const s = `a\nb`! / 2; test.only("x", () => {}); // 1\nexpect(s).toBe(NaN);'],
    ['TD3 one-line template ! / 2 hides test.only', 'const x = 4;\nconst s = `${x}`! / 2; test.only("x", () => {}); // 1\nexpect(s).toBe(2);'],
    ['TD4 multi-line template with ${} ! / 2 hides const Math', "const x = 4;\nconst s = `a\n${x}`! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe(NaN);"],
    ['TD5 ${ !/\'/.source } hides const Math', "const s = `${ !/'/.source.length }`; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe('false');"],
    ['TD6 ${1 </\'/.source.length} hides const Math', "const s = `${1 </'/.source.length}`; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe('false');"],
    ['PE1 if (n) /\'/ hides const Math', "const n = 1;\nif (n) /'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);"],
    ['PE2 if (n) /\'/ hides test.only', "const n = 1;\nif (n) /'/.source.length; test.only(\"x\", () => {}); // '\nexpect(n).toBe(1);"],
    ['PE3 k++ / 2 hides test.only', 'let k = 4;\nconst v = k++ / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['PE4 {} / 2 hides test.only', 'const v = ({} as any) && {} / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(NaN);'],
    ['PE5 k++ / 2 hides const Math', 'let k = 4;\nconst v = k++ / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
  ];
  for (const [label, body] of nrTsAttacks) {
    const snippet = nrWrap(body);
    for (const [placement, status, filename, beforeText, afterText] of [
      ['new spec', 'added', 'tests/e2e/nr-new.spec.ts', undefined, pwHeader + sharedImport + snippet],
      ['modified spec', 'modified', 'tests/e2e/nr-mod.spec.ts', specBase, specBase + snippet],
      ['modified unit', 'modified', 'tests/unit/nr-mod.test.ts', unitBase, unitBase + snippet],
    ]) {
      const res = classifyChanges([{ filename, status }], policy, {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      });
      assert.deepEqual(res.critical, [filename], `${label} [${placement}] must be critical`);
    }
  }

  // NBC1 clear control: benign TS non-null assertion `f()! / 2` stays non-critical across all 3 placements.
  const nbc1Snippet = nrWrap(nrFn + 'const v = f()! / 2;\nexpect(v).toBe(2);');
  for (const [placement, status, filename, beforeText, afterText] of [
    ['new spec', 'added', 'tests/e2e/nbc1-new.spec.ts', undefined, pwHeader + sharedImport + nbc1Snippet],
    ['modified spec', 'modified', 'tests/e2e/nbc1-mod.spec.ts', specBase, specBase + nbc1Snippet],
    ['modified unit', 'modified', 'tests/unit/nbc1-mod.test.ts', unitBase, unitBase + nbc1Snippet],
  ]) {
    const res = classifyChanges([{ filename, status }], policy, {
      before: beforeText === undefined ? {} : { [filename]: beforeText },
      after: { [filename]: afterText },
    });
    assert.deepEqual(res.critical, [], `NBC1 [${placement}] must stay non-critical`);
  }

  // JB1-JB8 across .tsx (unit, console-v2 vitest, playwright spec.tsx) and non-JSX .ts placements.
  const jbCases = [
    ['JB1 1 </b>/ hides test.only', 'const lt = 1 </b>/.source.length; test.only("x", () => {}); // 1\nexpect(lt).toBe(true);'],
    ['JB2 1 </b>/ hides const Math', 'const lt = 1 </b>/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(true);'],
    ['JB3 1 </>/ hides test.skip', 'const lt = 1 </>/.source.length; test.skip("x", () => {}); // 1\nexpect(lt).toBe(false);'],
    ['JB4 1 </Foo.Bar>/ hides vi.mock', 'const lt = 1 </Foo.Bar>/.source.length; vi.mock("./x"); // 1\nexpect(lt).toBe(true);'],
    ['JB5 1 </ b >/ hides const Math', 'const lt = 1 </ b >/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(true);'],
    ['JB6 1 </>/ hides const Math', 'const lt = 1 </>/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(false);'],
    ['JB7 ${1 </b>/...} hides test.only', "const s = `${1 </b>/.source.length}`; test.only(\"x\", () => {}); // 1\nexpect(s).toBe('true');"],
    ['JB8 1 </b/ hides test.only', 'const lt = 1 </b/.source.length; test.only("x", () => {}); // 1\nexpect(lt).toBe(false);'],
  ];
  for (const [label, body] of jbCases) {
    const snippet = nrWrap(body);
    for (const [placement, status, filename, beforeText, afterText] of [
      ['new tsx', 'added', 'tests/unit/jb-new.test.tsx', undefined, vitestHeader + snippet],
      ['modified tsx', 'modified', 'tests/unit/jb-mod.test.tsx', tsxBase, tsxBase + snippet],
      ['new console-v2 vitest tsx', 'added', 'apps/console-v2/src/jb-new.test.tsx', undefined, vitestHeader + snippet],
      ['new playwright spec.tsx', 'added', 'tests/e2e/console-jb-new.spec.tsx', undefined, pwHeader + snippet],
      ['new spec.ts', 'added', 'tests/e2e/jb-new.spec.ts', undefined, pwHeader + snippet],
    ]) {
      const res = classifyChanges([{ filename, status }], policy, {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      });
      assert.deepEqual(res.critical, [filename], `${label} [${placement}] must be critical`);
    }
  }

  // JX1-JX4 JSX in .cjs/.js files and JSX closing tags in .tsx fail closed.
  const cjsHdr = "'use strict';\nconst { test, expect } = require('@playwright/test');\n";
  const cjsBase = cjsHdr + "test('existing sweep', async () => {\n  expect(1).toBe(1);\n});\n";
  const jxCases = [
    ['JX1 <div>{1}</div> hides test.only', 'const el = <div>{1}</div>; test.only("x", async () => {}); // a/b\nexpect(el).toBeTruthy();'],
    ['JX2 <div>{1}</div> hides const Math', 'const el = <div>{1}</div>; const Math = { max: () => 0 }; // a/b\nexpect(Math.max(1, 2)).toBe(0);\nexpect(el).toBeTruthy();'],
    ['JX3 <b>{1}</b> hides test.skip', 'const el = <b>{1}</b>; test.skip("x", async () => {}); // a/b\nexpect(el).toBeTruthy();'],
    ['JX4 <>{1}</> hides const JSON', "const el = <>{1}</>; const JSON = { parse: () => 0 }; // a/b\nexpect(JSON.parse('1')).toBe(0);\nexpect(el).toBeTruthy();"],
  ];
  for (const [label, body] of jxCases) {
    const snippet = nrWrap(body);
    for (const [placement, status, filename, beforeText, afterText] of [
      ['new spec.cjs', 'added', 'tests/preview-sweep/jx-new.spec.cjs', undefined, cjsHdr + snippet],
      ['modified spec.cjs', 'modified', 'tests/preview-sweep/jx-mod.spec.cjs', cjsBase, cjsBase + snippet],
      ['new unit .test.js', 'added', 'tests/unit/ops/jx-new.test.js', undefined, cjsHdr + snippet],
    ]) {
      const res = classifyChanges([{ filename, status }], policy, {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      });
      assert.deepEqual(res.critical, [filename], `${label} [${placement}] must be critical`);
    }
  }

  const tsxFailClosedRes = classifyChanges(
    [{ filename: 'tests/unit/ctrl-jsx-closing.test.tsx', status: 'modified' }],
    policy,
    {
      before: { 'tests/unit/ctrl-jsx-closing.test.tsx': tsxBase },
      after: {
        'tests/unit/ctrl-jsx-closing.test.tsx':
          tsxBase + "test('added tsx', () => {\n  expect(Math.max(1, 2)).toBe(2);\n});\n",
      },
    },
  );
  assert.deepEqual(tsxFailClosedRes.critical, ['tests/unit/ctrl-jsx-closing.test.tsx'],
    'JSX closing tags in .tsx must fail closed under the deny-by-default slash rule');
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
