'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const sourceDir = 'apps/console-v2/src';
const extensions = ['ts', 'tsx', 'css', 'json'];
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function prettier(staged = false) {
  const manifest = staged
    ? path.join(require('./hook-tools.cjs').hookTool('prettier', path.dirname(sourceDir)), 'package.json')
    : require.resolve('prettier/package.json', { paths: [path.resolve(sourceDir)] });
  const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return path.resolve(path.dirname(manifest), typeof bin === 'string' ? bin : bin.prettier);
}

const git = (...args) => execFileSync('git', args, {
  stdio: ['ignore', 'pipe', 'pipe'],
  maxBuffer: 16 * 1024 * 1024,
});

function existsAtBase(base, file) {
  try {
    git('cat-file', '-e', `${base}:${file}`);
    return true;
  } catch (error) {
    // A failed object lookup alone cannot distinguish an absent path from an unreadable object.
    if (error.status !== 128 || git('--literal-pathspecs', 'ls-tree', '-z', base, '--', file).length) {
      throw error;
    }
    return false;
  }
}

function isFormatted(ref, file, cli = prettier()) {
  const input = git('cat-file', 'blob', `${ref}:${file}`);
  decoder.decode(input);
  const result = spawnSync(process.execPath, [cli, '--check', '--stdin-filepath', file], {
    input,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  // Prettier's stdin check can report a syntax error on stderr and still exit with status 0.
  if (result.stderr || (result.status !== 0 && result.status !== 1)) {
    throw new Error(`Prettier failed on the ${ref ? 'base' : 'staged'} version of ${JSON.stringify(file)} (${result.signal ?? result.status}).\n${result.stderr.trimEnd()}`);
  }
  return result.status === 0;
}

function checkStaged() {
  const paths = extensions.map(ext => `:(glob)${sourceDir}/**/*.${ext}`);
  // With rename detection off, only M has a base blob, even on an unborn branch.
  const diff = git('diff', '--cached', '--name-status', '--no-renames', '--diff-filter=AM', '-z', '--', ...paths);
  if (!diff.length) return;
  const cli = prettier(true);
  const fields = decoder.decode(diff).split('\0');
  for (let i = 0; i < fields.length - 1; i += 2) {
    const file = fields[i + 1];
    if (fields[i] === 'M' && !isFormatted('HEAD', file, cli)) continue;
    if (!isFormatted('', file, cli)) throw new Error(`Prettier check failed for ${JSON.stringify(file)}.`);
  }
}

function baseSource(base, file) {
  return existsAtBase(base, file) ? decoder.decode(git('cat-file', 'blob', `${base}:${file}`)) : null;
}

function changedFiles(baseRef, headRef, paths, configPaths = []) {
  if (!baseRef || !headRef) throw new Error('Pass the base and head commits to check.');
  const resolve = ref => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim();
  const base = resolve(baseRef);
  const head = resolve(headRef);
  const names = (...args) => decoder.decode(git(...args)).split('\0').filter(Boolean);
  const diff = (filter, paths) => names('diff', '--name-only', '--no-renames', filter, '-z', base, head, '--', ...paths);
  // Deleted rules also invalidate selection. Expand only to tracked files in the tested tree.
  const full = configPaths.length > 0 && diff('--diff-filter=AMTD', configPaths).length > 0;
  const files = full ? names('ls-tree', '-r', '--name-only', '-z', head, '--', ...paths) : diff('--diff-filter=AMT', paths);
  return { base, files, full };
}

function checkDiff(baseRef, headRef) {
  const paths = extensions.map(ext => `:(glob)${sourceDir}/**/*.${ext}`);
  const { base, files } = changedFiles(baseRef, headRef, paths);
  const enforce = [];
  for (const file of files) {
    if (!existsAtBase(base, file) || isFormatted(base, file)) {
      // Prettier treats nonexistent paths as globs. Only pass literal, regular files.
      if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
      decoder.decode(fs.readFileSync(file));
      enforce.push(file);
    } else {
      console.log(`Skipping existing Prettier drift in ${JSON.stringify(file)}.`);
    }
  }
  if (enforce.length) {
    const result = spawnSync(process.execPath, [prettier(), '--check', '--', ...enforce], {
      stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.stderr || result.status !== 0) {
      throw new Error(`Prettier failed at head (${result.signal ?? result.status}).\n${result.stderr.trimEnd()}`);
    }
  }
}

function formatAll({ write = false } = {}) {
  if (write && process.env.CI === 'true') throw new Error('--write is disabled in CI');
  const pattern = `${sourceDir}/**/*.{${extensions.join(',')}}`;
  execFileSync(process.execPath, [prettier(), write ? '--write' : '--check', '--', pattern], { stdio: 'inherit' });
}

function checkAll() {
  formatAll();
}

if (require.main === module) {
  try {
    if (process.argv[2] === '--staged') checkStaged();
    else checkDiff(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { sourceDir, extensions, changedFiles, baseSource, checkStaged, checkDiff, checkAll, formatAll };
