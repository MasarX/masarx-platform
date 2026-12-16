'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { basename, dirname, join, resolve, sep } = require('node:path');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

function lockHash(root) {
  const file = join(root, 'package-lock.json');
  if (!existsSync(file)) throw new Error(`Missing ${file}. Restore it or install dependencies locally.`);
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function hookTool(name, workspace = '.') {
  const local = resolve('.');
  const locate = root => [join(root, workspace), root]
    .map(dir => join(dir, 'node_modules', name)).find(dir => existsSync(dir));
  const installed = locate(local);
  if (installed) return installed;

  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  const main = dirname(common);
  const missing = new Error(`Cannot find module '${name}'. Install node_modules in this worktree.`);
  if (main === local || basename(common) !== '.git' ||
      git('worktree', 'list', '--porcelain', '-z').split('\0')[0] !== 'worktree ' + main.split(sep).join('/')) {
    throw missing;
  }
  if (lockHash(local) !== lockHash(main)) {
    throw new Error('The worktree and main checkout package-lock.json files differ. Install dependencies locally.');
  }
  const shared = locate(main);
  if (!shared) throw missing;

  // Flat config imports resolve from the config URL, independently of ESLint's cwd.
  // Rebase package lookups only. Relative rules and config files stay in this worktree.
  if (name === 'eslint') {
    if (typeof registerHooks !== 'function') {
      throw new Error('Sharing ESLint requires node:module.registerHooks. Use the Node version in .nvmrc or install dependencies locally.');
    }
    const from = pathToFileURL(local + sep).href;
    const to = pathToFileURL(main + sep).href;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(from) && /^[@\w-]/.test(specifier) && !specifier.includes(':')) {
          return nextResolve(specifier, { ...context, parentURL: to + context.parentURL.slice(from.length) });
        }
        return nextResolve(specifier, context);
      },
    });
  }
  return shared;
}

module.exports = { hookTool };
