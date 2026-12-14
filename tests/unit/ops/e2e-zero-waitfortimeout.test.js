const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '../../..');

const TARGET_DIRS = [
  'tests/e2e',
  'tests/fieldops-e2e',
  'tests/landing-e2e',
  'apps/console-v2/tests',
  'apps/console-v2/scripts',
];

const SOURCE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.cjs',
  '.mjs',
  '.ts',
  '.tsx',
  '.cts',
  '.mts',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'build',
  '__screenshots__',
]);

const WAIT_FOR_TIMEOUT_CALL_RE = /\bwaitForTimeout\s*\(|\[['"]waitForTimeout['"]\]\s*\(/;
const ESLINT_DISABLE_RESTRICTED_RE = /eslint-disable(?:-next-line|-line)?[^\n]*\bno-restricted-syntax\b/;
const WAIT_FOR_TIMEOUT_WORD_RE = /\bwaitForTimeout\b/;

function collectSourceFiles(dirPath, out = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(fullPath);
    }
  }
  return out;
}

function scanWaitForTimeoutViolations() {
  const files = [];
  for (const relDir of TARGET_DIRS) {
    const absDir = path.join(REPO_ROOT, relDir);
    if (!fs.existsSync(absDir)) {
      throw new Error(`Expected E2E/script directory to exist: ${relDir}`);
    }
    collectSourceFiles(absDir, files);
  }

  const violations = [];
  for (const filePath of files) {
    const relPath = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (WAIT_FOR_TIMEOUT_CALL_RE.test(line)) {
        violations.push(`${relPath}:${i + 1}: waitForTimeout call: ${line.trim()}`);
      }
      if (ESLINT_DISABLE_RESTRICTED_RE.test(line)) {
        const nearby = [line, lines[i + 1] || '', lines[i + 2] || ''].join('\n');
        if (WAIT_FOR_TIMEOUT_WORD_RE.test(nearby)) {
          violations.push(
            `${relPath}:${i + 1}: eslint-disable no-restricted-syntax around waitForTimeout: ${line.trim()}`,
          );
        }
      }
    }
  }

  return { fileCount: files.length, violations };
}

test('E2E suites and console-v2 Playwright scripts contain zero waitForTimeout calls or bypasses', () => {
  const { fileCount, violations } = scanWaitForTimeoutViolations();
  expect(fileCount).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});
