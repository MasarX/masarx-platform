'use strict';

const ts = require('typescript');
const { readFileSync } = require('node:fs');
const { posix: paths } = require('node:path');
const caps = require('../../config/ci/test-runner-timeouts.json');
const bootstrap = 'config/tooling/jest.bootstrap.js';
const detox = file => file.startsWith('tests/e2e/fieldops-e2e-detox/');

const playwrightModules = new Set(['@playwright/test', 'playwright/test']);
const vitestModules = new Set(['vitest', '@vitest/runner']);
const sourceFile = file => /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file);

const vitestConfig = 'apps/console-v2/vitest.config.ts';
const appRoot = paths.dirname(vitestConfig);
const projectKind = project => ['vitest', 'jest-ui'].includes(project) ? 'component' : project;
const setupKinds = new Map([
  ['config/tooling/jest.config.unit.js', 'unit'],
  ['config/tooling/jest.config.ui.js', 'component'],
  ['config/tooling/jest.config.ui.fieldops.js', 'component'],
  ['config/tooling/jest.config.js', 'integration'],
  [vitestConfig, 'component'],
]);

function testKind(file, source, deps) {
  if (!sourceFile(file)) return null;
  if (file === bootstrap || file.startsWith('tests/integration/')) return 'integration';
  if (file === 'config/tooling/jest.runtime-env-isolation.js' || /^tests\/(?:unit|quality)\//.test(file)) return 'unit';
  if (/^(?:tests\/(?:e2e|landing-e2e|fieldops-e2e|preview-sweep|speed-e2e)|apps\/console-v2\/tests)\//.test(file)) return 'browser';
  if (file.startsWith('tests/ui/') || (/^apps\/console-v2\/(?:src|scripts)\//.test(file) &&
      /(?:\/(?:test|__tests__)\/|\.(?:test|spec|e2e)\.)/.test(file))) return 'component';

  return runtimeKind(file, source, deps);
}

// Record runtime imports once per source revision. The same edges determine
// which limits apply and which callers depend on a changed runner export.
function dependencies(file, source) {
  const modules = new Set(), setups = new Set(), patterns = new Set();
  const moduleLoads = new Map();
  function addModule(name, mode) {
    modules.add(name);
    if (!moduleLoads.has(name)) moduleLoads.set(name, new Set());
    moduleLoads.get(name).add(mode);
  }
  const globals = new Set(['jest', 'test', 'it', 'describe', 'beforeEach', 'beforeAll', 'afterEach', 'afterAll']);
  const aliases = [];
  let jestGlobals = false;
  const { parsed, moduleName, resolve, declaration, loadMode } = bindings(file, source);
  const hasExports = parsed.statements.some(stmt => ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt) ||
    stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
  const needsOwner = hasExports || !testKind(file, '', { modules });
  function collectPaths(input, paths, depth = 0) {
    if (depth > 16) return;
    const node = resolve(input);
    const collectPath = value => collectPaths(value, paths, depth + 1);
    if (ts.isArrayLiteralExpression(node)) {
      for (const entry of node.elements) collectPath(ts.isSpreadElement(entry) ? entry.expression : entry);
    } else if (ts.isConditionalExpression(node)) {
      collectPath(node.whenTrue);
      collectPath(node.whenFalse);
    } else if (ts.isCallExpression(node)) {
      // Console resolves files relative to appRoot before converting separators.
      for (const arg of node.arguments) collectPath(arg);
    } else {
      const name = moduleName(node);
      if (name) paths.add(name);
    }
  }
  // Read the configured Vite string and anchored package aliases. Treat
  // regex literals as data, never execute project code or a supplied regex.
  function collectAliases(list) {
    if (!ts.isArrayLiteralExpression(list)) return;
    for (const entry of list.elements) {
      if (!ts.isObjectLiteralExpression(entry)) continue;
      const field = key => entry.properties.find(prop => prop.name?.text === key)?.initializer;
      const match = field('find'), replacement = field('replacement');
      if (!match || !replacement || !ts.isCallExpression(replacement) ||
          replacement.expression.getText() !== 'path.resolve' || replacement.arguments[0]?.getText() !== 'appRoot') continue;
      const dest = moduleName(replacement.arguments[1]);
      if (!dest) continue;
      if (ts.isStringLiteralLike(match)) aliases.push({ prefix: match.text, dest, type: 'prefix' });
      else if (ts.isRegularExpressionLiteral(match)) {
        const raw = match.text.replaceAll('\\/', '/');
        const parts = /^\/\^([@\w./-]+?)(\/\(\.\+\))?\$\/$/.exec(raw);
        if (parts) aliases.push({ prefix: parts[1], dest, type: parts[2] ? 'subpath' : 'exact' });
      }
    }
  }
  function collect(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const clause = node.importClause || node.exportClause;
      const names = clause?.namedBindings || clause;
      if (node.isTypeOnly || clause?.isTypeOnly || (!clause?.name && names?.elements?.length &&
          names.elements.every(item => item.isTypeOnly))) return;
      if (node.moduleSpecifier) addModule(node.moduleSpecifier.text, 'static');
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      addModule(node.moduleReference.expression.text, 'require');
    } else if (ts.isCallExpression(node)) {
      const mode = loadMode(node);
      const name = mode && moduleName(node.arguments[0]);
      if (name) addModule(name, mode);
    } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ['setupFiles', 'setupFilesAfterEnv', 'globalSetup', 'globalTeardown'].includes(node.name.text)) {
      collectPaths(node.initializer || node.name, setups);
    } else if (ts.isPropertyAssignment(node) && node.name.text === 'testMatch' && setupKinds.has(file)) {
      collectPaths(node.initializer, patterns);
    } else if (file === vitestConfig && ts.isPropertyAssignment(node) && node.name.text === 'alias') {
      collectAliases(resolve(node.initializer));
    } else if (needsOwner && !jestGlobals && ts.isVariableDeclaration(node) && node.initializer &&
        ts.isObjectBindingPattern(node.name) && node.name.elements.some(item => globals.has((item.propertyName || item.name).text)) &&
        ['globalThis', 'global', 'window', 'self'].includes(resolve(node.initializer).getText())) {
      jestGlobals = true;
    } else if (needsOwner && !jestGlobals && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        globals.has(node.name?.text || moduleName(node.argumentExpression)) &&
        ['globalThis', 'global', 'window', 'self'].includes(resolve(node.expression).getText())) {
      jestGlobals = true;
    } else if (needsOwner && !jestGlobals && ts.isIdentifier(node) && globals.has(node.text) &&
        ts.isExpressionNode(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
        !declaration(node)) {
      jestGlobals = true;
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);
  return { modules, moduleLoads, setups, patterns, aliases, exportsGlobal: hasExports && jestGlobals, jestGlobals: jestGlobals || modules.has('@jest/globals') };
}

function runtimeKind(file, source, { modules } = dependencies(file, source)) {
  if ([...modules].some(name => playwrightModules.has(name))) return 'browser';
  if ([...modules].some(name => vitestModules.has(name))) return 'component';
  return null;
}

const workspaceManifest = file => paths.basename(file) === 'package.json';
class UnprovenWorkspaceExport extends Error {}

function workspaceResolver(files, read) {
  const manifests = new Map(), declarations = new Map(), tracked = new Set(files);
  function manifest(file) {
    if (!declarations.has(file)) {
      const source = tracked.has(file) && read(file);
      declarations.set(file, source ? JSON.parse(source) : {});
    }
    return declarations.get(file);
  }
  function staticMode(file) {
    if (file.endsWith('.mjs')) return 'import';
    if (!file.endsWith('.js')) return 'require';
    for (let directory = paths.dirname(file); ; directory = paths.dirname(directory)) {
      const packageFile = paths.join(directory, 'package.json');
      if (tracked.has(packageFile) && read(packageFile)) return manifest(packageFile).type === 'module' ? 'import' : 'require';
      if (directory === '.') return 'require';
    }
  }
  const { workspaces = [] } = manifest('package.json');
  for (const file of files) {
    if (file === 'package.json' || !workspaceManifest(file)) continue;
    const directory = paths.dirname(file);
    if (!workspaces.some(pattern => paths.matchesGlob(directory, pattern))) continue;
    const { name, exports, main } = manifest(file);
    if (name) {
      if (manifests.has(name)) throw new Error(`Duplicate workspace package: ${name}`);
      manifests.set(name, { directory, exports, main });
    }
  }
  return (file, specifier, project, loads) => {
    const parts = specifier.split('/');
    const name = parts.splice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    const pkg = manifests.get(name);
    if (!pkg) return;
    const subpath = parts.join('/');
    if (pkg.exports === undefined) return paths.join(pkg.directory, subpath || pkg.main || 'index');
    const key = subpath ? './' + subpath : '.';
    const exports = pkg.exports;
    const refuse = reason => {
      throw new UnprovenWorkspaceExport(`Unproven workspace export ${specifier} in ${pkg.directory}/package.json (${project}): ${reason}`);
    };
    function select(entry, conditions) {
      if (typeof entry === 'string' || entry === null) return entry;
      if (Array.isArray(entry)) refuse('export fallback arrays are unsupported');
      if (entry && typeof entry === 'object') {
        for (const [condition, target] of Object.entries(entry)) {
          if (condition.startsWith('.') || /^\d+$/.test(condition)) refuse('invalid export condition');
          // resolve.exports stops at the first matching condition, even if
          // the nested map cannot resolve a target.
          if (conditions.has(condition)) return select(target, conditions);
        }
        return;
      }
      refuse('expected an export path or condition map');
    }
    const keys = exports && typeof exports === 'object' ? Object.keys(exports) : [];
    const subpaths = !Array.isArray(exports) && keys.some(pattern => pattern.startsWith('.'));
    let selected, wildcard;
    if (!subpaths) {
      if (subpath) {
        if (loads?.size) refuse('subpath is not exported');
        return;
      }
      selected = exports;
    } else {
      if (keys.some(pattern => pattern !== '.' && !pattern.startsWith('./'))) refuse('mixed export conditions and subpaths');
      if (Object.hasOwn(exports, key)) selected = exports[key];
      else {
        let longest = 0;
        for (const pattern of keys) {
          if (pattern.length < longest) continue;
          let match;
          if (pattern.endsWith('/') && key.startsWith(pattern)) match = key.slice(pattern.length);
          else if (pattern.includes('*')) {
            if (!/^\.\/[a-zA-Z0-9_./@-]*\*[a-zA-Z0-9_./@-]*$/.test(pattern)) refuse('unsupported export pattern');
            // Version 2.0.3 treats dots as regex wildcards and equal-length
            // matches in declaration order, with the last match winning.
            const [prefix, suffix] = pattern.split('*');
            match = new RegExp('^' + prefix + '(.*)' + suffix + '$').exec(key)?.[1];
          }
          if (!match) continue;
          longest = pattern.length;
          wildcard = match;
          selected = exports[pattern];
        }
      }
    }
    if (selected === undefined) {
      if (loads?.size) refuse('subpath is not exported');
      return;
    }
    const modes = new Set();
    for (const load of loads || ['static']) {
      if (load === 'static') modes.add(staticMode(file));
      else if (load === 'require') modes.add('require');
      else {
        modes.add('import');
        // ts-jest may lower import() to require in a CommonJS transform.
        if (/\.[cm]?tsx?$/.test(file)) modes.add('require');
      }
    }
    const targets = new Set();
    for (const mode of modes) {
      const conditions = new Set(['default', mode, ...(project === 'jest-ui' ? ['browser'] : ['node', 'node-addons'])]);
      let entry = select(selected, conditions);
      if (entry === undefined) refuse(`no matching Jest ${mode} condition`);
      if (entry === null) refuse('the selected export is blocked');
      if (wildcard !== undefined) {
        if (entry.includes('*')) entry = entry.replaceAll('*', wildcard);
        else if (entry.endsWith('/')) entry += wildcard;
      }
      if (!entry.startsWith('./') || entry.split('/').slice(1).some(part =>
        ['.', '..', 'node_modules'].includes(part) || /[%\\]/.test(part))) refuse('expected a local workspace export path');
      targets.add(paths.join(pkg.directory, entry));
    }
    if (targets.size > 1) refuse('import and require select different targets in this file');
    return targets.values().next().value;
  };
}

function runnerGraph(files, read, reuse, changed, strictWorkspace = true) {
  const workspaceTarget = workspaceResolver(files, read);
  const inputs = new Map(), consumers = new Map(), owners = new Map();
  const exports = new Map(), runnerSources = new Set(), browserSources = new Set();
  const roots = [];
  for (const file of files) {
    if (!sourceFile(file)) continue;
    const cached = reuse && !changed.has(file) && reuse.inputs.get(file);
    if (cached) inputs.set(file, cached);
    else {
      const source = read(file);
      if (source == null) continue;
      const deps = dependencies(file, source);
      inputs.set(file, { ...deps, kind: testKind(file, source, deps) });
    }
  }

  // Jest UI and Console have the same cap but different module resolvers.
  // Track the consuming project all the way through workspace packages.
  const projects = new Map();
  function target(file, specifier, project) {
    if (!specifier) return;
    let path;
    if (specifier.startsWith('<rootDir>/')) path = paths.normalize(specifier.slice(10));
    else if (specifier.startsWith('.')) path = paths.join(paths.dirname(file), specifier);
    else if (project === 'vitest' || (project === undefined && projects.get(file)?.has('vitest'))) {
      for (const { prefix, type, dest } of inputs.get(vitestConfig)?.aliases || []) {
        if (specifier === prefix && type !== 'subpath') path = paths.join(appRoot, dest);
        else if (specifier.startsWith(prefix + '/') && type !== 'exact') {
          const tail = specifier.slice(prefix.length + 1);
          path = paths.join(appRoot, type === 'prefix' ? paths.join(dest, tail) : dest.replace('$1', () => tail));
        }
        if (path) break;
      }
    } else if (['unit', 'jest-ui', 'integration'].includes(project)) {
      try {
        path = workspaceTarget(file, specifier, project, inputs.get(file)?.moduleLoads.get(specifier));
      } catch (error) {
        if (strictWorkspace || !(error instanceof UnprovenWorkspaceExport)) throw error;
        // An unresolved baseline edge cannot grandfather a new registration.
        return;
      }
    }
    if (!path) return;
    if (inputs.has(path)) return path;
    const stem = path.replace(/\.[cm]?jsx?$/, '');
    for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']) {
      if (inputs.has(stem + ext)) return stem + ext;
      if (inputs.has(stem + '/index' + ext)) return stem + '/index' + ext;
    }
  }
  function link(file, dependency) {
    if (!consumers.has(dependency)) consumers.set(dependency, new Set());
    consumers.get(dependency).add(file);
  }
  function projectFor(file, kind) {
    if (kind === 'component') {
      if (file.startsWith(appRoot + '/')) return 'vitest';
      if (file.startsWith('tests/ui/') || setupKinds.has(file)) return 'jest-ui';
    }
    return detox(file) ? 'detox' : kind;
  }
  const dependenciesByFile = new Map();
  for (const [file, { modules, setups, patterns, kind }] of inputs) {
    // Jest projects can overlap (for example FieldOps UI and unit tests).
    for (const pattern of patterns) {
      for (const candidate of inputs.keys()) {
        if (paths.matchesGlob(candidate, pattern)) roots.push([candidate, projectFor(file, setupKinds.get(file))]);
      }
    }
    if (inputs.get(file).exportsGlobal) runnerSources.add(file);
    const imports = new Set();
    dependenciesByFile.set(file, imports);
    for (const name of modules) {
      if (playwrightModules.has(name)) browserSources.add(file);
      if (vitestModules.has(name) || name === '@jest/globals') runnerSources.add(file);
      if (!name.startsWith('.') && !name.startsWith('<rootDir>/')) continue;
      const dependency = target(file, name);
      if (!dependency) continue;
      imports.add(dependency);
      link(file, dependency);
    }
    if (kind && /\.(?:test|spec|e2e|capture)\./.test(file)) {
      roots.push([file, projectFor(file, kind)]);
    }
    if (setups.size) {
      const setupKind = projectFor(file, setupKinds.get(file) || kind);
      for (const name of setups) {
        const entry = target(file, name, setupKind) || target(file, './' + name, setupKind);
        if (entry && setupKind) roots.push([entry, setupKind]);
      }
    }
  }

  function callers(changes) {
    const affected = new Set(changes);
    for (const file of affected) for (const parent of consumers.get(file) || []) affected.add(parent);
    return affected;
  }
  for (const [file, project] of roots) {
    if (!projects.has(file)) projects.set(file, new Set());
    if (projects.get(file).has(project)) continue;
    projects.get(file).add(project);
    if (!owners.has(file)) owners.set(file, new Set());
    owners.get(file).add(projectKind(project));
    for (const dependency of dependenciesByFile.get(file)) roots.push([dependency, project]);
    if (!['vitest', 'unit', 'jest-ui', 'integration'].includes(project)) continue;
    for (const name of inputs.get(file).modules) {
      if (name.startsWith('.') || name.startsWith('<rootDir>/')) continue;
      const dependency = target(file, name, project);
      if (!dependency) continue;
      link(file, dependency);
      roots.push([dependency, project]);
    }
  }
  const runnerImports = callers(runnerSources), browserImports = callers(browserSources);
  function kinds(file) {
    if (owners.has(file)) return owners.get(file);
    const input = inputs.get(file);
    if (input?.kind) return new Set([detox(file) ? 'detox' : input.kind]);
    // An isolated Jest registration with no consumer cannot establish a
    // looser project limit. Its settings must be safe in every Jest project.
    return new Set(input?.jestGlobals ? setupKinds.values() : []);
  }
  // Callbacks need their defining lexical scope even in modules without
  // framework imports. Cache the binding by project and parameter role.
  function local(file, name, factory, browser, project) {
    const path = target(file, name, project);
    if (factory || runnerImports.has(path) || (browser && browserImports.has(path))) return path;
  }
  function changedImporters(file, prior) {
    const before = prior.importers(file), after = consumers.get(file);
    return before?.size !== after?.size || (before && [...before].some(importer => !after?.has(importer)));
  }
  function exported(file, name, context, factory) {
    const id = JSON.stringify([file, name, context, factory]);
    if (!exports.has(id)) {
      exports.set(id, []); // Re-export cycles alone cannot prove a binding.
      exports.set(id, inventory(file, read(file), undefined, read, context, graph, name, factory));
    }
    const result = exports.get(id);
    // Another importer could turn a mutable array into a fixture tuple.
    if (result[0] === 'fixtureData' && result[1] === 'array' && consumers.get(file)?.size > 1) {
      throw new Error(`${file}: shared fixture data arrays require Object.freeze`);
    }
    return result;
  }
  function redirected(file, prior) {
    if (!prior || !inputs.has(file)) return false;
    const contexts = new Set([undefined, ...(projects.get(file) || []), ...(prior.projects.get(file) || [])]);
    return [...inputs.get(file).modules].some(name =>
      [...contexts].some(project => target(file, name, project) !== prior.target(file, name, project)));
  }
  const graph = { inputs, owners, projects, kinds, callers, local, exported, target, redirected,
    importers: file => consumers.get(file), changedImporters };
  return graph;
}

// Bind one file at a time. Do not execute test modules or load their dependency trees.
function bindings(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const fail = (node, message) => {
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    throw new Error(`${file}:${line} ${message}`);
  };
  let checker;
  function declaration(id) {
    checker ??= ts.createProgram([file], { noLib: true, noResolve: true, allowJs: true }, {
      ...ts.createCompilerHost({}), getSourceFile: name => name === file ? parsed : undefined,
    }).getTypeChecker();
    const symbol = ts.isExportSpecifier(id.parent) ? checker.getExportSpecifierLocalTargetSymbol(id.parent) :
      ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    return symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
  }
  function resolve(node, depth = 0, onReference) {
    if (!node || depth > 16) return node;
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isVariableDeclaration(def) && (def.parent.flags & ts.NodeFlags.Const) && def.initializer) {
        onReference?.(node, def);
        return resolve(def.initializer, depth + 1, onReference);
      }
    }
    return node;
  }
  function moduleName(input, depth = 0) {
    if (!input || depth > 16) return;
    const node = resolve(input);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      let name = node.head.text;
      for (const span of node.templateSpans) {
        const part = moduleName(span.expression, depth + 1);
        if (part === undefined) return;
        name += part + span.literal.text;
      }
      return name;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = moduleName(node.left, depth + 1), right = moduleName(node.right, depth + 1);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }
  const nodeModule = name => name === 'node:module' || name === 'module';
  const ambient = (node, name) => ts.isIdentifier(node) && node.text === name && !declaration(node);
  const namedRequire = node => ts.isIdentifier(node) && node.text === 'require';
  function builtinRequire(node) {
    if (!namedRequire(node)) return false;
    const def = declaration(node);
    if (!def) return true;
    // Declare-only bindings disappear before Jest supplies CommonJS require.
    // A runtime parameter or shim does not prove a built-in module binding.
    const stmt = ts.isVariableDeclaration(def) ? def.parent.parent : def;
    return (ts.isVariableStatement(stmt) || ts.isFunctionDeclaration(stmt)) &&
      stmt.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword);
  }
  function moduleNamespace(input, depth = 0) {
    if (depth > 16) return false;
    const node = resolve(input);
    if (!node) return false;
    if (ts.isAwaitExpression(node)) return moduleNamespace(node.expression, depth + 1);
    if (ts.isCallExpression(node)) {
      return (node.expression.kind === ts.SyntaxKind.ImportKeyword || builtinRequire(resolve(node.expression))) &&
        nodeModule(moduleName(node.arguments[0]));
    }
    if (!ts.isIdentifier(node)) return false;
    const def = declaration(node);
    if (!def) return false;
    if (ts.isImportClause(def)) return !def.isTypeOnly && nodeModule(def.parent.moduleSpecifier.text);
    if (ts.isNamespaceImport(def)) return !def.parent.isTypeOnly && nodeModule(def.parent.parent.moduleSpecifier.text);
    return ts.isImportEqualsDeclaration(def) && !def.isTypeOnly && ts.isExternalModuleReference(def.moduleReference) &&
      nodeModule(def.moduleReference.expression.text);
  }
  function createsRequire(factory) {
    if (ts.isPropertyAccessExpression(factory) || ts.isElementAccessExpression(factory)) {
      const key = factory.name?.text || moduleName(factory.argumentExpression);
      return key === 'createRequire' && moduleNamespace(factory.expression);
    }
    if (!ts.isIdentifier(factory)) return false;
    const def = declaration(factory);
    if (!def) return false;
    if (ts.isImportSpecifier(def)) {
      const clause = def.parent.parent;
      return !def.isTypeOnly && !clause.isTypeOnly && (def.propertyName || def.name).text === 'createRequire' &&
        nodeModule(clause.parent.moduleSpecifier.text);
    }
    if (!ts.isBindingElement(def) || def.dotDotDotToken || def.initializer ||
        !ts.isObjectBindingPattern(def.parent) || (def.propertyName || def.name).text !== 'createRequire') return false;
    const owner = def.parent.parent;
    return ts.isVariableDeclaration(owner) && !!(owner.parent.flags & ts.NodeFlags.Const) &&
      moduleNamespace(owner.initializer);
  }
  function loadMode(call) {
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return 'dynamic';
    const callee = resolve(call.expression);
    // Retain coverage for named CommonJS loaders, including parameters,
    // erased TS declarations and mutable bindings. Resolved const aliases
    // still need to name require or be a proven same-file createRequire.
    if (namedRequire(callee)) return 'require';
    if (!ts.isCallExpression(callee) || callee.arguments.length !== 1) return;
    const base = resolve(callee.arguments[0]);
    const ownUrl = ts.isPropertyAccessExpression(base) && base.name.text === 'url' &&
      ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
    // These anchors resolve from the current file, just like ordinary require.
    if ((ownUrl || ambient(base, '__filename')) && createsRequire(resolve(callee.expression))) return 'require';
  }
  return { parsed, fail, declaration, resolve, moduleName, loadMode };
}

function analysis(file, source, config = false) {
  const { parsed, fail, declaration, resolve, moduleName, loadMode } = bindings(file, source);
  if (parsed.parseDiagnostics.length) fail(parsed, 'runner options must parse');
  function policyPath(node) {
    const name = moduleName(node);
    return name && paths.join(paths.dirname(file), name).replace(/\.json$/, '') === 'config/ci/test-runner-timeouts';
  }
  // Only scalar reads from the imported object are safe. Even a const alias
  // could be passed to an arbitrary mutator or written through another require.
  const policies = new Set();
  const scalars = new Map();
  function policyBindings(node) {
    if (ts.isImportDeclaration(node) && policyPath(node.moduleSpecifier)) {
      if (!node.importClause?.name || node.importClause.namedBindings) fail(node, 'use a default timeout policy import');
      policies.add(node.importClause);
    }
    if (ts.isCallExpression(node) && (node.expression.getText() === 'require' ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword) && policyPath(node.arguments[0])) {
      let value = node;
      while (ts.isOuterExpression(value.parent)) value = value.parent;
      const def = value.parent;
      if (node.expression.getText() !== 'require' || declaration(node.expression) ||
          !ts.isVariableDeclaration(def) || !(def.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'use an immutable timeout policy binding');
      }
      if (ts.isIdentifier(def.name)) policies.add(def);
      else if (ts.isObjectBindingPattern(def.name)) {
        for (const binding of def.name.elements) {
          if (binding.dotDotDotToken || binding.initializer || !ts.isIdentifier(binding.name) ||
              (binding.propertyName && !ts.isIdentifier(binding.propertyName))) fail(binding, 'unproven timeout binding');
          scalars.set(binding, (binding.propertyName || binding.name).text);
        }
      } else fail(def, 'unproven timeout binding');
    }
    ts.forEachChild(node, policyBindings);
  }
  function checkPolicyUse(node) {
    // A second load may return the same mutable object from the module cache.
    if (ts.isPropertyAccessExpression(node) && ['require', 'cache'].includes(node.name.text) &&
        ['module', 'require'].includes(node.expression.getText())) fail(node, 'unproven timeout policy loader');
    if (ts.isIdentifier(node) && node.text === 'require' && ts.isExpressionNode(node) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'resolve') &&
        !(node.parent.getText() === 'require.main' && ts.isBinaryExpression(node.parent.parent) &&
          node.parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
          node.parent.parent.right.getText() === 'module')) {
      fail(node, 'unproven timeout policy loader');
    }
    if (ts.isCallExpression(node) && (node.expression.getText() === 'require' ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword) && moduleName(node.arguments[0]) === undefined) {
      fail(node, 'unproven timeout policy path');
    }
    if (ts.isIdentifier(node) && policies.has(declaration(node)) && declaration(node).name !== node) {
      const read = node.parent;
      if (ts.isSpreadAssignment(read)) return;
      let target = read;
      while (ts.isOuterExpression(target.parent)) target = target.parent;
      if (!ts.isPropertyAccessExpression(read) || read.expression !== node ||
          !Object.hasOwn(caps, read.name.text) || ts.isAssignmentTarget(read) ||
          ts.isDeleteExpression(target.parent)) fail(node, 'timeout policy must be read-only');
    }
    ts.forEachChild(node, checkPolicyUse);
  }
  policyBindings(parsed);
  if (config || policies.size || scalars.size) checkPolicyUse(parsed);
  function policyKey(value) {
    const node = resolve(value);
    if (ts.isIdentifier(node)) return scalars.get(declaration(node));
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
        policies.has(declaration(node.expression))) return node.name.text;
  }
  // Infinity represents a proven positive value without a known ceiling. It
  // becomes safe only inside a clamp with a finite, positive upper bound.
  function positiveGuard(condition, value) {
    if (!ts.isIdentifier(value) || !ts.isBinaryExpression(condition) ||
        condition.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return false;
    const { left, right } = condition;
    return ts.isCallExpression(left) && left.expression.getText() === 'Number.isFinite' &&
      left.arguments[0]?.getText() === value.text && ts.isBinaryExpression(right) &&
      right.left.getText() === value.text && right.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
      right.right.getText() === '0';
  }
  function bound(value, depth = 0) {
    if (!value || depth > 16) return NaN;
    const node = resolve(value);
    const next = child => bound(child, depth + 1);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isConditionalExpression(node)) {
      const a = next(node.whenTrue), b = next(node.whenFalse);
      return a > 0 && b > 0 ? Math.max(a, b) : NaN;
    }
    const key = policyKey(node);
    if (key) return caps[key];
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken && node.left.getText() === 'testInfo.timeout' &&
          next(node.right) > 0) return Infinity;
      const left = next(node.left), right = next(node.right);
      // Only combine positive operands. In particular subtracting an upper
      // bound (or dividing by it) does not produce an upper bound.
      if (!(left > 0 && right > 0)) return NaN;
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right;
      if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right;
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'Math.min' &&
        !declaration(node.expression.expression)) {
      const limits = node.arguments.map(arg => {
        if (ts.isConditionalExpression(node.parent) && node.parent.whenTrue === node &&
            positiveGuard(node.parent.condition, arg)) return Infinity;
        // A local parser can return either a positive finite input or the
        // positive fallback passed by the caller. Verify both return paths.
        if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) {
          const fn = declaration(arg.expression);
          if (fn && ts.isFunctionDeclaration(fn) && fn.body?.statements.length === 2 &&
              ts.isVariableStatement(fn.body.statements[0]) && ts.isReturnStatement(fn.body.statements[1])) {
            const result = fn.body.statements[1].expression;
            if (result && ts.isConditionalExpression(result) && positiveGuard(result.condition, result.whenTrue) &&
                ts.isIdentifier(result.whenFalse) && declaration(result.whenFalse) === fn.parameters[1] &&
                next(arg.arguments[1]) > 0) return Infinity;
          }
        }
        return next(arg);
      });
      return Math.min(...limits);
    }
    return NaN;
  }
  return { parsed, fail, declaration, resolve, bound, policyKey, moduleName, loadMode };
}

const attempts = new Map([['retry', 0], ['retries', 0], ['repeats', 0], ['repeatEach', 1]]);
function checkAttempt(name, value, fail) {
  if (attempts.has(name) && (!ts.isNumericLiteral(value) || Number(value.text) !== attempts.get(name))) {
    fail(value, `${name} must be the numeric literal ${attempts.get(name)}`);
  }
}

function readerPath(file, from) {
  if (!from.startsWith('.')) return;
  const path = paths.join(paths.dirname(file), from + '.ts');
  if (/^(tests|apps)\/[\w./-]+\.ts$/.test(path)) return path;
}

function inventory(file, source, identify = row => row, read = path => readFileSync(path, 'utf8'),
    runnerKind = testKind(file, source), graph, exportName, factory) {
  const kind = runnerKind === 'detox' ? 'browser' : projectKind(runnerKind);
  if (!kind) return [];
  const context = analysis(file, source);
  const { parsed, fail, declaration, resolve, bound, moduleName, loadMode } = context;
  const consoleProject = runnerKind === 'vitest' || (runnerKind === 'component' &&
    (graph?.projects.get(file)?.has('vitest') || file.startsWith(appRoot + '/')));
  const vitest = consoleProject || (runnerKind === 'component' &&
    runtimeKind(file, source, graph?.inputs.get(file)) === 'component');
  const playwright = runnerKind === 'browser' && (!detox(file) || graph?.owners.get(file)?.has('browser'));
  // A mixed helper can contain both Jest hooks and Playwright registrations.
  // Only defer an explicit Playwright binding when its browser pass is certain.
  const owners = graph?.owners.get(file);
  const otherBrowserPass = !playwright && owners?.has('browser');
  const otherTestPass = playwright && owners?.has('browser') && owners.size > 1;
  const capMs = caps[`${kind}Ms`];
  const entries = [];
  const occurrences = new Map();
  const scopes = [];
  const info = new Set();
  const contexts = new Set();
  const localTests = new Set();
  const callbacks = new Set();
  const active = new Set();
  const callbackReads = new Set();
  const withOverrides = new Set();
  let dynamicScope = 0;
  const modifiers = new Set(['each', 'for', 'skipIf', 'runIf']);
  const completion = new Set(['onTestFinished', 'onTestFailed']);
  const hooks = new Set(['beforeAll', 'beforeEach', 'afterEach', 'afterAll', 'aroundEach', 'aroundAll', ...completion]);
  const runners = new Set(['test', 'it', 'describe', 'suite', ...hooks, 'jest', 'vi', 'testInfo', 'testContext', 'testTask', 'mergeTests']);
  const runnerModules = new Set([...vitestModules, ...playwrightModules, '@jest/globals', 'node:test']);
  const globals = new Set(['global', 'globalThis', 'window', 'self']);
  const infoMethods = new Set(['slow', 'setTimeout']);

  // Finish/failure hooks can come from a test context, including the
  // context on a task and destructuring inside a named helper.
  function contextHook(key, receiver) {
    if (kind !== 'component' || !completion.has(key)) return false;
    const obj = resolve(receiver);
    // A locally defined method with the same name is not a runner hook.
    return !obj || !ts.isObjectLiteralExpression(obj) || !obj.properties.some(prop =>
      prop.name?.text === key && (ts.isMethodDeclaration(prop) ||
        (ts.isPropertyAssignment(prop) && callback(prop.initializer))));
  }

  // A snapshot over a private literal key list can only read those keys.
  // Prove that the list has no other uses, including writes through aliases.
  function dataKeys(key) {
    if (!ts.isIdentifier(key) || !ts.isArrayLiteralExpression(key.parent.parent)) return false;
    const param = declaration(key);
    if (!param || !ts.isParameter(param) || !ts.isArrowFunction(param.parent) ||
        param.parent.parameters.length !== 1 || ts.isBlock(param.parent.body)) return false;
    const call = param.parent.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== param.parent ||
        !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'map') return false;
    const receiver = call.expression.expression;
    const list = resolve(receiver);
    if (!ts.isArrayLiteralExpression(list) || !list.elements.every(item =>
      ts.isStringLiteralLike(item) && !runners.has(item.text))) return false;
    const def = ts.isIdentifier(receiver) && declaration(receiver);
    if (!def?.initializer || ts.skipOuterExpressions(def.initializer) !== list) return false;
    function escape(node) {
      if (ts.isIdentifier(node) && node !== receiver && node !== def.name && declaration(node) === def) return true;
      if (ts.isIdentifier(node) && declaration(node) === param && ts.isAssignmentTarget(node)) return true;
      return ts.forEachChild(node, escape);
    }
    return !escape(parsed);
  }

  function contextKey(base, key) {
    if (base[0] === 'testTask' || base[0] === 'testContext') {
      const name = moduleName(key);
      if (name !== undefined) return name;
    }
    fail(key, 'computed runner method');
  }

  let resolvingFactory = factory;
  function localPath(name) {
    const project = consoleProject ? 'vitest' : runnerKind;
    return name && graph?.local(file, name, resolvingFactory, playwright || otherBrowserPass, project);
  }
  function namespace(name) {
    if (runnerModules.has(name)) return ['module', name];
    const path = localPath(name);
    if (path) return ['localModule', path];
  }
  function imported(name, key) {
    if (otherBrowserPass && playwrightModules.has(name)) return [];
    if (otherTestPass && (name === '@jest/globals' || vitestModules.has(name))) return [];
    const path = localPath(name);
    if (path) return graph.exported(path, key, runnerKind, resolvingFactory);
    if (playwrightModules.has(name) && key === 'default') return ['test'];
    if (name === '@vitest/runner' && key === 'getCurrentTest') return ['currentTask'];
    return runners.has(key) ? [key] : [];
  }
  function member(base, key) {
    if (base[0] === 'localModule') return graph.exported(base[1], key, runnerKind, resolvingFactory);
    if (base[0] === 'module') {
      if (otherBrowserPass && playwrightModules.has(base[1])) return [];
      if (playwrightModules.has(base[1]) && ['extend', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
        'only', 'skip', 'fixme', 'fail', 'slow', 'use', 'info', 'setTimeout', 'step'].includes(key)) return ['test', key];
      return imported(base[1], key);
    }
    if (base[0] === 'namespace' && playwright && key === 'default') return ['test'];
    if (base[0] === 'global' || base[0] === 'namespace') {
      if (base[0] === 'global' && otherTestPass && (hooks.has(key) || ['it', 'test'].includes(key))) return [];
      return globals.has(key) ? base : imported(undefined, key);
    }
    if (base[0] === 'testTask') return key === 'context' ? ['testContext'] : [];
    if (base[0] === 'testContext') {
      if (key === 'task') return ['testTask'];
      return completion.has(key) ? [key] : [];
    }
    if (base[0] === 'testInfo' && !infoMethods.has(key)) return [];
    return [...base, key];
  }
  // Mock objects, query results and loaded exports are values. Preserve the
  // runner receiver for fluent operations, including timer and module resets.
  const values = new Set(['fn', 'spyOn', 'mocked', 'hoisted', 'requireActual', 'requireMock', 'replaceProperty',
    'getTimerCount', 'getRealSystemTime', 'now', 'waitFor', 'waitUntil', 'importActual', 'importMock']);

  function factoryResult(fn) {
    if (fn && ts.isFunctionDeclaration(fn) && fn.body?.statements.length === 1 &&
        ts.isReturnStatement(fn.body.statements[0])) return fn.body.statements[0].expression;
  }

  function isTimerImport(input) {
    const node = resolve(input);
    return node && ts.isCallExpression(node) && node.expression.getText() === 'require' &&
      /^(?:node:)?timers(?:\/promises)?$/.test(moduleName(node.arguments[0]));
  }

  function runner(node, depth = 0) {
    if (!node) return [];
    if (depth > 64) fail(node, 'unresolved runner alias chain');
    const next = expr => runner(expr, depth + 1);
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (info.has(def) || (def && ts.isParameter(def) && def.type?.getText() === 'TestInfo')) return ['testInfo'];
      if (contexts.has(def)) return ['testContext'];
      if (localTests.has(def)) return ['test'];
      if (def && ts.isImportClause(def)) return imported(def.parent.moduleSpecifier.text, 'default');
      if (def && ts.isImportSpecifier(def)) {
        return imported(def.parent.parent.parent.moduleSpecifier.text, (def.propertyName || def.name).text);
      }
      if (def && (ts.isNamespaceImport(def) ||
          (ts.isImportEqualsDeclaration(def) && ts.isExternalModuleReference(def.moduleReference)))) {
        const name = ts.isNamespaceImport(def) ? def.parent.parent.moduleSpecifier.text : def.moduleReference.expression.text;
        const binding = namespace(name);
        if (binding) return binding;
      }
      if (def && ts.isBindingElement(def)) {
        const chain = [def];
        let owner = def.parent.parent;
        while (ts.isBindingElement(owner)) {
          chain.unshift(owner);
          owner = owner.parent.parent;
        }
        if (resolvingFactory && ts.isVariableDeclaration(owner) && !(owner.parent.flags & ts.NodeFlags.Const)) {
          fail(node, 'mutable suite factory');
        }
        let base = info.has(owner) ? ['testInfo'] : contexts.has(owner) ? ['testContext'] :
          localTests.has(owner) ? ['test'] : next(owner.initializer);
        for (const binding of chain) {
          if (binding.dotDotDotToken) continue;
          const name = binding.propertyName || binding.name;
          const key = base.length && ts.isComputedPropertyName(name) ? contextKey(base, name.expression) : name.text;
          if (base.length) base = member(base, key);
          else if (playwright && key === 'setTimeout' && !isTimerImport(owner.initializer)) base = ['testInfo', key];
          else if (contextHook(key, owner.initializer) || (runners.has(key) && owner.initializer?.expression?.getText() === 'require')) base = [key];
        }
        return base;
      }
      if (def && ts.isVariableDeclaration(def)) {
        if (resolvingFactory && !(def.parent.flags & ts.NodeFlags.Const)) fail(node, 'mutable suite factory');
        return next(def.initializer);
      }
      // Playwright exposes its hooks on test, never as bare globals.
      if (!def && otherTestPass && (hooks.has(node.text) || ['it', 'test'].includes(node.text))) return [];
      if (!def && runners.has(node.text)) return [node.text];
      if (!def && globals.has(node.text)) return ['global'];
    }
    if (ts.isAwaitExpression(node)) return next(node.expression);
    if (ts.isConditionalExpression(node) || (ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind))) {
      const canonical = value => next(value).filter(part => !['skip', 'only'].includes(part));
      const a = canonical(node.whenTrue || node.left), b = canonical(node.whenFalse || node.right);
      if (a[0] === 'global' && node.whenFalse?.kind === ts.SyntaxKind.NullKeyword) return a;
      if (a.join('.') !== b.join('.')) fail(node, 'ambiguous conditional runner');
      return a;
    }
    if (ts.isTaggedTemplateExpression(node)) return next(node.tag);
    if (ts.isCallExpression(node)) {
      if (loadMode(node)) {
        const name = moduleName(node.arguments[0]);
        const binding = namespace(name);
        if (binding) return binding;
        // Dynamic app imports are common. Recognize runner members on an
        // unresolved namespace without treating every app export as a test.
        if (name === undefined) return ['namespace'];
      }
      if (resolvingFactory) fail(node, 'unproven suite factory result');
      if (ts.isIdentifier(node.expression)) {
        const result = factoryResult(declaration(node.expression));
        if (result && ts.isConditionalExpression(result)) return next(result);
      }
      const base = next(node.expression);
      if (base[0] === 'currentTask') return ['testTask'];
      if (base[0] === 'mergeTests') return ['test'];
      if (base.at(-1) === 'info') return ['testInfo'];
      if (base.includes('step')) return []; // The step result is the callback's data.
      if (['jest', 'vi'].includes(base[0])) return values.has(base.at(-1)) ? [] : [base[0]];
      // Calling extend creates another test entry point.
      return (base.at(-1) === 'extend' || (vitest && ['override', 'scoped'].includes(base.at(-1))))
        ? base.slice(0, -1) : base;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = next(node.expression);
      const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (!base.length) {
        // Named callbacks may be declared before registration or passed through
        // another helper, so their TestInfo parameter can have any name.
        if (contextHook(key.text, node.expression)) return [key.text];
        if (playwright && key.text === 'setTimeout' &&
            !['window', 'globalThis', 'global'].includes(node.expression.getText())) return ['testInfo', key.text];
        return [];
      }
      if (base[0] === 'global' && (ts.isDeleteExpression(node.parent) || ts.isAssignmentTarget(node))) {
        if (runners.has(key.text)) fail(node, 'mutable global runner');
        return [];
      }
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) {
        if (base[0] === 'global') {
          // A presence check or a symbol-keyed cache cannot invoke a runner.
          const index = resolve(key);
          if (dataKeys(key) || (ts.isIfStatement(node.parent) && node.parent.expression === node) ||
              (ts.isBinaryExpression(node.parent) && node.parent.right === node &&
                node.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
                ts.isIfStatement(node.parent.parent)) ||
              (ts.isCallExpression(index) && index.expression.getText() === 'Symbol.for' &&
                !declaration(index.expression.expression))) return [];
        }
        return member(base, contextKey(base, key));
      }
      if (base[0] === 'module' && key.text === 'then') fail(node, 'await runner imports before use');
      if (['bind', 'apply', 'call'].includes(key.text)) fail(node, 'indirect runner invocation');
      return member(base, key.text);
    }
    return [];
  }

  // Permit a single static CommonJS forwarding assignment. Additional
  // statements, computed writes or arbitrary right-hand sides are escapes.
  function forwardingAssignment() {
    const statements = parsed.statements.filter(stmt => !ts.isExpressionStatement(stmt) || stmt.expression.text !== 'use strict');
    const stmt = statements[0];
    if (statements.length !== 1 || !ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) return;
    const { left, right, operatorToken } = stmt.expression;
    if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(left)) return;
    const full = left.getText() === 'module.exports';
    if (!full && !['exports', 'module.exports'].includes(left.expression.getText())) return;
    const call = ts.isPropertyAccessExpression(right) ? right.expression : right;
    if (!ts.isCallExpression(call) || call.expression.getText() !== 'require' || declaration(call.expression) ||
        !namespace(moduleName(call.arguments[0]))) return;
    return { right, key: full ? undefined : left.name.text };
  }
  const forward = graph && forwardingAssignment();

  function exportedBinding() {
    function binding(node) {
      const fn = factory && (ts.isFunctionDeclaration(node) ? node : callback(node));
      if (!fn) {
        if (factory?.startsWith('fixture')) {
          const value = primitive(node) ? 'scalar' : exportedFixtureData(node);
          if (value) return ['fixtureData', value, file];
        }
        return runner(node);
      }
      // Validate imports in their defining scope with the same parameter
      // binding used for a local registration. The cache key includes it.
      resolvingFactory = undefined;
      function checkWrite(value) {
        if (ts.isIdentifier(value) && ts.isAssignmentTarget(value) && declaration(value) === fn) {
          fail(value, 'mutable suite factory');
        }
        ts.forEachChild(value, checkWrite);
      }
      if (ts.isFunctionDeclaration(fn)) checkWrite(parsed);
      bindParameters(fn, factory);
      index(fn);
      visitCallback(fn, fn);
      if (entries.length) fail(fn, 'imported callback exceeds the component timeout');
      return ['registeredCallback'];
    }
    function pattern(name) {
      if (ts.isIdentifier(name)) return name.text === exportName ? name : undefined;
      for (const item of name.elements) {
        if (!ts.isBindingElement(item)) continue;
        const id = pattern(item.name);
        if (id) return id;
      }
    }
    if (exportName === 'module.exports') return forward && !forward.key ? runner(forward.right) : [];
    if (forward) {
      if (forward.key) return forward.key === exportName ? binding(forward.right) : [];
      return member(runner(forward.right), exportName);
    }
    const stars = [];
    for (const stmt of parsed.statements) {
      if (stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        if (ts.isFunctionDeclaration(stmt) && (stmt.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
          ? exportName === 'default' : stmt.name?.text === exportName)) return factory ? binding(stmt) : [];
        if (ts.isVariableStatement(stmt)) {
          for (const def of stmt.declarationList.declarations) {
            const id = pattern(def.name);
            if (id) return binding(id);
          }
        }
      }
      if (ts.isExportAssignment(stmt) && exportName === 'default') return binding(stmt.expression);
      if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly) continue;
      const from = stmt.moduleSpecifier?.text;
      if (from && stmt.exportClause && ts.isNamespaceExport(stmt.exportClause) && stmt.exportClause.name.text === exportName) {
        return namespace(from) || [];
      }
      if (!stmt.exportClause && from && exportName !== 'default') stars.push(from);
      const item = stmt.exportClause?.elements?.find(e => !e.isTypeOnly && e.name.text === exportName);
      if (item) {
        const key = item.propertyName || item.name;
        return from ? imported(from, key.text) : binding(key);
      }
    }
    for (const from of stars) {
      const path = imported(from, exportName);
      if (path.length) return path;
    }
    return [];
  }

  // The CommonJS export is both the namespace and the callable test.
  function callPath(node) {
    const path = runner(node.expression);
    if (path[0] === 'localModule') {
      const target = graph.exported(path[1], 'module.exports', runnerKind);
      if (target.length) return target;
    }
    if (path[0] === 'module' && playwrightModules.has(path[1])) return otherBrowserPass ? [] : ['test'];
    return path;
  }

  function callback(arg) {
    const value = resolve(arg);
    if (!value) return;
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    if (ts.isIdentifier(value)) {
      const def = declaration(value);
      if (def && ts.isFunctionDeclaration(def)) return def;
    }
  }

  function registration(node, path) {
    const member = path.at(-1);
    return runners.has(path[0]) && !['jest', 'vi', 'testInfo', 'testContext', 'testTask', 'mergeTests'].includes(path[0]) &&
      !['extend', 'use', 'info', 'step', 'configure', 'setConfig',
        'scoped', 'setTimeout', 'slow', 'retryTimes'].includes(member) &&
      !(modifiers.has(member) && !producedRunner(resolve(node.expression)));
  }

  function producedRunner(node) {
    if (ts.isConditionalExpression(node)) return producedRunner(node.whenTrue) && producedRunner(node.whenFalse);
    return ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node);
  }

  // A fixture receives TestInfo in slot three. Keep the option tuple and
  // callback together, including when a named fixture is registered twice.
  const fixtures = new Map();
  const fixtureBindings = new Set();
  const fixtureReads = new Set();
  function primitive(input, depth = 0) {
    if (depth > 16) return false;
    const value = resolve(input);
    const scalar = child => primitive(child, depth + 1);
    if (ts.isConditionalExpression(value)) return scalar(value.whenTrue) && scalar(value.whenFalse);
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) return true;
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]
      .includes(value.operatorToken.kind)) return scalar(value.left) && scalar(value.right);
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      const env = value.expression;
      return ts.isPropertyAccessExpression(env) && env.name.text === 'env' && ts.isIdentifier(env.expression) &&
        env.expression.text === 'process' && !declaration(env.expression);
    }
    return ts.isLiteralExpression(value) || ts.isTemplateExpression(value) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind) ||
      (ts.isIdentifier(value) && value.text === 'undefined' && !declaration(value));
  }

  function fixtureValue(input) {
    const refs = [];
    const value = resolve(input, 0, (id, def) => refs.push([id, def]));
    if (!primitive(value)) {
      for (const [id, def] of refs) {
        fixtureBindings.add(def);
        fixtureReads.add(id);
      }
    }
    return value;
  }

  // Prove data from its initializer. In particular, an imported array
  // containing a function or unproven expression may be a fixture tuple.
  function inertFixtureData(input, references, depth = 0) {
    if (depth > 16) return;
    const node = resolve(input, 0, references);
    if (!node) return;
    const inert = child => inertFixtureData(child, references, depth + 1);
    if (ts.isArrayLiteralExpression(node) && node.elements.every(inert)) return 'array';
    if (ts.isObjectLiteralExpression(node) && node.properties.every(prop =>
      ts.isPropertyAssignment(prop) && !ts.isComputedPropertyName(prop.name) &&
      prop.name.text !== '__proto__' && inert(prop.initializer))) return 'object';
    if (ts.isCallExpression(node) && node.arguments.length === 1 &&
        ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'freeze' &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object' &&
        !declaration(node.expression.expression) && inert(node.arguments[0])) return 'frozen';
    if (ts.isLiteralExpression(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword,
      ts.SyntaxKind.NullKeyword].includes(node.kind) ||
      (ts.isIdentifier(node) && node.text === 'undefined' && !declaration(node))) return 'scalar';
  }

  function exportedFixtureData(input) {
    const reads = new Set(), bindings = new Set();
    const kind = inertFixtureData(input, (id, def) => {
      reads.add(id);
      bindings.add(def);
    });
    if (!kind || kind === 'scalar') return kind;
    // An initializer alone does not prove the value survived module evaluation.
    // Refuse writes, aliases that escape and calls using the exported value.
    function guard(node) {
      if (ts.isIdentifier(node) && ts.isExpressionNode(node) && !reads.has(node) &&
          !ts.isExportSpecifier(node.parent) && bindings.has(declaration(node))) {
        fail(node, 'fixture data escapes its declaration');
      }
      ts.forEachChild(node, guard);
    }
    guard(parsed);
    return kind;
  }

  function protectFixtureArray(input) {
    let value = resolve(input);
    while (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      value = fixtureValue(value.expression);
    }
    if (ts.isIdentifier(value)) {
      const def = declaration(value);
      if (def) {
        fixtureBindings.add(def);
        fixtureReads.add(value);
      }
    }
  }

  function indexFixtures(node) {
    if (node.arguments.length !== 1) fail(node, 'use one fixture object');
    const bag = fixtureValue(node.arguments[0]);
    if (!ts.isObjectLiteralExpression(bag)) fail(bag, 'unproven fixture object');
    const items = [];
    for (const prop of bag.properties) {
      if (!(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) ||
          ts.isComputedPropertyName(prop.name) || prop.name.text === '__proto__') fail(prop, 'unproven fixture key');
      let input = ts.isMethodDeclaration(prop) ? prop : prop.initializer || prop.name;
      let value = fixtureValue(input);
      let opts;
      if (ts.isArrayLiteralExpression(value)) {
        if (value.elements.some(ts.isSpreadElement)) fail(value, 'unproven fixture tuple');
        if (value.elements.length === 2) {
          const second = fixtureValue(value.elements[1]);
          if (!primitive(second)) {
            opts = second;
            input = value.elements[0];
            value = fixtureValue(input);
          }
        }
      }
      const fn = ts.isMethodDeclaration(value) ? value : callback(value);
      if (fn) {
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(input));
        if (fn.parameters[2]) info.add(fn.parameters[2]);
      } else if (!primitive(value) && !ts.isObjectLiteralExpression(value) && !ts.isArrayLiteralExpression(value)) {
        fail(value, 'unproven fixture value');
      }
      items.push({ name: prop.name.text, fn, opts });
    }
    fixtures.set(node, items);
  }

  // Vitest's object and builder signatures both call test fixtures with the
  // first parameter bound to the test context.
  function indexVitestFixtures(node) {
    const [first, second, third] = node.arguments;
    const bag = fixtureValue(first);
    if (!bag || node.arguments.length > 3) fail(node, 'unproven Vitest fixtures');
    const items = [];
    function fixtureScope(input) {
      if (absentOptions(input)) return 'fixtureContext';
      const opts = fixtureValue(input);
      if (!opts || !ts.isObjectLiteralExpression(opts)) fail(node, 'unproven Vitest fixture options');
      let role = 'fixtureContext';
      for (const prop of opts.properties) {
        if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name) || prop.name.text === '__proto__') {
          fail(prop, 'use explicit Vitest fixture options');
        }
        if (prop.name.text !== 'scope') continue;
        const scope = moduleName(prop.initializer);
        if (scope === 'file' || scope === 'worker') role = 'fixtureScope';
        else if (scope === 'test' || absentOptions(prop.initializer)) role = 'fixtureContext';
        else fail(prop, 'unproven Vitest fixture scope');
      }
      return role;
    }
    function add(name, input, role = 'fixtureContext') {
      const value = fixtureValue(input);
      if (!value) fail(node, 'unproven Vitest fixture value');
      const fn = ts.isMethodDeclaration(value) ? value : callback(value);
      if (fn) {
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(input));
        if (bindParameters(fn, role)) index(fn);
        items.push({ name, fn });
      } else if (!primitive(value) && !ts.isObjectLiteralExpression(value) && !ts.isArrayLiteralExpression(value)) {
        if (inertFixtureData(value)) return;
        const binding = registeredBinding(input, role);
        if (!['registeredCallback', 'fixtureData'].includes(binding[0])) fail(input, 'unproven Vitest fixture value');
        if (binding[0] === 'fixtureData' && binding[1] === 'array') protectFixtureArray(input);
      }
    }
    if (ts.isStringLiteralLike(bag) && second) {
      if (third && !absentOptions(third)) {
        add(bag.text, third, fixtureScope(second));
      } else {
        const value = fixtureValue(second);
        if (ts.isObjectLiteralExpression(value) && value.properties.some(
          prop => ['scope', 'auto', 'injected'].includes(prop.name?.text))) fixtureScope(second);
        else add(bag.text, second);
      }
    } else {
      if (!ts.isObjectLiteralExpression(bag) || node.arguments.length !== 1) fail(bag, 'unproven Vitest fixture object');
      for (const prop of bag.properties) {
        if (!(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) ||
            ts.isComputedPropertyName(prop.name) || prop.name.text === '__proto__') fail(prop, 'unproven Vitest fixture key');
        const input = ts.isMethodDeclaration(prop) ? prop : prop.initializer || prop.name;
        const value = fixtureValue(input);
        if (ts.isArrayLiteralExpression(value)) {
          if (value.elements.some(ts.isSpreadElement)) fail(value, 'unproven Vitest fixture tuple');
          const opts = value.elements[1] && fixtureValue(value.elements[1]);
          if (opts && ts.isObjectLiteralExpression(opts) && opts.properties.some(
            prop => ['scope', 'auto', 'injected'].includes(prop.name?.text) || ts.isSpreadAssignment(prop) ||
              (prop.name && ts.isComputedPropertyName(prop.name)))) {
            add(prop.name.text, value.elements[0], fixtureScope(value.elements[1]));
            continue;
          }
          // An unknown second element might turn a data array into a fixture tuple.
          if (opts && !primitive(opts) && !ts.isObjectLiteralExpression(opts) && !ts.isArrayLiteralExpression(opts)) {
            fail(opts, 'unproven Vitest fixture tuple');
          }
        }
        add(prop.name.text, input);
      }
    }
    fixtures.set(node, items);
  }

  // Vitest parseArguments consumes only the two slots after the title.
  // A function-valued title is never the handler. Hooks have no title.
  function absentOptions(arg) {
    const value = resolve(arg);
    return !!value && (ts.isVoidExpression(value) ||
      (ts.isIdentifier(value) && value.text === 'undefined' && !declaration(value)));
  }

  function omittedVitestOptions(arg, path) {
    if (absentOptions(arg)) return true;
    if (resolve(arg)?.kind !== ts.SyntaxKind.NullKeyword) return false;
    if (path.includes('describe') || path.includes('suite')) fail(arg, 'null Vitest suite options are invalid');
    return true;
  }

  function handler(args, path) {
    if (playwright) return args.at(-1);
    if (hooks.has(path.at(-1))) return args[0];
    if (!args[1]) return;
    if (vitest && omittedVitestOptions(args[1], path)) return args[2];
    if (ts.isObjectLiteralExpression(resolve(args[1])) || callback(args[2])) return args[2];
    return args[1];
  }

  function callbackRole(path) {
    if (path.includes('each')) return 'row';
    if (path.includes('describe') || path.includes('suite')) return path.includes('for') ? 'row' : 'suite';
    if (['beforeAll', 'afterAll', 'aroundAll'].includes(path.at(-1))) return 'suiteFixtures';
    return path.includes('for') || path.at(-1) === 'aroundEach' ? 'secondContext' : 'context';
  }

  function bindParameters(fn, role) {
    if (role === 'row' || role === 'suiteFixtures' || role === 'fixtureScope') return;
    const param = fn.parameters[role === 'secondContext' ? 1 : 0];
    if (!param) return;
    const bindings = role === 'suite' ? localTests : contexts;
    if (bindings.has(param)) return;
    bindings.add(param);
    return true;
  }

  function registeredBinding(arg, role) {
    const previousRole = resolvingFactory;
    resolvingFactory = role;
    try {
      return runner(arg);
    } finally {
      resolvingFactory = previousRole;
    }
  }

  // Index the handler before visiting its body, including named
  // functions declared before the call and repeated registrations.
  const handlers = new Map();
  function index(node) {
    if (ts.isCallExpression(node)) {
      const path = callPath(node);
      if (playwright && ['extend', 'use'].includes(path.at(-1))) indexFixtures(node);
      if (vitest && ['test', 'it'].includes(path[0]) && ['extend', 'override', 'scoped'].includes(path.at(-1))) {
        indexVitestFixtures(node);
        return ts.forEachChild(node, index);
      }
      if (!registration(node, path)) return ts.forEachChild(node, index);
      const arg = handler(node.arguments, path);
      const fn = callback(arg);
      if (playwright && ['test', 'describe', 'only', 'parallel', 'serial', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach']
        .includes(path.at(-1)) && !fn) fail(node, 'unproven runner callback');
      if (fn) {
        handlers.set(node, arg);
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(arg));
        if (playwright && fn.parameters[1]) info.add(fn.parameters[1]);
        if (kind === 'component' && bindParameters(fn, callbackRole(path))) index(fn);
      } else if (vitest && arg) {
        const role = callbackRole(path);
        const binding = registeredBinding(arg, role);
        if (binding[0] !== 'registeredCallback') {
          fail(arg, role === 'suite' ? 'unproven suite factory' : 'unproven Vitest handler');
        }
        handlers.set(node, arg);
      }
    }
    ts.forEachChild(node, index);
  }

  // Existing helpers consume project data for diagnostics. Only pass
  // TestInfo to a statically bound reader, never through another forwarder.
  // Check direct relative TS exports in the same revision as the caller.
  const readers = new Set();
  function verifyInfoReader(call, position) {
    const callee = resolve(call.expression);
    const def = ts.isIdentifier(callee) && declaration(callee);
    let fn = callback(callee), scope = context;
    if (def && ts.isImportSpecifier(def)) {
      const from = def.parent.parent.parent.moduleSpecifier.text;
      const path = readerPath(file, from);
      if (!path) fail(call, 'unproven TestInfo import');
      scope = analysis(path, read(path));
      fn = scope.parsed.statements.find(item => ts.isFunctionDeclaration(item) &&
        item.name?.text === (def.propertyName || def.name).text &&
        item.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword));
    }
    const param = fn?.parameters[position];
    if (!fn?.body || !param || !ts.isIdentifier(param.name) || param.dotDotDotToken ||
        call.arguments.some(ts.isSpreadElement)) fail(call, 'unproven TestInfo forwarder');
    if (readers.has(param)) return;
    function inspect(node) {
      if (ts.isIdentifier(node) && node.text === 'arguments') scope.fail(node, 'unproven TestInfo arguments');
      if (ts.isIdentifier(node) && scope.declaration(node) === param && node !== param.name) {
        const parent = node.parent;
        if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node ||
            !['project', 'config', 'title', 'timeout'].includes(parent.name.text) || ts.isAssignmentTarget(parent)) {
          scope.fail(node, 'only forward TestInfo for data reads');
        }
      }
      ts.forEachChild(node, inspect);
    }
    if (ts.isFunctionDeclaration(fn)) {
      function checkWrites(node) {
        if (ts.isIdentifier(node) && ts.isAssignmentTarget(node) && scope.declaration(node) === fn) {
          scope.fail(node, 'mutable TestInfo reader');
        }
        ts.forEachChild(node, checkWrites);
      }
      checkWrites(scope.parsed);
    }
    inspect(fn);
    readers.add(param);
  }

  // A runner can be invoked, qualified or given another immutable name.
  // Reject other uses at the reference itself, even when a later call has
  // no statically identifiable callee (assignment, object storage, wrapper).
  function checkReference(node) {
    if (ts.isIdentifier(node)) {
      if (!(ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent) || ts.isExportSpecifier(node.parent)) ||
          ts.isQualifiedName(node.parent) || ts.isTypeQueryNode(node.parent) ||
          (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return;
      if (node.text === 'arguments' && (playwright || kind === 'component')) {
        let owner = node.parent;
        while (owner && (!ts.isFunctionLike(owner) || ts.isArrowFunction(owner))) owner = owner.parent;
        if (active.has(owner)) fail(node, 'use explicit runner callback parameters');
      }
      if (fixtureBindings.size && fixtureBindings.has(declaration(node)) && !fixtureReads.has(node)) {
        fail(node, 'fixture settings escape their registration');
      }
      if (ts.isExportSpecifier(node.parent)) return;
      if (ts.isAssignmentTarget(node) && callbacks.has(declaration(node))) fail(node, 'mutable runner callback');
    } else if (ts.isCallExpression(node)) {
      const callee = runner(node.expression);
      if (callee.at(-1) === 'extend' && ts.isExpressionStatement(node.parent)) return;
      if (['jest', 'vi'].includes(callee[0])) {
        if (values.has(callee.at(-1)) || callee.at(-1).endsWith('Async')) return;
        let result = node;
        while (ts.isAwaitExpression(result.parent) || ts.isOuterExpression(result.parent)) result = result.parent;
        if (ts.isExpressionStatement(result.parent) || (ts.isArrowFunction(result.parent) &&
            ts.isCallExpression(result.parent.parent) && result.parent.parent.arguments.includes(result.parent))) return;
      } else if (callee.length && !['mergeTests', 'currentTask'].includes(callee[0]) && callee.at(-1) !== 'extend' && callee.at(-1) !== 'info' &&
          !(modifiers.has(callee.at(-1)) && !registration(node, callee))) return;
    } else if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) ||
        !['global', 'namespace', 'localModule'].includes(runner(node.expression)[0])) return;
    const path = runner(node);
    if (path[0] === 'global' || path[0] === 'namespace') {
      let value = node;
      while (ts.isOuterExpression(value.parent) || ts.isAwaitExpression(value.parent)) value = value.parent;
      const parent = value.parent;
      if (path[0] === 'global' && ts.isVariableDeclaration(parent) && !(parent.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'mutable global alias');
      }
      if (ts.isBinaryExpression(parent) && ts.isAssignmentOperator(parent.operatorToken.kind) && parent.right === value) {
        const target = parent.left;
        if ((path[0] === 'global' && ts.isIdentifier(target)) || (ts.isObjectLiteralExpression(target) &&
            target.properties.some(prop => runners.has(prop.name?.text) || ts.isSpreadAssignment(prop)))) {
          fail(node, 'mutable runner assignment');
        }
      }
      return;
    }
    if (!runners.has(path[0]) && !['module', 'localModule', 'currentTask'].includes(path[0])) return;
    let value = node;
    for (;;) {
      const parent = value.parent;
      if (ts.isOuterExpression(parent) || ts.isAwaitExpression(parent) ||
          (ts.isBinaryExpression(parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)) ||
          (ts.isConditionalExpression(parent) && parent.condition !== value)) {
        value = parent;
      } else if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === value) {
        const parts = runner(parent);
        if (!parts.length || (parts.at(-1) === 'info' && !playwright)) return;
        if (['jest', 'vi', 'testInfo'].includes(parts[0]) &&
            !['slow', 'setTimeout', 'retryTimes', 'setConfig', 'scoped'].includes(parts.at(-1))) return;
        value = parent;
      } else break;
    }
    const parent = value.parent;
    // Loading a module for side effects does not export its namespace.
    if (path[0] === 'localModule' && ts.isExpressionStatement(parent) && ts.isCallExpression(node) && value === node) return;
    if (forward && value === forward.right) return;
    if (ts.isTypeOfExpression(parent)) return;
    if (playwright && ts.isExportAssignment(parent) && path[0] === 'test') return;
    if (['testTask', 'testContext'].includes(path[0]) &&
        ((ts.isIfStatement(parent) && parent.expression === value) ||
         (ts.isConditionalExpression(parent) && parent.condition === value) ||
         (ts.isBinaryExpression(parent) && parent.left === value && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) ||
         (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken))) return;
    if ((ts.isCallExpression(parent) && parent.expression === value) ||
        (ts.isTaggedTemplateExpression(parent) && parent.tag === value)) return;
    if (ts.isVariableDeclaration(parent) && parent.initializer === value && (parent.parent.flags & ts.NodeFlags.Const)) {
      runner(value);
      return;
    }
    // Jest suite selectors do not take a deadline. A harness can return
    // describe or describe.skip, but must not export a case or hook this way.
    if (kind === 'integration' && ts.isPropertyAssignment(parent) &&
        ts.isReturnStatement(parent.parent.parent) && ts.isConditionalExpression(value) &&
        runner(value).join('.') === 'describe') return;
    if (ts.isReturnStatement(parent) && ts.isConditionalExpression(value) &&
        factoryResult(parent.parent.parent) === value && runner(value).length) return;
    if (ts.isCallExpression(parent) && runner(parent.expression)[0] === 'mergeTests' &&
        runner(value)[0] === 'test') return;
    if (path[0] === 'testInfo' && path.length === 1 && value === node && ts.isCallExpression(parent)) {
      return verifyInfoReader(parent, parent.arguments.indexOf(node));
    }
    fail(node, 'runner reference requires a direct call or immutable alias');
  }

  function identity(node, path, hook) {
    // Playwright hooks optionally take a title before the callback. The
    // second argument of a Jest hook is its deadline, never a title.
    const titled = !hook || (playwright && node.arguments.length > 1);
    const title = titled ? resolve(node.arguments[0]) : undefined;
    if (titled && (!title || !ts.isStringLiteralLike(title))) return;
    if (!path.some(part => modifiers.has(part))) return [path, title?.text];
    // Preserve the ordered rows including duplicates. Referenced tables may
    // be mutable, so only inline literal data has a stable local identity.
    const factory = resolve(node.expression);
    if (ts.isCallExpression(factory) && factory.arguments.length === 1) {
      const table = factory.arguments[0];
      if (ts.isArrayLiteralExpression(table) && table.elements.every(item =>
        ts.isNumericLiteral(item) || ts.isStringLiteralLike(item))) return [path, title?.text, table.getText()];
    }
  }

  function occurrence(key) {
    const id = JSON.stringify([scopes, key]);
    const index = occurrences.get(id) || 0;
    occurrences.set(id, index + 1);
    return [key, index];
  }
  function record(node, deadline, label) {
    if (file === bootstrap) fail(node, 'the bootstrap cannot override Jest timeouts');
    const position = occurrence(label);
    const ms = bound(deadline);
    if (Number.isFinite(ms) && ms > 0 && ms <= capMs) return;
    for (const fn of active) withOverrides.add(fn);
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    entries.push(identify({
      test: `${file}:${line} :: ${label}`,
      kind, metric: 'timeout',
      ...(Number.isFinite(ms) && ms > 0
        ? { configured_s: ms / 1000 }
        : { expression: deadline?.getText(parsed).replace(/\s+/g, ' ') || label }),
      cap_s: capMs / 1000,
    }, JSON.stringify([scopes, position, dynamicScope ? source : null])));
  }

  function options(node, arg, label) {
    // Only inline option bags are immutable at the call site. A const binding
    // to an object does not prevent subsequent changes through another alias.
    const object = ts.skipOuterExpressions(arg);
    if (!ts.isObjectLiteralExpression(object)) fail(arg, 'unproven runner options');
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) {
        fail(property, 'use explicit runner options without spreads or computed keys');
      }
      const name = property.name.text;
      if (name === '__proto__') fail(property, 'inherited runner options');
      checkAttempt(name, property.initializer, fail);
      if (['timeout', 'testTimeout', 'hookTimeout'].includes(name)) record(node, property.initializer, label);
    }
  }

  function visitCallback(node, fn) {
    if (!fn) return;
    if (active.has(fn)) fail(node, 'recursive runner callback');
    active.add(fn);
    ts.forEachChild(fn, visit);
    active.delete(fn);
  }

  function visit(node) {
    if (callbacks.has(node)) return;
    checkReference(node);
    // Registration counts inside arbitrary helpers or loops can depend on
    // distant inputs. Fail closed on edits to files with such exceptions.
    if (ts.isFunctionLike(node) || ts.isIterationStatement(node, false)) {
      dynamicScope++;
      ts.forEachChild(node, visit);
      dynamicScope--;
      return;
    }
    if (!ts.isCallExpression(node)) return ts.forEachChild(node, visit);
    const path = callPath(node);
    const root = path[0], member = path.at(-1);
    if (!runners.has(root)) return ts.forEachChild(node, visit);
    const args = node.arguments;
    const label = node.expression.getText(parsed);
    if (args.some(ts.isSpreadElement) && !['jest', 'vi'].includes(root)) fail(node, 'unproven runner arguments');
    if (member === 'retryTimes') fail(node, 'runner retries are disabled');
    if (fixtures.has(node)) {
      scopes.push(occurrence(path));
      for (const { name, fn, opts } of fixtures.get(node)) {
        scopes.push(occurrence(name));
        if (opts) options(node, opts, name + ' fixture timeout');
        visitCallback(node, fn);
        scopes.pop();
      }
      scopes.pop();
    } else if (member === 'setTimeout') record(node, args[0], label);
    else if (member === 'slow') record(node, null, 'test.slow() triples the active test timeout');
    else if (['configure', 'setConfig', 'scoped'].includes(member) && args.length) {
      options(node, args[0], label + ' timeout');
    } else if (registration(node, path)) {
      const hook = hooks.has(member);
      const id = identity(node, path, hook);
      if (!id) dynamicScope++;
      scopes.push(occurrence(id));
      if (playwright) {
        if (!hook && args.length === 3) options(node, args[1], label + ' timeout');
      } else if (hook) {
        if (args.length > 1) {
          if (ts.isObjectLiteralExpression(resolve(args[1]))) fail(args[1], 'expected a positional hook timeout');
          record(node, args[1], member + ' timeout');
        }
      } else {
        for (const arg of args.slice(1)) {
          if (handlers.get(node) === arg || (vitest && arg === args[1] && omittedVitestOptions(arg, path))) continue;
          const value = resolve(arg);
          if (ts.isObjectLiteralExpression(value) || (arg === args[1] && args.length === 3 && handlers.get(node) === args[2])) {
            options(node, arg, root + ' timeout');
          } else if (arg !== args[1]) record(node, arg, root + ' timeout');
        }
      }
      visitCallback(node, callback(handlers.get(node)));
      ts.forEachChild(node, visit);
      scopes.pop();
      if (!id) dynamicScope--;
      return;
    }
    ts.forEachChild(node, visit);
  }
  // An extra use of a named body outside registration (for example inside
  // another callback) could run its deadline again without adding a row.
  function checkCallbackUse(node) {
    if (ts.isIdentifier(node) && (ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent)) &&
        !callbackReads.has(node) && withOverrides.has(callback(node))) {
      const parent = node.parent;
      if (!ts.isVariableDeclaration(parent) || parent.initializer !== node || !(parent.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'register timeout callbacks directly');
      }
    }
    ts.forEachChild(node, checkCallbackUse);
  }
  if (exportName) {
    const result = exportedBinding();
    if (result[0] === 'fixtureData' && result[1] === 'array' && result[2] !== file) {
      // A mutable array may cross a static forwarding module. Executable
      // statements can turn it into a callback tuple before registration.
      const alias = expression => ts.isIdentifier(expression) ||
        (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression));
      const forwards = parsed.statements.every(stmt =>
        (ts.isImportDeclaration(stmt) && !!stmt.importClause) || ts.isExportDeclaration(stmt) ||
        (ts.isExportAssignment(stmt) && alias(stmt.expression)) ||
        (ts.isVariableStatement(stmt) && !!(stmt.declarationList.flags & ts.NodeFlags.Const) &&
          stmt.declarationList.declarations.every(def => ts.isIdentifier(def.name) && def.initializer && alias(def.initializer))));
      if (!forwards) fail(parsed, 'mutable fixture array passes through an executable re-export');
    }
    return result;
  }
  index(parsed);
  visit(parsed);
  if (withOverrides.size) checkCallbackUse(parsed);
  return entries;
}

module.exports = { inventory, runnerGraph, workspaceManifest, testKind, runtimeKind, sourceFile, analysis, checkAttempt, bootstrap, readerPath };
