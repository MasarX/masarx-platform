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
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(out)) throw new Error(`Invalid git base resolved from ${ref}`);
  return out;
}

function readManifest(file, relative) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Expected object');
    return manifest;
  } catch (cause) {
    throw new Error(`invalid_manifest:${relative}`, { cause });
  }
}

function buildWorkspaceGraph(root = process.cwd()) {
  const rootPkgPath = path.join(root, 'package.json');
  const workspaces = new Map(); // dir -> { name, dir, deps: Set<string> }
  const byName = new Map(); // pkgName -> dir
  const rootPkg = readManifest(rootPkgPath, 'package.json');
  const patterns = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];

  for (const pattern of patterns) {
    const clean = toPosix(pattern).replace(/\/\*$/, '');
    const parentDir = path.join(root, clean);
    if (pattern.endsWith('/*') && !fs.existsSync(parentDir)) continue;
    const entries = pattern.endsWith('/*')
      ? fs.readdirSync(parentDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => `${clean}/${e.name}`)
      : [clean];
    for (const relDir of entries) {
      const pkgPath = path.join(root, relDir, 'package.json');
      if (pattern.endsWith('/*') && !fs.existsSync(pkgPath)) continue;
      const manifest = readManifest(pkgPath, `${relDir}/package.json`);
      const name = String(manifest.name || relDir).trim();
      const rawDeps = new Set([
        ...Object.keys(manifest.dependencies || {}),
        ...Object.keys(manifest.devDependencies || {}),
        ...Object.keys(manifest.peerDependencies || {}),
        ...Object.keys(manifest.optionalDependencies || {}),
      ]);
      workspaces.set(relDir, { name, dir: relDir, exports: manifest.exports, rawDeps, deps: new Set() });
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

function loadTsPathAliases(root, tracked) {
  const aliases = [];
  const tsconfigPath = path.join(root, 'tsconfig.base.json');
  if (!tracked.has('tsconfig.base.json') && !fs.existsSync(tsconfigPath)) return aliases;
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8')
      .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, token => token.startsWith('"') ? token : '');
    const parsed = JSON.parse(raw);
    const paths = parsed.compilerOptions?.paths ?? {};
    if (typeof paths !== 'object' || Array.isArray(paths)) throw new Error('Invalid paths');
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!pattern || !Array.isArray(targets) || !targets.length || targets.some(t => typeof t !== 'string' || !t)) {
        throw new Error('Invalid alias');
      }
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
  } catch (cause) {
    throw new Error('invalid_tsconfig:tsconfig.base.json', { cause });
  }
  return aliases;
}

// Scan only dependency keywords and lexical boundaries. Stay dependency-free:
// hosted selection runs before npm ci. Template expressions re-enter code.
function scanSpecifiers(source) {
  const specifiers = new Set();
  let dynamic = false;
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[/`{}]|\b(const|from|import|require(?:\.resolve)?|jest\.(?:mock|doMock|unmock|requireActual))\b/g;
  const template = /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(`|\$\{)/y;
  const regex = /(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  const trivia = /(?:\s|\/\*[^]*?\*\/|\/\/[^\r\n]*)*/y;
  const literal = /(['"])([^'"\r\n]+)\1/y;
  const templates = [];
  const constants = new Map();
  const declaration = /\s+([\w$]+)\s*=\s*(['"])([^'"\r\n]+)\2\s*;/y;
  // A standalone require.resolve can search installed packages for mocks.
  // An enclosing require still needs a statically known module name.
  const packageLookup = /(?:[\w$]+\s*,\s*(?:\{\s*paths\b|[\w$]+\s*\?\s*\{\s*paths\b)|`(?:[^`$]*\/node_modules\/\$\{[\w$]+\}|\$\{[\w$]+\}\/package\.json)`)/y;
  const resolvedLiteral = /require\.resolve\(\s*(['"])[^'"\r\n]+\1\s*(?:,\s*\{\s*paths:\s*\[[\w$]+\]\s*\})?\s*\)\s*\)/y;
  const methodBody = /[\w$]+\s*\)\s*\{/y;
  const identifier = /([\w$]+)\s*[,)]/y;
  let depth = 0;
  function skipTrivia(index) {
    trivia.lastIndex = index;
    trivia.exec(source);
    return trivia.lastIndex;
  }

  let match;
  while ((match = tokens.exec(source))) {
    const token = match[0];
    if (token === '{') depth++;
    if (token === '`' || (token === '}' && templates.at(-1) === depth)) {
      if (token === '}') templates.pop();
      template.lastIndex = tokens.lastIndex;
      const part = template.exec(source);
      if (!part) break;
      tokens.lastIndex = template.lastIndex;
      if (part[1] === '${') templates.push(depth);
      continue;
    }
    if (token === '}') depth--;
    if (token === '/') {
      // A slash following an expression is division, or part of a JSX tag.
      let i = match.index - 1;
      while (i >= 0 && /\s/.test(source[i])) i--;
      if (i < 0 || /[=(:,!&|?;{[>]/.test(source[i]) || /\breturn$/.test(source.slice(i - 6, i + 1))) {
        regex.lastIndex = tokens.lastIndex;
        if (regex.test(source)) tokens.lastIndex = regex.lastIndex;
      }
    }
    if (!match[1]) continue;
    if (token === 'const' && depth === 0) {
      declaration.lastIndex = tokens.lastIndex;
      const binding = declaration.exec(source);
      if (binding) constants.set(binding[1], binding[3]);
    }
    if (token === 'const') continue;
    const next = skipTrivia(tokens.lastIndex);
    const call = source[next] === '(';
    if (call && token === 'from') continue;
    if (!call && token !== 'from' && token !== 'import') continue;
    const start = call ? skipTrivia(next + 1) : next;
    literal.lastIndex = start;
    const value = literal.exec(source);
    if (value && (!call || /[),]/.test(source[skipTrivia(literal.lastIndex)]))) {
      specifiers.add(value[2]);
      tokens.lastIndex = literal.lastIndex;
    } else if (call && (token === 'import' || token.startsWith('require'))) {
      // Object methods such as VM loader mocks declare a parameter, not an import.
      methodBody.lastIndex = start;
      if (token === 'require' && methodBody.test(source)) continue;
      identifier.lastIndex = start;
      const argument = identifier.exec(source);
      packageLookup.lastIndex = resolvedLiteral.lastIndex = start;
      if (token !== 'import' && argument && constants.has(argument[1])) {
        specifiers.add(constants.get(argument[1]));
      } else {
        const lookup = token === 'require.resolve' && packageLookup.test(source);
        const resolved = token === 'require' && resolvedLiteral.test(source);
        if (!lookup && !resolved) dynamic = true;
      }
    }
  }
  return { specifiers, dynamic };
}

function extractSpecifiers(source) {
  return [...scanSpecifiers(source).specifiers];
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
  } catch (cause) {
    if (fs.existsSync(path.join(root, '.git'))) throw new Error('tracked_files_unavailable', { cause });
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

function resolveImportTarget(fromFile, specifier, trackedSet, { aliases, workspaceGraph }) {
  const candidates = [];
  if (specifier.startsWith('.')) {
    const base = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier)));
    if (base.split('/').includes('node_modules')) return undefined;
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
    for (const [pkgName, dir] of workspaceGraph.byName.entries()) {
      if (specifier === pkgName) {
        candidates.push(`${dir}/src/index`, `${dir}/index`);
      } else if (specifier.startsWith(`${pkgName}/`)) {
        const sub = specifier.slice(pkgName.length + 1);
        const target = workspaceGraph.workspaces.get(dir).exports?.[`./${sub}`];
        if (typeof target === 'string') candidates.push(path.posix.join(dir, target));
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
  // TanStack Router generates this gitignored module before the console builds.
  if (candidates.includes('apps/console-v2/src/routeTree.gen')) return undefined;
  // Bare external modules have no local graph edge.
  return candidates.length || /^(?:@\/|#|\/)/.test(specifier) ? null : undefined;
}

function buildImportGraph(root = process.cwd(), trackedFiles = null) {
  try {
    return scanImports(root, trackedFiles);
  } catch (error) {
    return { incompleteGraph: error.message };
  }
}

function scanImports(root, trackedFiles) {
  const files = trackedFiles || listTrackedFiles(root);
  const trackedSet = new Set(files);
  const workspaceGraph = buildWorkspaceGraph(root);
  const aliases = loadTsPathAliases(root, trackedSet);
  const unresolved = new Map();
  const reverseImports = new Map(); // importedFile -> Set<importerFile>

  for (const file of files) {
    if (file.endsWith('/package.json') && !fs.existsSync(path.join(root, file))) throw new Error(`invalid_manifest:${file}`);
    if (!SCANNABLE_FILE_RE.test(file)) continue;
    const fullPath = path.join(root, file);
    let source;
    try {
      source = fs.readFileSync(fullPath, 'utf8');
    } catch (cause) {
      throw new Error(`unreadable_source:${file}`, { cause });
    }
    const { specifiers, dynamic } = scanSpecifiers(source);
    if (dynamic) unresolved.set(file, `dynamic_import:${file}`);
    for (const specifier of specifiers) {
      const target = resolveImportTarget(file, specifier, trackedSet, {
        aliases,
        workspaceGraph,
      });
      if (target === null && !unresolved.has(file)) unresolved.set(file, `unresolved_import:${file}`);
      if (!target || target === file) continue;
      let dependents = reverseImports.get(target);
      if (!dependents) {
        dependents = new Set();
        reverseImports.set(target, dependents);
      }
      dependents.add(file);
    }
  }

  return { files, trackedSet, workspaceGraph, reverseImports, unresolved };
}

function analyzeImpact(changedFiles, options) {
  try {
    const impact = selectImpact(changedFiles, options);
    return { ...impact, runAll: impact.mode === 'full' };
  } catch (error) {
    return {
      mode: 'full', runAll: true, globalTrigger: true, reason: error.message,
      affectedWorkspaces: [], affectedUnitTests: [], affectedUiTests: [], affectedConsoleV2Tests: [], unmappedFiles: [],
    };
  }
}

function selectImpact(changedFiles, { root = process.cwd(), event = 'pull_request', graph = null, extra_owners: extraOwnersOpt = null } = {}) {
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

  if (changedFiles.some(file => typeof file !== 'string' || !toPosix(file))) throw new Error('changed_files_unavailable');
  const normalized = [...new Set(changedFiles.map(toPosix))];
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
  if (graph?.incompleteGraph) throw new Error(graph.incompleteGraph);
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
  if (built.incompleteGraph) throw new Error(built.incompleteGraph);
  const affectedWorkspaces = findAffectedWorkspaces(normalized, built.workspaceGraph);

  // Seed extra_owners Selection Escape edges (fail open if a declared owner is missing).
  const declaredOwners = new Set();
  const inputs = new Map();
  const visited = new Set(normalized);
  const queue = [...normalized];
  while (queue.length) {
    const file = queue.shift();
    if (built.unresolved.has(file)) throw new Error(built.unresolved.get(file));
    const owners = resolveExtraOwners(file, extraOwners);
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
      declaredOwners.add(owner);
    }
    for (const importer of [...owners, ...(built.reverseImports.get(file) || [])]) {
      if (!inputs.has(importer)) inputs.set(importer, []);
      inputs.get(importer).push(file);
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  const affectedUnitTests = [...visited].filter(f => UNIT_TEST_RE.test(f)).sort();
  const affectedUiTests = [...visited].filter(f => UI_TEST_RE.test(f)).sort();
  const affectedConsoleV2Tests = [...visited].filter(f => CONSOLE_V2_TEST_RE.test(f)).sort();

  // Trace coverage back from tests. Importer chains and cycles alone do not prove ownership.
  const covered = new Set([...affectedUnitTests, ...affectedUiTests, ...affectedConsoleV2Tests]);
  for (const file of covered) {
    for (const input of inputs.get(file) || []) covered.add(input);
  }
  for (const owner of declaredOwners) {
    if (!covered.has(owner)) throw new Error(`unresolved_owner:${owner}`);
  }
  // Entry points can consume tested code without being imported by a test themselves.
  const unmappedFiles = normalized.filter(file => {
    if (INERT_NON_CODE_PATTERNS.some(re => re.test(file))) return false;
    return !built.trackedSet.has(file) || !covered.has(file);
  });

  if (unmappedFiles.length > 0) {
    return {
      mode: 'full',
      globalTrigger: false,
      reason: `unmapped_source:${unmappedFiles[0]}`,
      affectedWorkspaces,
      affectedUnitTests: [],
      affectedUiTests: [],
      affectedConsoleV2Tests: [],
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
