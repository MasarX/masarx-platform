'use strict';
const { execFileSync } = require('node:child_process');
const { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, resolve, sep } = require('node:path');
const { sourceLintScopes, sourcePattern } = require('./tasks.cjs');
// The scanner's Git reader disables hooks. Installation must see the caller's effective config.
const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const hooks = ['pre-commit', 'pre-push'];
const files = new Map([
  // Git for Windows needs LF shebangs in the installed snapshot.
  ...hooks.map(hook => [hook, Buffer.from(readFileSync(join(__dirname, 'hooks', hook), 'utf8').replace(/\r\n/g, '\n'))]),
  ['lint-frontend.js', readFileSync(join(__dirname, '../tooling/lint-frontend.js'))],
  ['source-lint.json', Buffer.from(JSON.stringify({ scopes: sourceLintScopes(), pattern: sourcePattern.source }))],
  ...['console-v2-format.cjs', 'hook-tools.cjs', 'privacy-check.cjs', 'target-policy.cjs'].map(file => [file, readFileSync(join(__dirname, file))]),
]);

function gitPath(args) {
  return resolve(git(['rev-parse', '--path-format=absolute', ...args]).trim());
}

function verified(directory) {
  try {
    for (const hook of hooks) accessSync(join(directory, hook), constants.X_OK);
    return [...files].every(([file, bytes]) => bytes.equals(readFileSync(join(directory, file))));
  } catch {
    return false;
  }
}

function main(mode) {
  const common = gitPath(['--git-common-dir']);
  const active = gitPath(['--git-path', 'hooks']);
  const managed = join(common, 'privacy-hooks');
  const installed = dirname(active) === managed && basename(active).startsWith('version-');
  if (installed && verified(active)) {
    console.log('Shared Git hooks verified.');
    return;
  }
  if (mode === '--verify') throw new Error('Shared Git hooks are missing or out of date. Run this script without --verify.');
  if (!installed && (active !== join(common, 'hooks') ||
      (existsSync(active) && readdirSync(active).some(file => !file.endsWith('.sample'))))) {
    throw new Error('An existing hooks directory is configured. Integrate or relocate those hooks before installing.');
  }

  mkdirSync(managed, { recursive: true });
  const next = mkdtempSync(join(managed, 'version-'));
  try {
    for (const [file, bytes] of files) {
      writeFileSync(join(next, file), bytes, { mode: hooks.includes(file) ? 0o755 : 0o644 });
    }
    if (!verified(next)) throw new Error('Could not verify installed hook files.');
    // Git sees the new snapshot only after all of its files have been written.
    git(['config', '--local', 'core.hooksPath', next.split(sep).join('/')]);
  } catch (error) {
    rmSync(next, { recursive: true, force: true });
    throw error;
  }
  if (gitPath(['--git-path', 'hooks']) !== next) throw new Error('Another Git setting overrides the installed hooks path.');
  console.log('Shared Git hooks installed and verified.');
}

try {
  const [, , mode, ...extra] = process.argv;
  if ((mode && mode !== '--verify') || extra.length) throw new Error('Usage: install-privacy-hook.cjs [--verify]');
  main(mode);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
