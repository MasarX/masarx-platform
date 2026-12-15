/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const repoRoot = process.cwd();
const configPath = 'config/lint/frontend-lint.json';

function failConfig(message) {
  console.error(`[lint:frontend] ${configPath}: ${message}`);
  process.exit(1);
}

function readConfigFile(relativePath, field) {
  const file = path.join(repoRoot, relativePath);
  const label = field ? `${field} (${JSON.stringify(relativePath)}): ` : '';
  try {
    if (!fs.statSync(file).isFile()) failConfig(`${label}Expected a regular file.`);
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    failConfig(`${label}Unable to read file (${error.code || error.name}).`);
  }
}

function validateObject(value, field, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    failConfig(`${field || 'root'} must be an object.`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      failConfig(`${field ? `${field}.` : ''}${key} is an unknown field.`);
    }
  }
}

function mapStringEntries(value, field, parseEntry) {
  if (!Array.isArray(value)) failConfig(`${field} must be an array.`);
  return value.map((entry, index) => {
    const label = `${field}[${index}]`;
    if (typeof entry !== 'string' || !entry.trim()) {
      failConfig(`${label} must be a non-empty string.`);
    }
    return parseEntry(entry, label);
  });
}

function compilePattern(pattern, label) {
  try {
    return new RegExp(pattern);
  } catch {
    failConfig(`${label} must be a valid regular expression.`);
  }
}

function readPlaywrightConfig(file, label) {
  if (file !== file.trim() || /[\\:]/.test(file)
      || file.split('/').some((part) => !part || part === '.' || part === '..')) {
    failConfig(`${label} must be a repository-relative file path.`);
  }
  return readConfigFile(file, label);
}

function loadConfig() {
  const raw = readConfigFile(configPath);
  let policy;
  try {
    policy = JSON.parse(raw);
  } catch {
    failConfig('Invalid JSON.');
  }
  validateObject(policy, '', ['ignore', 'playwrightConfigs', 'allow', 'allowFromReceivers']);
  const allowRules = ['from', 'supabaseUrl', 'serviceRole', 'appContextImport'];
  validateObject(policy.allow, 'allow', allowRules);

  const ignoreMatchers = mapStringEntries(policy.ignore, 'ignore', compilePattern);
  const allowMatchers = Object.fromEntries(allowRules.map((rule) => [
    rule, mapStringEntries(policy.allow[rule], `allow.${rule}`, compilePattern),
  ]));
  const allowFromReceivers = mapStringEntries(policy.allowFromReceivers, 'allowFromReceivers', (receiver, label) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(receiver)) failConfig(`${label} must be an identifier.`);
    return receiver;
  });
  const playwrightConfigSources = mapStringEntries(
    policy.playwrightConfigs, 'playwrightConfigs', readPlaywrightConfig
  );
  if (!playwrightConfigSources.length) failConfig('playwrightConfigs must contain at least one file.');

  return { ignoreMatchers, allowMatchers, allowFromReceivers, playwrightConfigSources };
}

const { ignoreMatchers, allowMatchers, allowFromReceivers, playwrightConfigSources } = loadConfig();

const scanArgs = process.argv.slice(2).filter((arg) => arg && !arg.startsWith('-'));
const scanRoots = (scanArgs.length ? scanArgs : ['apps', 'packages'])
  .map((dir) => (path.isAbsolute(dir) ? dir : path.join(repoRoot, dir)))
  .filter((dir) => fs.existsSync(dir));

const allowedExtensions = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const ignoredDirs = new Set([
  '.git',
  '.cache',
  '.eas',
  '.expo',
  '.expo-shared',
  '.next',
  '.parcel-cache',
  '.storybook',
  '.turbo',
  '.vite',
  '.vercel',
  'build',
  'dist',
  'coverage',
  'node_modules',
  'out',
]);

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function isIgnoredPath(relPath) {
  return ignoreMatchers.some((re) => re.test(relPath));
}

function isRuleAllowed(rule, relPath) {
  return allowMatchers[rule].some((re) => re.test(relPath));
}

function getLineAndColumn(content, index) {
  const slice = content.slice(0, index);
  const lines = slice.split(/\r?\n/);
  const line = lines.length;
  const column = lines[lines.length - 1].length + 1;
  return { line, column };
}

function getReceiverIdentifier(content, dotIndex) {
  let i = dotIndex - 1;
  while (i >= 0 && /\s/.test(content[i])) i -= 1;
  if (i < 0 || !/[A-Za-z0-9_$]/.test(content[i])) return '';
  let end = i;
  while (i >= 0 && /[A-Za-z0-9_$]/.test(content[i])) i -= 1;
  return content.slice(i + 1, end + 1);
}

function resolveImportTarget(importerFile, importPath) {
  const base = path.resolve(path.dirname(importerFile), importPath);
  const candidateFiles = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
    path.join(base, 'index.js'),
    path.join(base, 'index.jsx'),
    path.join(base, 'index.mjs'),
    path.join(base, 'index.cjs'),
  ];
  return candidateFiles.some((candidate) => fs.existsSync(candidate));
}

function collectFiles(dir, relBase, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.join(relBase, entry.name));
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) continue;
      if (isIgnoredPath(rel)) continue;
      collectFiles(full, rel, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!allowedExtensions.has(path.extname(entry.name))) continue;
    if (isIgnoredPath(rel)) continue;
    out.push({ full, rel });
  }
}

const violations = [];

function addSimpleViolation(rule, relPath, detail) {
  violations.push({ rule, relPath, line: 1, column: 1, detail });
}

function addViolation(rule, relPath, index, content, detail) {
  const { line, column } = getLineAndColumn(content, index);
  violations.push({ rule, relPath, line, column, detail });
}

function lintFile(file) {
  const content = fs.readFileSync(file.full, 'utf8');

  if (!isRuleAllowed('supabaseUrl', file.rel)) {
    const supabaseUrlRegex = /https?:\/\/[a-z0-9-]+\.supabase\.co/gi;
    let match;
    while ((match = supabaseUrlRegex.exec(content))) {
      addViolation('supabaseUrl', file.rel, match.index, content, match[0]);
    }
  }

  if (!isRuleAllowed('serviceRole', file.rel)) {
    const serviceRoleRegex = /service[_-]?role|SUPABASE_SERVICE_ROLE/gi;
    let match;
    while ((match = serviceRoleRegex.exec(content))) {
      addViolation('serviceRole', file.rel, match.index, content, match[0]);
    }
  }

  if (!isRuleAllowed('from', file.rel)) {
    const fromRegex = /\.\s*from\s*\(/g;
    let match;
    while ((match = fromRegex.exec(content))) {
      const receiver = getReceiverIdentifier(content, match.index);
      if (allowFromReceivers.includes(receiver)) continue;
      addViolation('from', file.rel, match.index, content, receiver || '.from');
    }
  }

  if (!isRuleAllowed('appContextImport', file.rel)) {
    const appContextImportRegex = /from\s+["'](\.{1,2}\/[^"']*app-context)["']/g;
    let match;
    while ((match = appContextImportRegex.exec(content))) {
      const importPath = match[1];
      if (!resolveImportTarget(file.full, importPath)) {
        addViolation(
          'appContextImport',
          file.rel,
          match.index,
          content,
          `Unresolved app-context import: ${importPath}`
        );
      }
    }
  }
}

const files = [];
for (const root of scanRoots) {
  const stat = fs.statSync(root);
  const relBase = toPosix(path.relative(repoRoot, root));
  if (stat.isDirectory()) {
    collectFiles(root, relBase, files);
    continue;
  }
  if (!stat.isFile()) continue;
  if (!allowedExtensions.has(path.extname(root))) continue;
  if (isIgnoredPath(relBase)) continue;
  files.push({ full: root, rel: relBase });
}

for (const file of files) {
  lintFile(file);
}

function collectSpecFiles(dir, relBase, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.join(relBase, entry.name));
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) continue;
      collectSpecFiles(full, rel, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.spec\.(ts|tsx)$/.test(entry.name)) continue;
    out.push({ full, rel });
  }
}

function parsePlaywrightTestMatchPatterns(configContent) {
  const patterns = [];
  const regexLiteral = /testMatch\s*:\s*\/((?:\\\/|[^/])+)\/([gimsuy]*)/g;
  let match;
  while ((match = regexLiteral.exec(configContent))) {
    try {
      patterns.push(new RegExp(match[1], match[2]));
    } catch (err) {
      console.warn(
        `[lint:frontend] Failed to parse playwright testMatch regex: /${match[1]}/${match[2]}`
      );
    }
  }
  return patterns;
}

function lintPlaywrightCoverage() {
  const e2eRoot = path.join(repoRoot, 'tests', 'e2e');
  if (!fs.existsSync(e2eRoot)) return;

  const patterns = parsePlaywrightTestMatchPatterns(playwrightConfigSources.join('\n'));
  if (!patterns.length) {
    addSimpleViolation(
      'playwrightTestMatch',
      configPath,
      'No project testMatch patterns found; E2E suite may be silently incomplete.'
    );
    return;
  }

  const specFiles = [];
  collectSpecFiles(e2eRoot, toPosix(path.relative(repoRoot, e2eRoot)), specFiles);

  for (const file of specFiles) {
    const matched = patterns.some((pattern) => pattern.test(file.rel));
    if (!matched) {
      addSimpleViolation(
        'playwrightTestMatch',
        file.rel,
        'E2E spec is not matched by any Playwright project testMatch; rename it to a supported prefix (e.g. console.*, portal.*, a11y.*, action.*, navigation.*, logging.*, labels.*).'
      );
    }
  }
}

lintPlaywrightCoverage();

if (violations.length) {
  console.error('[lint:frontend] Violations detected:');
  for (const v of violations) {
    console.error(`- ${v.rule} ${v.relPath}:${v.line}:${v.column} ${v.detail}`);
  }
  console.error(`[lint:frontend] ${violations.length} issue(s) found.`);
  process.exit(1);
}

async function finish() {
  if (scanArgs.length === 0) {
    const { ESLint } = require('eslint');
    const { requireTimingReasons } = await import('../../config/lint/eslint-test-timing.mjs');
    const timingExtensionRe = /\.(?:js|jsx|cjs|mjs|ts|tsx|cts|mts)$/;
    const timingSubdirRe = /^(?:apps|packages|tooling|supabase)\/(?:.*\/)?(?:test|tests|__tests__|e2e)\//;
    const timingTestSuffixRe = /\.(?:test|spec|e2e)\.(?:js|jsx|cjs|mjs|ts|tsx|cts|mts)$/;
    const timingJestConfigRe = /^config\/tooling\/jest[^/]*\.(?:js|cjs|mjs|ts)$/;
    // Fast pre-filter covering every identifier/pattern checked by the 3 no-restricted-syntax
    // selectors in config/lint/eslint-test-timing.mjs (waitForTimeout, setTimeout, sleep*/delay*/pause*,
    // settle, and expect/expect.soft paired with await ...count()).
    const timingDirectRe = /\b(?:waitForTimeout|setTimeout|sleep(?:Ms|For|UntilNextRun)?|delay(?:Ms|For)?|pause(?:Ms|For)?|settle)\b/;
    const timingAwaitRe = /\bawait\b/;
    const timingExpectRe = /\bexpect\b/;
    const timingCountRe = /(?:\.\s*count\b|['"]count['"])/;
    const timingIgnoreDirs = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', '.vitest']);

    const timingCandidates = [];
    const walkTimingFiles = (dirPath, relPrefix) => {
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const name = entry.name;
        const full = path.join(dirPath, name);
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        if (entry.isDirectory()) {
          if (timingIgnoreDirs.has(name)) continue;
          walkTimingFiles(full, rel);
          continue;
        }
        if (!entry.isFile() || !timingExtensionRe.test(name)) continue;
        const matchesScope = rel.startsWith('tests/')
          || timingSubdirRe.test(rel)
          || timingTestSuffixRe.test(name)
          || timingJestConfigRe.test(rel);
        if (!matchesScope) continue;
        const content = fs.readFileSync(full, 'utf8');
        if (timingDirectRe.test(content)
          || (timingAwaitRe.test(content) && timingExpectRe.test(content) && timingCountRe.test(content))) {
          timingCandidates.push(rel);
        }
      }
    };
    walkTimingFiles(repoRoot, '');

    if (timingCandidates.length > 0) {
      const eslint = new ESLint({
        cwd: repoRoot,
        overrideConfigFile: 'config/lint/eslint-test-timing.mjs',
        errorOnUnmatchedPattern: false,
      });
      const results = requireTimingReasons(await eslint.lintFiles(timingCandidates));
      const formatter = await eslint.loadFormatter('stylish');
      const output = await formatter.format(results);
      if (output) process.stdout.write(output);
      if (results.some(({ errorCount }) => errorCount > 0)) {
        process.exitCode = 1;
        return;
      }
    }
    console.log('[lint:frontend] Test timing OK');
  }

  console.log('[lint:frontend] OK');
}

finish().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
