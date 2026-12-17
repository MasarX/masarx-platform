'use strict';
const { fileWall } = require('./file-cost.cjs');

// Jest 29 perfStats starts after environment construction and ends before
// teardown. Scheduler events surround the entire worker call, including errors.
module.exports = class FileWallReporter {
  starts = new Map();
  walls = new Map();

  onTestFileStart({ path }) {
    if (this.starts.has(path) || this.walls.has(path)) throw new Error('Duplicate Jest file start');
    this.starts.set(path, Date.now());
  }

  onTestFileResult({ path }) {
    this.walls.set(path, fileWall(this.starts.get(path), Date.now()));
    this.starts.delete(path);
  }

  onRunComplete(_contexts, results) {
    if (this.starts.size) throw new Error('Unfinished Jest file timing');
    // Jest's JSON formatter retains aggregate properties, even when it
    // replaces a failed or skipped suite's native timestamps with placeholders.
    results.fileWalls = Object.fromEntries(this.walls);
  }
};
