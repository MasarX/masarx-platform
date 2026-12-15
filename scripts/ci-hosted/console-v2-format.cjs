'use strict';

const { execFileSync, spawnSync } = require('node:child_process');

const prettier = 'node_modules/prettier/bin/prettier.cjs';
const sourcePaths = ['ts', 'tsx', 'css', 'json'].map(ext => `:(glob)apps/console-v2/src/**/*.${ext}`);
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

function isFormatted(ref, file) {
  const result = spawnSync(process.execPath, [prettier, '--check', '--stdin-filepath', file], {
    input: git('cat-file', 'blob', `${ref}:${file}`),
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
  // With rename detection off, only M has a base blob, even on an unborn branch.
  const diff = git('diff', '--cached', '--name-status', '--no-renames', '--diff-filter=AM', '-z', '--', ...sourcePaths);
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(diff).split('\0');
  for (let i = 0; i < fields.length - 1; i += 2) {
    const file = fields[i + 1];
    if (fields[i] === 'M' && !isFormatted('HEAD', file)) continue;
    if (!isFormatted('', file)) throw new Error(`Prettier check failed for ${JSON.stringify(file)}.`);
  }
}

function check(baseRef, headRef) {
  if (!baseRef || !headRef) throw new Error('Pass the base and head commits to check.');
  const resolve = ref => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim();
  const base = resolve(baseRef);
  const head = resolve(headRef);
  const diff = git('diff', '--name-only', '--no-renames', '--diff-filter=AMT', '-z', base, head, '--', ...sourcePaths);
  const files = new TextDecoder('utf-8', { fatal: true }).decode(diff).split('\0').filter(Boolean);
  const enforce = [];
  for (const file of files) {
    if (!existsAtBase(base, file) || isFormatted(base, file)) {
      enforce.push(file);
    } else {
      console.log(`Skipping existing Prettier drift in ${JSON.stringify(file)}.`);
    }
  }
  if (enforce.length) execFileSync(process.execPath, [prettier, '--check', '--', ...enforce], { stdio: 'inherit' });
}

try {
  if (process.argv[2] === '--staged') checkStaged();
  else check(process.argv[2], process.argv[3]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
