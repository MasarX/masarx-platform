'use strict';

const { existsSync, readFileSync, statSync } = require('node:fs');
const path = require('node:path');
const { git, targetBase } = require('./target-policy.cjs');

const budgetFile = '.github/test-budgets.json';
const kinds = new Set(['unit', 'component', 'integration', 'pgtap', 'browser']);
const caseIdentity = /^([\w./-]+) :: (.+)$/;
const pgtapIdentity = /^supabase\/tests\/pgtap\/[\w.-]+\.sql$/;
const timeoutIdentity = /^([\w./-]+):([1-9]\d*) :: (.+)$/;
const maxSeedDays = 30;
const dayMs = 86_400_000;

const testCallModifiers = new Set(['only', 'skip', 'concurrent', 'serial', 'parallel', 'todo', 'fails']);
const hookTimeoutNames = new Set(['beforeAll', 'afterAll', 'beforeEach', 'afterEach']);
const configTimeoutProps = new Set(['testTimeout', 'hookTimeout', 'teardownTimeout']);

function readEntries(source) {
  const rows = JSON.parse(source);
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array');

  const entries = new Map();
  for (const [index, row] of rows.entries()) {
    const { test, kind, metric = 'runtime', scope, measured_s, configured_s, expression, cap_s, expires, issue } = row ?? {};
    const date = Date.parse(expires);
    if (typeof test !== 'string' || test.trim() !== test || !test ||
        !kinds.has(kind) || !Number.isFinite(cap_s) || cap_s <= 0 ||
        typeof expires !== 'string' || !Number.isFinite(date) ||
        new Date(date).toISOString().slice(0, 10) !== expires) {
      throw new Error(`Invalid budget at entry ${index + 1}`);
    }
    if (!Number.isSafeInteger(issue) || issue < 1) {
      throw new Error(`Invalid budget issue at entry ${index + 1} for ${test}. Expected a positive Bug issue number.`);
    }
    const runtimeIdentity = kind === 'pgtap' ? scope === 'file' && pgtapIdentity.test(test)
      : scope === 'case' && caseIdentity.test(test);
    const runtime = metric === 'runtime' && runtimeIdentity && Number.isFinite(measured_s) && measured_s > cap_s &&
      configured_s === undefined && expression === undefined;
    const timeout = metric === 'timeout' && timeoutIdentity.test(test) && measured_s === undefined && scope === undefined &&
      (expression === undefined
        ? Number.isFinite(configured_s) && configured_s > cap_s
        : configured_s === undefined && typeof expression === 'string' && expression.trim().length > 0);
    if (!runtime && !timeout) throw new Error(`Invalid ${metric} budget at entry ${index + 1}`);

    const key = JSON.stringify([kind, metric, test]);
    if (entries.has(key)) throw new Error(`Duplicate budget for ${kind}: ${test}`);
    entries.set(key, row);
  }
  return entries;
}

function parseIdentity(entry) {
  const metric = entry.metric ?? 'runtime';
  if (metric === 'timeout') {
    const match = timeoutIdentity.exec(entry.test);
    return { metric, file: match[1], line: Number(match[2]), setting: match[3] };
  }
  if (entry.kind === 'pgtap') {
    return { metric, file: entry.test };
  }
  const match = caseIdentity.exec(entry.test);
  return { metric, file: match[1], caseName: match[2] };
}

function resolveRepoFile(repoRoot, relativePath) {
  if (!relativePath || path.isAbsolute(relativePath)) return null;
  const root = path.resolve(repoRoot);
  const full = path.resolve(root, relativePath);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  return full;
}

function tokenizeSource(src) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const startLine = line;
      const quote = ch;
      let val = '';
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\n') line++;
        if (src[i] === '\\' && i + 1 < n) {
          const next = src[i + 1];
          if (next === 'n') val += '\n';
          else if (next === 't') val += '\t';
          else if (next === 'r') val += '\r';
          else {
            if (next === '\n') line++;
            val += next;
          }
          i += 2;
        } else {
          val += src[i++];
        }
      }
      i++;
      tokens.push({ type: 'string', value: val, line: startLine });
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      let val = '';
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\n') line++;
        if (src[i] === '\\' && i + 1 < n) {
          if (src[i + 1] === '\n') line++;
          val += src[i + 1];
          i += 2;
        } else if (src[i] === '$' && src[i + 1] === '{') {
          val += '\x00';
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (src[i] === '\n') line++;
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            else if (src[i] === "'" || src[i] === '"') {
              const q = src[i++];
              while (i < n && src[i] !== q) {
                if (src[i] === '\n') line++;
                if (src[i] === '\\') i++;
                i++;
              }
            }
            i++;
          }
        } else {
          val += src[i++];
        }
      }
      i++;
      tokens.push({ type: 'template', value: val, line: startLine });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i), line });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9_.]/.test(src[i])) i++;
      tokens.push({ type: 'number', value: src.slice(start, i), line });
      continue;
    }
    if (ch === '/') {
      const prev = tokens[tokens.length - 1];
      const couldBeRegex = !prev ||
        (prev.type === 'punct' && '([,{=:;!&|?+-*~^%<>'.includes(prev.value)) ||
        (prev.type === 'ident' && ['return', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'throw', 'new', 'await', 'yield'].includes(prev.value));
      if (couldBeRegex) {
        const startLine = line;
        let j = i + 1;
        let inClass = false;
        while (j < n && (inClass || src[j] !== '/') && src[j] !== '\n') {
          if (src[j] === '\\') j++;
          else if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          j++;
        }
        if (src[j] === '/') {
          j++;
          while (j < n && /[a-z]/i.test(src[j])) j++;
          tokens.push({ type: 'regex', value: src.slice(i, j), line: startLine });
          i = j;
          continue;
        }
      }
    }
    tokens.push({ type: 'punct', value: ch, line });
    i++;
  }
  return tokens;
}

function skipBalanced(tokens, index, open, close) {
  let depth = 1;
  let i = index + 1;
  while (i < tokens.length && depth > 0) {
    if (tokens[i].type === 'punct') {
      if (tokens[i].value === open) depth++;
      else if (tokens[i].value === close) depth--;
    }
    i++;
  }
  return i;
}

function splitTopLevelArgs(tokens, openParenIndex) {
  const closeIndex = skipBalanced(tokens, openParenIndex, '(', ')');
  const args = [];
  let start = openParenIndex + 1;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = openParenIndex + 1; i < closeIndex - 1; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') paren++;
      else if (t.value === ')') paren--;
      else if (t.value === '{') brace++;
      else if (t.value === '}') brace--;
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket--;
      else if (t.value === ',' && paren === 0 && brace === 0 && bracket === 0) {
        args.push(tokens.slice(start, i));
        start = i + 1;
      }
    }
  }
  if (start < closeIndex - 1) args.push(tokens.slice(start, closeIndex - 1));
  return { args, closeIndex };
}

function getFileData(filePath, repoRoot, cache) {
  const full = resolveRepoFile(repoRoot, filePath);
  if (!full) return null;
  if (cache.files.has(full)) return cache.files.get(full);
  const src = readFileSync(full, 'utf8');
  const lineCount = src.split(/\r?\n/).length;
  const tokens = tokenizeSource(src);
  const data = { full, src, lineCount, tokens };
  cache.files.set(full, data);
  return data;
}

function hasObjectTimeoutProp(argTokens) {
  if (!argTokens.length || argTokens[0].type !== 'punct' || argTokens[0].value !== '{') return false;
  let depth = 0;
  for (let i = 0; i < argTokens.length; i++) {
    const t = argTokens[i];
    if (t.type === 'punct' && t.value === '{') { depth++; continue; }
    if (t.type === 'punct' && t.value === '}') { depth--; continue; }
    if (depth === 1 && t.type === 'ident' && t.value === 'timeout' &&
        argTokens[i + 1]?.type === 'punct' && argTokens[i + 1].value === ':') {
      return true;
    }
  }
  return false;
}

function verifyTimeoutOnLine(fileData, line, setting) {
  if (line < 1 || line > fileData.lineCount) return false;
  const { tokens } = fileData;

  const isCallOnLine = (obj, method) => {
    for (let i = 0; i + 3 < tokens.length; i++) {
      if (tokens[i].line !== line) continue;
      const prev = i > 0 ? tokens[i - 1] : null;
      if (prev?.type === 'punct' && prev.value === '.') continue;
      if (tokens[i].type === 'ident' && tokens[i].value === obj &&
          tokens[i + 1].type === 'punct' && tokens[i + 1].value === '.' &&
          tokens[i + 2].type === 'ident' && tokens[i + 2].value === method &&
          tokens[i + 3].type === 'punct' && tokens[i + 3].value === '(') {
        return true;
      }
    }
    return false;
  };

  if (setting === 'test.setTimeout' || setting === 'testInfo.setTimeout' || setting === 'jest.setTimeout') {
    const [obj, method] = setting.split('.');
    return isCallOnLine(obj, method);
  }
  if (setting === 'test.slow() triples the active test timeout' || setting === 'test.slow') {
    return isCallOnLine('test', 'slow');
  }
  if (configTimeoutProps.has(setting)) {
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (tokens[i].line !== line) continue;
      if (tokens[i].type === 'ident' && tokens[i].value === setting &&
          tokens[i + 1].type === 'punct' && tokens[i + 1].value === ':') {
        return true;
      }
    }
    return false;
  }
  const viMatch = /^vi\.setConfig (testTimeout|hookTimeout|teardownTimeout)$/.exec(setting);
  if (viMatch) {
    const prop = viMatch[1];
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (tokens[i].line !== line) continue;
      if (tokens[i].type === 'ident' && tokens[i].value === prop &&
          tokens[i + 1].type === 'punct' && tokens[i + 1].value === ':') {
        return true;
      }
    }
    return isCallOnLine('vi', 'setConfig');
  }
  const fnMatch = /^(test|it|beforeAll|afterAll|beforeEach|afterEach) timeout$/.exec(setting);
  if (fnMatch) {
    const fnName = fnMatch[1];
    const isHook = hookTimeoutNames.has(fnName);
    const timeoutArgIdx = isHook ? 1 : 2;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].line !== line) continue;
      if (tokens[i].type !== 'ident' || tokens[i].value !== fnName) continue;
      const prev = i > 0 ? tokens[i - 1] : null;
      if (prev?.type === 'punct' && prev.value === '.') continue;
      let j = i + 1;
      let isEach = false;
      while (j + 1 < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '.' && tokens[j + 1].type === 'ident') {
        const prop = tokens[j + 1].value;
        if (prop === 'each') { isEach = true; j += 2; break; }
        if (testCallModifiers.has(prop)) { j += 2; continue; }
        j = -1;
        break;
      }
      if (j < 0) continue;
      if (isEach) {
        if (tokens[j]?.type === 'punct' && tokens[j].value === '(') j = skipBalanced(tokens, j, '(', ')');
        else if (tokens[j]?.type === 'template') j++;
        else continue;
      }
      if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
        const { args } = splitTopLevelArgs(tokens, j);
        if (args.length > timeoutArgIdx && args[timeoutArgIdx].length > 0) {
          const arg = args[timeoutArgIdx];
          if (arg[0].type !== 'punct' || arg[0].value !== '{' || hasObjectTimeoutProp(arg)) {
            return true;
          }
        }
        // Vitest supports test('name', { timeout: ... }, fn) as 2nd arg object
        if (!isHook && args.length >= 2 && hasObjectTimeoutProp(args[1])) {
          return true;
        }
      }
    }
    return false;
  }
  return false;
}

function titlePatternToRegex(pattern) {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === '\x00') {
      out += '.*';
      i++;
    } else if (pattern[i] === '%' && i + 1 < pattern.length && /[sdifjop#%]/.test(pattern[i + 1])) {
      out += pattern[i + 1] === '%' ? '%' : '.+?';
      i += 2;
    } else if (pattern[i] === '$' && i + 1 < pattern.length && /[A-Za-z_]/.test(pattern[i + 1])) {
      let j = i + 1;
      while (j < pattern.length && /[A-Za-z0-9_.]/.test(pattern[j])) j++;
      out += '.+?';
      i = j;
    } else {
      out += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  return out;
}

function readStringExpr(tokens, index, constStrings) {
  if (index >= tokens.length) return null;
  const resolveAtom = tok => {
    if (tok.type === 'string' || tok.type === 'template') return tok.value;
    if (tok.type === 'ident' && constStrings.has(tok.value)) return constStrings.get(tok.value);
    return null;
  };
  let val = resolveAtom(tokens[index]);
  if (val === null) return null;
  let j = index + 1;
  while (j + 1 < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '+') {
    const nextVal = resolveAtom(tokens[j + 1]);
    if (nextVal === null) break;
    val += nextVal;
    j += 2;
  }
  return { value: val, next: j };
}

function parseObjectStringProps(tokens, openBraceIndex) {
  const close = skipBalanced(tokens, openBraceIndex, '{', '}');
  const props = new Map();
  let depth = 0;
  for (let i = openBraceIndex; i < close; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '{') { depth++; continue; }
    if (t.type === 'punct' && t.value === '}') { depth--; continue; }
    if (depth === 1 && t.type === 'ident' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === ':' &&
        tokens[i + 2]?.type === 'string') {
      props.set(t.value, tokens[i + 2].value);
    }
  }
  return { props, close };
}

function substituteObjectPlaceholders(title, objects) {
  if (!objects.length || !/\$[A-Za-z_]/.test(title)) return [title];
  const expanded = [];
  for (const obj of objects) {
    let changed = false;
    const replaced = title.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, key) => {
      if (obj.has(key)) { changed = true; return obj.get(key); }
      return full;
    });
    if (changed) expanded.push(replaced);
  }
  return expanded.length ? expanded : [title];
}

function extractRegistrations(filePath, repoRoot, cache, visited = new Set()) {
  const fileData = getFileData(filePath, repoRoot, cache);
  if (!fileData) return { patterns: [], exportedFns: new Map(), exportedObjects: new Map() };
  if (visited.size === 0 && cache.registrations.has(fileData.full)) {
    return cache.registrations.get(fileData.full);
  }
  if (visited.has(fileData.full)) return { patterns: [], exportedFns: new Map(), exportedObjects: new Map() };
  const nextVisited = new Set(visited);
  nextVisited.add(fileData.full);

  const { tokens } = fileData;
  const imports = new Map();
  const constStrings = new Map();
  const objectArrays = new Map();
  const namedObjects = new Map();
  const describeAliases = new Set(['describe']);
  const testAliases = new Set(['test', 'it']);
  const wrappers = new Map(); // fnName -> titleParamIndex

  // Pass 1: collect relative imports, string constants, object fixtures, runner aliases, local test wrappers
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'import') {
      let j = i + 1;
      const names = [];
      if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
        j++;
        while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) {
          if (tokens[j].type === 'ident') {
            const orig = tokens[j].value;
            if (tokens[j + 1]?.type === 'ident' && tokens[j + 1].value === 'as' && tokens[j + 2]?.type === 'ident') {
              names.push([tokens[j + 2].value, orig]);
              j += 3;
            } else {
              names.push([orig, orig]);
              j++;
            }
          } else {
            j++;
          }
        }
        j++;
      }
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
        const spec = tokens[j + 1].value;
        if (spec.startsWith('.')) {
          const base = path.resolve(path.dirname(fileData.full), spec);
          const resolved = ['', '.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs']
            .map(ext => base + ext)
            .find(p => existsSync(p) && statSync(p).isFile());
          if (resolved) {
            const rel = path.relative(path.resolve(repoRoot), resolved).split(path.sep).join('/');
            for (const [local, orig] of names) imports.set(local, { file: rel, exported: orig });
          }
        }
      }
      continue;
    }

    if (t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
      // Destructured array from known object array: const [english, arabic] = copy;
      if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '[') {
        const closeB = skipBalanced(tokens, i + 1, '[', ']');
        if (tokens[closeB]?.type === 'punct' && tokens[closeB].value === '=' &&
            tokens[closeB + 1]?.type === 'ident' && objectArrays.has(tokens[closeB + 1].value)) {
          const arr = objectArrays.get(tokens[closeB + 1].value);
          let idx = 0;
          for (let k = i + 2; k < closeB - 1; k++) {
            if (tokens[k].type === 'ident') {
              if (arr[idx]) namedObjects.set(tokens[k].value, arr[idx]);
              idx++;
            }
          }
        }
        continue;
      }

      if (tokens[i + 1]?.type === 'ident') {
        const name = tokens[i + 1].value;
        let eq = i + 2;
        if (tokens[eq]?.type === 'punct' && tokens[eq].value === ':') {
          while (eq < tokens.length && !(tokens[eq].type === 'punct' && (tokens[eq].value === '=' || tokens[eq].value === ';'))) eq++;
        }
        if (tokens[eq]?.type === 'punct' && tokens[eq].value === '=') {
          const rhs = eq + 1;
          if (tokens[rhs]?.type === 'string' && tokens[rhs + 1]?.type === 'punct' && tokens[rhs + 1].value === ';') {
            constStrings.set(name, tokens[rhs].value);
          } else if (tokens[rhs]?.type === 'punct' && tokens[rhs].value === '{') {
            const { props } = parseObjectStringProps(tokens, rhs);
            if (props.size) namedObjects.set(name, props);
          } else if (tokens[rhs]?.type === 'punct' && tokens[rhs].value === '[') {
            const closeArr = skipBalanced(tokens, rhs, '[', ']');
            const items = [];
            let k = rhs + 1;
            while (k < closeArr - 1) {
              if (tokens[k].type === 'punct' && tokens[k].value === '{') {
                const { props, close } = parseObjectStringProps(tokens, k);
                items.push(props);
                k = close;
              } else {
                k++;
              }
            }
            if (items.length) objectArrays.set(name, items);
          } else if (tokens[rhs]?.type === 'punct' && tokens[rhs].value === '(') {
            // Arrow wrapper: const fixtureCase = (name, title, ...) => it(title, ...)
            const closeParams = skipBalanced(tokens, rhs, '(', ')');
            const paramNames = [];
            let depth = 0;
            let expectParam = true;
            for (let k = rhs + 1; k < closeParams - 1; k++) {
              const pt = tokens[k];
              if (pt.type === 'punct') {
                if ('([{'.includes(pt.value)) depth++;
                else if (')]}'.includes(pt.value)) depth--;
                else if (pt.value === ',' && depth === 0) expectParam = true;
              } else if (depth === 0 && expectParam && pt.type === 'ident') {
                paramNames.push(pt.value);
                expectParam = false;
              }
            }
            if (tokens[closeParams]?.type === 'punct' && tokens[closeParams].value === '=' &&
                tokens[closeParams + 1]?.type === 'punct' && tokens[closeParams + 1].value === '>') {
              const bodyStart = closeParams + 2;
              const target = tokens[bodyStart];
              if (target?.type === 'ident' && (target.value === 'it' || target.value === 'test') &&
                  tokens[bodyStart + 1]?.type === 'punct' && tokens[bodyStart + 1].value === '(' &&
                  tokens[bodyStart + 2]?.type === 'ident') {
                const paramIdx = paramNames.indexOf(tokens[bodyStart + 2].value);
                if (paramIdx >= 0) wrappers.set(name, paramIdx);
              }
            }
          } else {
            // Runner alias: const describeIfDb = cond ? describe : describe.skip;
            let endStmt = rhs;
            let seenDescribe = false;
            let seenTest = false;
            while (endStmt < tokens.length && !(tokens[endStmt].type === 'punct' && tokens[endStmt].value === ';') &&
                   tokens[endStmt].line === tokens[rhs].line) {
              if (tokens[endStmt].type === 'ident') {
                if (tokens[endStmt].value === 'describe') seenDescribe = true;
                if (tokens[endStmt].value === 'test' || tokens[endStmt].value === 'it') seenTest = true;
              }
              endStmt++;
            }
            if (seenDescribe && !seenTest) describeAliases.add(name);
            else if (seenTest && !seenDescribe) testAliases.add(name);
          }
        }
      }
    }
  }

  // Resolve imported object fixtures lazily
  const resolveObjectIdent = identName => {
    if (namedObjects.has(identName)) return namedObjects.get(identName);
    const imp = imports.get(identName);
    if (imp) {
      const helper = extractRegistrations(imp.file, repoRoot, cache, nextVisited);
      return helper.exportedObjects.get(imp.exported) || null;
    }
    return null;
  };

  const patterns = [];
  const exportedFns = new Map();

  function scanBlock(start, end, describeStack, outPatterns) {
    let i = start;
    while (i < end) {
      if (describeStack.length === 0 && tokens[i].type === 'ident' && tokens[i].value === 'export' &&
          tokens[i + 1]?.type === 'ident' && tokens[i + 1].value === 'function' && tokens[i + 2]?.type === 'ident') {
        const fnName = tokens[i + 2].value;
        let j = i + 3;
        if (tokens[j]?.type === 'punct' && tokens[j].value === '(') j = skipBalanced(tokens, j, '(', ')');
        while (j < end && !(tokens[j].type === 'punct' && tokens[j].value === '{')) j++;
        if (j < end) {
          const bodyEnd = skipBalanced(tokens, j, '{', '}');
          const fnPatterns = [];
          scanBlock(j + 1, bodyEnd - 1, [], fnPatterns);
          exportedFns.set(fnName, fnPatterns);
          i = bodyEnd;
          continue;
        }
      }

      if (tokens[i].type === 'ident') {
        const prev = i > 0 ? tokens[i - 1] : null;
        if (prev?.type === 'punct' && prev.value === '.') { i++; continue; }

        if (wrappers.has(tokens[i].value) && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
          const titleParamIdx = wrappers.get(tokens[i].value);
          const { args, closeIndex } = splitTopLevelArgs(tokens, i + 1);
          if (args[titleParamIdx]?.length) {
            const titleRead = readStringExpr(args[titleParamIdx], 0, constStrings);
            if (titleRead) outPatterns.push([...describeStack, titleRead.value]);
          }
          i = closeIndex;
          continue;
        }

        let kind = describeAliases.has(tokens[i].value) ? 'describe'
          : testAliases.has(tokens[i].value) ? 'test'
            : null;
        if (kind) {
          let j = i + 1;
          let isEach = false;
          while (j + 1 < end && tokens[j].type === 'punct' && tokens[j].value === '.' && tokens[j + 1].type === 'ident') {
            const prop = tokens[j + 1].value;
            if (prop === 'describe') kind = 'describe';
            else if (prop === 'each') { isEach = true; j += 2; break; }
            else if (testCallModifiers.has(prop)) { /* keep */ }
            else { kind = null; break; }
            j += 2;
          }
          if (!kind) { i++; continue; }

          const eachObjects = [];
          if (isEach) {
            if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
              const eachEnd = skipBalanced(tokens, j, '(', ')');
              if (tokens[j + 1]?.type === 'punct' && tokens[j + 1].value === '[') {
                const arrEnd = skipBalanced(tokens, j + 1, '[', ']');
                for (let k = j + 2; k < arrEnd - 1; k++) {
                  if (tokens[k].type === 'ident') {
                    const obj = resolveObjectIdent(tokens[k].value);
                    if (obj) eachObjects.push(obj);
                  }
                }
              }
              j = eachEnd;
            } else if (tokens[j]?.type === 'template') {
              j++;
            } else {
              i++;
              continue;
            }
          }

          if (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
            const callEnd = skipBalanced(tokens, j, '(', ')');
            const titleRead = readStringExpr(tokens, j + 1, constStrings);
            if (titleRead) {
              const titles = substituteObjectPlaceholders(titleRead.value, eachObjects);
              if (kind === 'test') {
                for (const title of titles) outPatterns.push([...describeStack, title]);
              } else {
                let k = titleRead.next;
                if (tokens[k]?.type === 'punct' && tokens[k].value === ',') {
                  k++;
                  if (tokens[k]?.type === 'ident' &&
                      (k + 1 >= callEnd - 1 || (tokens[k + 1].type === 'punct' && tokens[k + 1].value === ','))) {
                    const ref = imports.get(tokens[k].value);
                    if (ref) {
                      const helper = extractRegistrations(ref.file, repoRoot, cache, nextVisited);
                      const sub = helper.exportedFns.get(ref.exported) || [];
                      for (const title of titles) {
                        for (const parts of sub) outPatterns.push([...describeStack, title, ...parts]);
                      }
                    }
                  } else {
                    for (const title of titles) {
                      scanBlock(k, callEnd - 1, [...describeStack, title], outPatterns);
                    }
                  }
                }
              }
              i = callEnd;
              continue;
            }
          }
        }
      }
      i++;
    }
  }

  scanBlock(0, tokens.length, [], patterns);
  const result = { patterns, exportedFns, exportedObjects: namedObjects };
  if (visited.size === 0) cache.registrations.set(fileData.full, result);
  return result;
}

function matchesRegisteredCase(caseName, patterns) {
  for (const parts of patterns) {
    const fullRegex = new RegExp('^' + parts.map(titlePatternToRegex).join(' ') + '$');
    if (fullRegex.test(caseName)) return true;
    // Some Jest/Detox entries record the leaf test title without the describe prefix.
    if (parts.length > 1) {
      const leaf = parts[parts.length - 1];
      const staticText = leaf.replace(/\x00|%[sdifjop#%]|\$[A-Za-z_][A-Za-z0-9_.]*/g, '').trim();
      if (staticText.length > 0) {
        const leafRegex = new RegExp('^' + titlePatternToRegex(leaf) + '$');
        if (leafRegex.test(caseName)) return true;
      }
    }
  }
  return false;
}

function checkEntryOnTree(entry, repoRoot, cache) {
  const id = parseIdentity(entry);
  const name = `${entry.kind} ${id.metric}: ${entry.test}`;
  const full = resolveRepoFile(repoRoot, id.file);
  if (!full) return `Budget target file not found (${id.file}) for ${name}`;

  if (id.metric === 'timeout') {
    const fileData = getFileData(id.file, repoRoot, cache);
    if (!verifyTimeoutOnLine(fileData, id.line, id.setting)) {
      return `Budget timeout setting "${id.setting}" not found at ${id.file}:${id.line} for ${name}`;
    }
    return null;
  }

  if (entry.kind === 'pgtap') return null;

  const { patterns } = extractRegistrations(id.file, repoRoot, cache);
  if (!matchesRegisteredCase(id.caseName, patterns)) {
    return `Unresolved runtime test case "${id.caseName}" in ${id.file} for ${name}`;
  }
  return null;
}

function sameMoveTarget(prev, next) {
  const prevId = parseIdentity(prev);
  const nextId = parseIdentity(next);
  if (prev.kind !== next.kind || prevId.metric !== nextId.metric || prev.scope !== next.scope) return false;
  if (prevId.metric === 'timeout') return prevId.setting === nextId.setting;
  if (prev.kind === 'pgtap') return prevId.file !== nextId.file;
  return (prevId.file !== nextId.file && prevId.caseName === nextId.caseName) ||
    (prevId.file === nextId.file && prevId.caseName !== nextId.caseName);
}

function hasExactCaseOnTree(entry, repoRoot, cache) {
  const id = parseIdentity(entry);
  if (id.metric !== 'runtime' || entry.kind === 'pgtap') {
    return checkEntryOnTree(entry, repoRoot, cache) === null;
  }
  const full = resolveRepoFile(repoRoot, id.file);
  if (!full) return false;
  const { patterns } = extractRegistrations(id.file, repoRoot, cache);
  return patterns.some(parts => {
    if (parts.some(p => /\x00|%[sdifjop#]|\$[A-Za-z_]/.test(p))) return false;
    return parts.join(' ') === id.caseName || (parts.length > 1 && parts[parts.length - 1] === id.caseName);
  });
}

function isMoveSourceRemoved(prev, next, repoRoot, cache) {
  const prevId = parseIdentity(prev);
  const nextId = parseIdentity(next);
  if (
    prev.kind !== 'pgtap' &&
    prevId.metric === 'runtime' &&
    prevId.file === nextId.file &&
    prevId.caseName !== nextId.caseName
  ) {
    // Same-file runtime case renames must not match any surviving registration,
    // including parameterized test.each or template-literal patterns.
    return checkEntryOnTree(prev, repoRoot, cache) !== null;
  }
  return !hasExactCaseOnTree(prev, repoRoot, cache);
}

function canIdentityMove(prev, next, repoRoot, cache) {
  if (!sameMoveTarget(prev, next)) return false;
  if (prev.issue !== next.issue || prev.cap_s !== next.cap_s || prev.expression !== next.expression) return false;
  if (next.expires > prev.expires) return false;
  const metric = next.metric ?? 'runtime';
  if (metric === 'runtime' && next.measured_s > prev.measured_s) return false;
  if (metric === 'timeout' && next.expression === undefined && next.configured_s > prev.configured_s) return false;
  // A valid move must remove the old target from the candidate tree.
  return isMoveSourceRemoved(prev, next, repoRoot, cache);
}

function matchIdentityMoves(removedList, addedList, repoRoot, cache) {
  const adj = addedList.map(next => {
    const edges = [];
    for (let r = 0; r < removedList.length; r++) {
      if (canIdentityMove(removedList[r], next, repoRoot, cache)) edges.push(r);
    }
    return edges;
  });

  const matchRemovedToAdded = new Array(removedList.length).fill(-1);
  const matchAddedToRemoved = new Array(addedList.length).fill(-1);

  function dfs(a, seen) {
    for (const r of adj[a]) {
      if (seen[r]) continue;
      seen[r] = true;
      if (matchRemovedToAdded[r] === -1 || dfs(matchRemovedToAdded[r], seen)) {
        matchRemovedToAdded[r] = a;
        matchAddedToRemoved[a] = r;
        return true;
      }
    }
    return false;
  }

  for (let a = 0; a < addedList.length; a++) {
    dfs(a, new Array(removedList.length).fill(false));
  }
  return matchAddedToRemoved;
}

function validateBudgets(candidateSource, baseSource, today, options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const current = readEntries(candidateSource);
  const base = baseSource === null ? null : readEntries(baseSource);
  const latestSeedExpiry = new Date(Date.parse(today) + maxSeedDays * dayMs)
    .toISOString().slice(0, 10);
  const cache = { files: new Map(), registrations: new Map() };

  for (const [, entry] of current) {
    const { test, kind, metric = 'runtime', expires } = entry;
    const name = `${kind} ${metric}: ${test}`;
    if (expires < today) throw new Error(`Expired budget (${expires}) for ${name}`);
    const treeError = checkEntryOnTree(entry, repoRoot, cache);
    if (treeError) throw new Error(treeError);
    if (base === null && expires > latestSeedExpiry) {
      throw new Error(`Seed budget exceeds 30 days for ${name}`);
    }
  }

  if (base === null) return current.size;

  const added = [];
  for (const [key, entry] of current) {
    const { test, kind, metric = 'runtime', expires } = entry;
    const name = `${kind} ${metric}: ${test}`;
    const previous = base.get(key);
    if (!previous) {
      added.push(entry);
      continue;
    }
    const measurementChanged = ['scope', 'measured_s', 'configured_s', 'expression', 'cap_s', 'issue']
      .some(field => entry[field] !== previous[field]);
    if (measurementChanged || expires > previous.expires) {
      throw new Error(`Budget measurements changed or expiry extended for ${name}`);
    }
  }

  if (added.length > 0) {
    const removed = [];
    for (const [key, entry] of base) {
      if (!current.has(key)) removed.push(entry);
    }
    const matched = matchIdentityMoves(removed, added, repoRoot, cache);
    for (let i = 0; i < added.length; i++) {
      if (matched[i] !== -1) continue;
      const entry = added[i];
      const name = `${entry.kind} ${entry.metric ?? 'runtime'}: ${entry.test}`;
      const loosenedMove = removed.some(prev =>
        sameMoveTarget(prev, entry) &&
        prev.issue === entry.issue &&
        isMoveSourceRemoved(prev, entry, repoRoot, cache) &&
        !canIdentityMove(prev, entry, repoRoot, cache)
      );
      if (loosenedMove) {
        throw new Error(`Budget measurements changed or expiry extended for ${name}`);
      }
      throw new Error(`Added budget for ${name}`);
    }
  }

  return current.size;
}

if (require.main === module) {
  try {
    const candidate = readFileSync(budgetFile, 'utf8');
    const base = targetBase();
    const baseFile = git(['ls-tree', '--name-only', base, '--', budgetFile])
      ? git(['show', `${base}:${budgetFile}`])
      : null;
    const count = validateBudgets(candidate, baseFile, new Date().toISOString().slice(0, 10), { repoRoot: process.cwd() });
    console.log(`Checked ${count} test budgets`);
  } catch (error) {
    console.error(`${budgetFile}: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { validateBudgets };
