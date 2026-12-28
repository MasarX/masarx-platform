const fs = require('fs');
const path = require('path');

// Reuse a restored transform cache when JEST_CACHE_DIR is set (PR read-only / main save);
// otherwise keep per-run mkdtempSync isolation under RUNNER_TEMP.
const JEST_CACHE_DIRECTORY = process.env.JEST_CACHE_DIR
  ? path.resolve(process.env.JEST_CACHE_DIR)
  : (process.env.RUNNER_TEMP
    ? fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'masarx-jest-'))
    : path.join(process.cwd(), '.cache', 'jest'));

const JEST_SCRIPT_WORKERS = ['test:unit', 'test:ui'].includes(process.env.npm_lifecycle_event)
  ? { maxWorkers: process.env.JEST_SHARD ? 4 : 1 }
  : {};

const WORKTREE_JEST_ROOTS = [
  '<rootDir>/tests',
  '<rootDir>/scripts',
  '<rootDir>/config',
  '<rootDir>/apps',
  '<rootDir>/packages',
  '<rootDir>/supabase',
];

const WORKTREE_UNIT_JEST_ROOTS = [
  '<rootDir>/tests',
];

const WORKTREE_TEMP_IGNORE_PATTERNS = [
  '<rootDir>/.tmp/',
];

module.exports = {
  JEST_CACHE_DIRECTORY,
  JEST_SCRIPT_WORKERS,
  WORKTREE_JEST_ROOTS,
  WORKTREE_UNIT_JEST_ROOTS,
  WORKTREE_TEMP_IGNORE_PATTERNS,
};
