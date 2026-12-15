'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const UNIT_ROOT = path.join(REPO_ROOT, 'tests', 'unit');
const UNIT_TEST_FILE_RE = /\.(?:test|spec)\.(?:js|ts|tsx)$/;

const PG_IMPORT_RE = /(?:\brequire\s*\(\s*['"]pg['"]\s*\)|\bfrom\s+['"]pg['"])/;
const PG_MOCK_RE = /\b(?:jest|vi)\.mock\s*\(\s*['"]pg['"]/;
const PG_CLIENT_OR_POOL_NEW_RE = /\bnew\s+(?:Pool|Client)\s*\(/;
const WAIT_FOR_TIMEOUT_RE = /\bpage\.waitForTimeout\s*\(/;

function listUnitTestFiles(dir = UNIT_ROOT) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && UNIT_TEST_FILE_RE.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }
  return files.sort();
}

function stripCommentsAndStrings(source) {
  let noComments = '';
  let noCommentsOrStrings = '';
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          noComments += '\n';
          noCommentsOrStrings += '\n';
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      noComments += ch;
      noCommentsOrStrings += ch;
      i += 1;
      while (i < len) {
        const cur = source[i];
        if (cur === '\\' && i + 1 < len) {
          noComments += cur + source[i + 1];
          noCommentsOrStrings += '  ';
          i += 2;
          continue;
        }
        if (cur === quote) {
          noComments += cur;
          noCommentsOrStrings += cur;
          i += 1;
          break;
        }
        noComments += cur;
        noCommentsOrStrings += cur === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    noComments += ch;
    noCommentsOrStrings += ch;
    i += 1;
  }

  return { noComments, noCommentsOrStrings };
}

function stripMockCalls(code) {
  const mockStartRe = /\b(?:jest|vi)\.mock\s*\(/g;
  let result = '';
  let lastIndex = 0;
  let match;

  while ((match = mockStartRe.exec(code)) !== null) {
    const openParenIndex = match.index + match[0].length - 1;
    let depth = 0;
    let i = openParenIndex;
    while (i < code.length) {
      if (code[i] === '(') depth += 1;
      else if (code[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
    result += code.slice(lastIndex, match.index);
    lastIndex = i;
    mockStartRe.lastIndex = i;
  }

  result += code.slice(lastIndex);
  return result;
}

function scanUnitTestSource(source) {
  const violations = [];
  const { noComments, noCommentsOrStrings } = stripCommentsAndStrings(source);
  const hasPgMock = PG_MOCK_RE.test(noComments);

  if (PG_IMPORT_RE.test(noComments) && !hasPgMock) {
    violations.push('unmocked pg import (move DB-backed tests to tests/integration/ or mock pg with jest.mock)');
  }

  const outsideMockCalls = stripMockCalls(noCommentsOrStrings);
  if (PG_CLIENT_OR_POOL_NEW_RE.test(outsideMockCalls)) {
    violations.push('direct new Pool(...) or new Client(...) outside jest.mock (Tier 1 unit tests must be pure in-memory)');
  }

  if (WAIT_FOR_TIMEOUT_RE.test(noCommentsOrStrings)) {
    violations.push('page.waitForTimeout(...) call forbidden in unit tests');
  }

  return violations;
}

describe('Unit Jest runtime environment isolation', () => {
  const runnerPaths = {
    GITHUB_ENV: 'env',
    GITHUB_OUTPUT: 'output',
    GITHUB_STATE: 'state',
    GITHUB_STEP_SUMMARY: 'summary',
    MASARX_RUNTIME_LEASE_DIR: 'lease',
  };
  const unrelated = { NODE_ENV: 'test' };
  let replacement;

  // Exercise the configured beforeEach and afterEach hooks around a single test.
  beforeAll(() => {
    replacement = jest.replaceProperty(process, 'env', { ...unrelated, ...runnerPaths });
  });

  test('clears runner and lease paths before and after each test', () => {
    expect(process.env).toEqual(unrelated);
    Object.assign(process.env, runnerPaths);
  });

  afterAll(() => {
    const remaining = process.env;
    replacement.restore();
    expect(remaining).toEqual(unrelated);
  });
});

describe('Tier 1 unit-layer purity guard', () => {
  test('all tests/unit files are pure in-memory without unmocked pg, Pool/Client, or page.waitForTimeout', () => {
    const files = listUnitTestFiles();
    expect(files.length).toBeGreaterThan(0);

    const failures = [];
    for (const filePath of files) {
      const relPath = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
      const source = fs.readFileSync(filePath, 'utf8');
      const violations = scanUnitTestSource(source);
      for (const reason of violations) {
        failures.push(`${relPath}: ${reason}`);
      }
    }

    expect(failures).toEqual([]);
  });

  test('detects unmocked pg imports, direct Pool/Client instantiation, and page.waitForTimeout', () => {
    expect(scanUnitTestSource("const { Pool } = require('pg');")).toHaveLength(1);
    expect(scanUnitTestSource("import { Client } from 'pg';")).toHaveLength(1);
    expect(scanUnitTestSource("jest.mock('pg', () => ({ Pool: jest.fn() }));\nconst { Pool } = require('pg');")).toEqual([]);
    expect(scanUnitTestSource('const pool = new Pool({ connectionString: url });')).toHaveLength(1);
    expect(scanUnitTestSource('const client = new Client(cfg);')).toHaveLength(1);
    expect(scanUnitTestSource("jest.mock('pg', () => ({ Pool: () => new Pool() }));")).toEqual([]);
    expect(scanUnitTestSource('await page.waitForTimeout(50);')).toHaveLength(1);
    expect(scanUnitTestSource("const sample = 'await page.waitForTimeout(50);';")).toEqual([]);
  });
});
