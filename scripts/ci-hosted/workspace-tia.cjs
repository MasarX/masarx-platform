'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.cjs', '.mjs', '.json'];
const SCANNABLE_FILE_RE = /\.[cm]?[jt]sx?$/i;
const UNIT_TEST_RE = /^tests\/(?:unit|quality)\/.+\.test\.[cm]?[jt]sx?$/i;
const UI_TEST_RE = /^tests\/ui\/.+\.test\.[cm]?[jt]sx?$/i;
const CONSOLE_V2_TEST_RE = /^apps\/console-v2\/.+\.test\.[cm]?[jt]sx?$/i;

// Fail-closed global triggers: lockfiles, shared configs, workflows, CI scripts, manifests.
const GLOBAL_TRIGGER_PATTERNS = Object.freeze([
  /^tests\/integration\//,
  /^(?:\.github|scripts\/ci-hosted|config|packages)\/|(?:^|\/)\.yarn\//,
  /(?:^|\/)(?:[^/]*manifest[^/]*\.(?:jsonc?|ya?ml|toml|xml)|(?:package|project|deno|composer)\.jsonc?|[^/]+\.webmanifest)$/i,
  /(?:^|\/)(?:[^/]+\.lock(?:\.[^/]+)?|(?:[^/]+-)?lock\.[^/]+|bun\.lockb|npm-shrinkwrap\.json|pnpm-workspace\.ya?ml)$/i,
  /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.[^/]+)?|\.pnpmfile\.[^/]+|\.gitattributes|\.nvmrc|\.node-version|cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|gemfile|go\.(?:mod|sum))$/i,
  /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/i,
  /(?:^|\/)(?:jest|vitest|babel|swc)\.config\.[cm]?[jt]s$/i,
]);

const INERT_NON_CODE_PATTERNS = Object.freeze([
  /^docs\//i,
  /^[^/]+\.md$/i,
  /^tests\/speed-e2e\//,
  /^tests\/fixtures\/builders\/webhook\.js$/,
]);

// Selection Escape hook: narrow static edges from source/asset paths (exact or trailing-'/' prefix)
// to owner test/module paths when a non-import dependency is discovered.
const EXTRA_OWNERS = Object.freeze({});
const EXTRA_OWNERS_CONFIG_REL = 'config/ci/tia-extra-owners.json';

function loadExtraOwners(root = process.cwd()) {
  const configPath = path.join(root, EXTRA_OWNERS_CONFIG_REL);
  if (!fs.existsSync(configPath)) return EXTRA_OWNERS;
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${EXTRA_OWNERS_CONFIG_REL} must be a JSON object`);
  }
  const map = {};
  for (const [rawKey, rawOwners] of Object.entries(parsed)) {
    const key = toPosix(rawKey);
    if (!key || !Array.isArray(rawOwners) || rawOwners.length === 0) {
      throw new Error(`Invalid extra_owners entry for ${rawKey}`);
    }
    const owners = rawOwners.map(toPosix).filter(Boolean);
    if (owners.length !== rawOwners.length) {
      throw new Error(`Empty owner path in extra_owners entry for ${rawKey}`);
    }
    map[key] = owners;
  }
  return map;
}

function resolveExtraOwners(file, extraOwners) {
  if (!extraOwners || typeof extraOwners !== 'object') return [];
  const matched = [];
  for (const [key, owners] of Object.entries(extraOwners)) {
    const normalizedKey = toPosix(key);
    if (!normalizedKey || !Array.isArray(owners)) continue;
    const isMatch = normalizedKey.endsWith('/')
      ? file.startsWith(normalizedKey)
      : file === normalizedKey;
    if (isMatch) {
      for (const owner of owners) {
        const normalizedOwner = toPosix(owner);
        if (normalizedOwner) matched.push(normalizedOwner);
      }
    }
  }
  return [...new Set(matched)];
}
// Non-backtracking specifier matchers (keeps full-repo scan <400ms vs multi-second backtracking).
const IMPORT_SPECIFIER_RE = /(?:from\s+|^\s*import\s+|require(?:\.resolve)?\s*\(\s*|import\s*\(\s*|jest\.(?:mock|doMock|unmock|requireActual)\s*\(\s*)['"]([^'"\r\n]+)['"]/gm;

function toPosix(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isGlobalTrigger(filePath) {
  const normalized = toPosix(filePath);
  return GLOBAL_TRIGGER_PATTERNS.some(pattern => pattern.test(normalized));
}

function gitChangedPaths(base, { cwd = process.cwd(), read = execFileSync } = {}) {
  if (!/^[a-f0-9]{40}$/.test(base || '')) {
    throw new Error('Invalid change-selection base SHA');
  }
  const raw = read('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30000,
  });
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  if (text && !text.endsWith('\0')) throw new Error('Incomplete changed path list');
  return text ? text.slice(0, -1).split('\0').map(toPosix) : [];
}

function resolveGitBase(ref = 'HEAD^1', { cwd = process.cwd(), read = execFileSync } = {}) {
  const out = read('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(out)) throw new Error(`Invalid git base resolved from ${ref}`);
  return out;
}

function buildWorkspaceGraph(root = process.cwd()) {
  const rootPkgPath = path.join(root, 'package.json');
  const workspaces = new Map(); // dir -> { name, dir, deps: Set<string> }
  const byName = new Map(); // pkgName -> dir
  if (!fs.existsSync(rootPkgPath)) {
    return { workspaces, byName, reverseDeps: new Map() };
  }
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const patterns = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];

  for (const pattern of patterns) {
    const clean = toPosix(pattern).replace(/\/\*$/, '');
    const parentDir = path.join(root, clean);
    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) continue;
    const entries = pattern.endsWith('/*')
      ? fs.readdirSync(parentDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => `${clean}/${e.name}`)
      : [clean];
    for (const relDir of entries) {
      const pkgPath = path.join(root, relDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      } catch {
        continue;
      }
      const name = String(manifest.name || relDir).trim();
      const rawDeps = new Set([
        ...Object.keys(manifest.dependencies || {}),
        ...Object.keys(manifest.devDependencies || {}),
        ...Object.keys(manifest.peerDependencies || {}),
        ...Object.keys(manifest.optionalDependencies || {}),
      ]);
      workspaces.set(relDir, { name, dir: relDir, rawDeps, deps: new Set() });
      byName.set(name, relDir);
    }
  }

  const reverseDeps = new Map(); // dir -> Set<dependentDir>
  for (const dir of workspaces.keys()) reverseDeps.set(dir, new Set());
  for (const [dir, meta] of workspaces.entries()) {
    for (const depName of meta.rawDeps) {
      const depDir = byName.get(depName);
      if (depDir && depDir !== dir) {
        meta.deps.add(depDir);
        reverseDeps.get(depDir).add(dir);
      }
    }
  }
  return { workspaces, byName, reverseDeps };
}

function findAffectedWorkspaces(changedFiles, graph) {
  const direct = new Set();
  for (const file of changedFiles) {
    const normalized = toPosix(file);
    for (const dir of graph.workspaces.keys()) {
      if (normalized === dir || normalized.startsWith(`${dir}/`)) {
        direct.add(dir);
      }
    }
  }
  const affected = new Set(direct);
  const queue = [...direct];
  while (queue.length) {
    const current = queue.shift();
    for (const dependent of graph.reverseDeps.get(current) || []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return [...affected].sort();
}

function loadTsPathAliases(root) {
  const aliases = [];
  const tsconfigPath = path.join(root, 'tsconfig.base.json');
  if (!fs.existsSync(tsconfigPath)) return aliases;
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    const parsed = JSON.parse(raw);
    const paths = parsed?.compilerOptions?.paths || {};
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets) || !targets.length) continue;
      if (pattern.endsWith('/*')) {
        aliases.push({
          prefix: pattern.slice(0, -1),
          targets: targets.map(t => toPosix(t).replace(/\*$/, '')),
        });
      } else {
        aliases.push({
          exact: pattern,
          targets: targets.map(t => toPosix(t)),
        });
      }
    }
  } catch {
    // Ignore malformed optional tsconfig; fail-closed fallback still applies.
  }
  return aliases;
}

function extractSpecifiers(source) {
  const specifiers = new Set();
  IMPORT_SPECIFIER_RE.lastIndex = 0;
  let match;
  while ((match = IMPORT_SPECIFIER_RE.exec(source)) !== null) {
    if (match[1]) specifiers.add(match[1]);
  }
  return [...specifiers];
}

function listTrackedFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter(Boolean).map(toPosix);
  } catch {
    const results = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.tmp') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else results.push(toPosix(path.relative(root, full)));
      }
    };
    walk(root);
    return results;
  }
}

function resolveImportTarget(fromFile, specifier, trackedSet, { aliases, workspaceByName }) {
  const candidates = [];
  if (specifier.startsWith('.')) {
    const base = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier)));
    candidates.push(base);
  } else {
    if (specifier.startsWith('@/') && fromFile.startsWith('apps/console-v2/')) {
      candidates.push(`apps/console-v2/src/${specifier.slice(2)}`);
    }
    for (const alias of aliases) {
      if (alias.exact && specifier === alias.exact) {
        candidates.push(...alias.targets);
      } else if (alias.prefix && specifier.startsWith(alias.prefix)) {
        const rest = specifier.slice(alias.prefix.length);
        for (const target of alias.targets) candidates.push(toPosix(`${target}${rest}`));
      }
    }
    for (const [pkgName, dir] of workspaceByName.entries()) {
      if (specifier === pkgName) {
        candidates.push(`${dir}/src/index`, `${dir}/index`);
      } else if (specifier.startsWith(`${pkgName}/`)) {
        const sub = specifier.slice(pkgName.length + 1);
        candidates.push(`${dir}/${sub}`, `${dir}/src/${sub}`);
      }
    }
  }

  for (const candidate of candidates) {
    const clean = toPosix(candidate).replace(/\.(?:js|jsx|mjs|cjs)$/, match => (trackedSet.has(candidate) ? match : ''));
    if (trackedSet.has(candidate)) return candidate;
    for (const ext of SOURCE_EXTENSIONS) {
      if (trackedSet.has(clean + ext)) return clean + ext;
      if (trackedSet.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
    }
  }
  return null;
}

function buildImportGraph(root = process.cwd(), trackedFiles = null) {
  const files = trackedFiles || listTrackedFiles(root);
  const trackedSet = new Set(files);
  const workspaceGraph = buildWorkspaceGraph(root);
  const aliases = loadTsPathAliases(root);
  const reverseImports = new Map(); // importedFile -> Set<importerFile>

  for (const file of files) {
    if (!SCANNABLE_FILE_RE.test(file)) continue;
    const fullPath = path.join(root, file);
    if (!fs.existsSync(fullPath)) continue;
    let source;
    try {
      source = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    for (const specifier of extractSpecifiers(source)) {
      const target = resolveImportTarget(file, specifier, trackedSet, {
        aliases,
        workspaceByName: workspaceGraph.byName,
      });
      if (!target || target === file) continue;
      let dependents = reverseImports.get(target);
      if (!dependents) {
        dependents = new Set();
        reverseImports.set(target, dependents);
      }
      dependents.add(file);
    }
  }

  return { files, trackedSet, workspaceGraph, reverseImports };
}

function analyzeImpact(changedFiles, { root = process.cwd(), event = 'pull_request', graph = null, extra_owners: extraOwnersOpt = null } = {}) {
  if (!Array.isArray(changedFiles) || event !== 'pull_request') {
    return {
      mode: 'full',
      globalTrigger: true,
      reason: !Array.isArray(changedFiles) ? 'changed_files_unavailable' : `non_pr_event:${event}`,
      affectedWorkspaces: [],
      affectedUnitTests: [],
      affectedUiTests: [],
      affectedConsoleV2Tests: [],
      unmappedFiles: [],
    };
  }

  let extraOwners;
  try {
    extraOwners = extraOwnersOpt ?? loadExtraOwners(root);
  } catch (err) {
    return {
      mode: 'full',
      globalTrigger: true,
      reason: `invalid_extra_owners:${err.message}`,
      affectedWorkspaces: [],
      affectedUnitTests: [],
      affectedUiTests: [],
      affectedConsoleV2Tests: [],
      unmappedFiles: [],
    };
  }

  const normalized = [...new Set(changedFiles.map(toPosix).filter(Boolean))];
  if (normalized.length === 0) {
    return {
      mode: 'tia',
      globalTrigger: false,
      reason: 'no_changed_files',
      affectedWorkspaces: [],
      affectedUnitTests: [],
      affectedUiTests: [],
      affectedConsoleV2Tests: [],
      unmappedFiles: [],
    };
  }

  // Fast-path global triggers BEFORE walking the repo-wide import graph (<20ms).
  const globalFiles = normalized.filter(isGlobalTrigger);
  if (globalFiles.length > 0) {
    const workspaceGraph = graph ? graph.workspaceGraph : buildWorkspaceGraph(root);
    return {
      mode: 'full',
      globalTrigger: true,
      reason: `global_trigger:${globalFiles[0]}`,
      affectedWorkspaces: findAffectedWorkspaces(normalized, workspaceGraph),
      affectedUnitTests: [],
      affectedUiTests: [],
      affectedConsoleV2Tests: [],
      unmappedFiles: [],
    };
  }

  const built = graph || buildImportGraph(root);
  const affectedWorkspaces = findAffectedWorkspaces(normalized, built.workspaceGraph);

  // Seed extra_owners Selection Escape edges (fail open if a declared owner is missing).
  const extraOwnedFiles = new Set();
  const visited = new Set(normalized);
  const queue = [...normalized];
  for (const file of normalized) {
    const owners = resolveExtraOwners(file, extraOwners);
    if (!owners.length) continue;
    for (const owner of owners) {
      if (!built.trackedSet.has(owner)) {
        return {
          mode: 'full',
          globalTrigger: false,
          reason: `missing_extra_owner:${owner}`,
          affectedWorkspaces,
          affectedUnitTests: [],
          affectedUiTests: [],
          affectedConsoleV2Tests: [],
          unmappedFiles: [file],
        };
      }
      if (!visited.has(owner)) {
        visited.add(owner);
        queue.push(owner);
      }
    }
    extraOwnedFiles.add(file);
  }

  // Transitive BFS over the reverse import graph.
  while (queue.length) {
    const current = queue.shift();
    for (const importer of built.reverseImports.get(current) || []) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  const affectedUnitTests = [...visited].filter(f => UNIT_TEST_RE.test(f)).sort();
  const affectedUiTests = [...visited].filter(f => UI_TEST_RE.test(f)).sort();
  const affectedConsoleV2Tests = [...visited].filter(f => CONSOLE_V2_TEST_RE.test(f)).sort();

  // Fail closed if any changed non-inert code file has zero test coverage in the import graph.
  const unmappedFiles = normalized.filter(file => {
    if (INERT_NON_CODE_PATTERNS.some(re => re.test(file))) return false;
    if (UNIT_TEST_RE.test(file) || UI_TEST_RE.test(file) || CONSOLE_V2_TEST_RE.test(file)) return false;
    if (extraOwnedFiles.has(file)) return false;
    const directImporters = built.reverseImports.get(file);
    return !directImporters || directImporters.size === 0;
  });

  if (unmappedFiles.length > 0) {
    return {
      mode: 'full',
      globalTrigger: false,
      reason: `unmapped_source:${unmappedFiles[0]}`,
      affectedWorkspaces,
      affectedUnitTests,
      affectedUiTests,
      affectedConsoleV2Tests,
      unmappedFiles,
    };
  }

  return {
    mode: 'tia',
    globalTrigger: false,
    reason: normalized.length ? 'import_and_workspace_graph' : 'no_changed_files',
    affectedWorkspaces,
    affectedUnitTests,
    affectedUiTests,
    affectedConsoleV2Tests,
    unmappedFiles: [],
  };
}

function parseCliArgs(argv) {
  const args = { base: '', checkChanged: false, json: false, event: process.env.GITHUB_EVENT_NAME || 'pull_request' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--check-changed') args.checkChanged = true;
    else if (token === '--json') args.json = true;
    else if (token === '--base' && argv[i + 1]) args.base = argv[++i];
    else if (token === '--event' && argv[i + 1]) args.event = argv[++i];
    else if (!token.startsWith('-') && !args.base) args.base = token;
  }
  return args;
}

function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  const cwd = process.cwd();
  let files;
  try {
    const baseSha = args.base
      ? (/^[a-f0-9]{40}$/.test(args.base) ? args.base : resolveGitBase(args.base, { cwd }))
      : resolveGitBase('HEAD^1', { cwd });
    files = gitChangedPaths(baseSha, { cwd });
  } catch (err) {
    console.error(`[workspace-tia] Changed paths unavailable (${err.message}); failing closed to full mode.`);
    files = null;
  }
  const impact = analyzeImpact(files, { root: cwd, event: args.event });
  if (args.json || args.checkChanged) {
    console.log(JSON.stringify({ changedFiles: files, ...impact }, null, 2));
    return impact;
  }
  console.log(`tia_mode=${impact.mode}`);
  console.log(`tia_reason=${impact.reason}`);
  console.log(`affected_workspaces=${impact.affectedWorkspaces.join(',')}`);
  console.log(`affected_unit_tests=${impact.affectedUnitTests.join(',')}`);
  console.log(`affected_ui_tests=${impact.affectedUiTests.join(',')}`);
  console.log(`affected_console_v2_tests=${impact.affectedConsoleV2Tests.join(',')}`);
  return impact;
}

if (require.main === module) {
  main();
}

module.exports = {
  GLOBAL_TRIGGER_PATTERNS,
  EXTRA_OWNERS,
  UNIT_TEST_RE,
  UI_TEST_RE,
  CONSOLE_V2_TEST_RE,
  isGlobalTrigger,
  loadExtraOwners,
  resolveExtraOwners,
  gitChangedPaths,
  resolveGitBase,
  buildWorkspaceGraph,
  findAffectedWorkspaces,
  extractSpecifiers,
  buildImportGraph,
  analyzeImpact,
  main,
};
