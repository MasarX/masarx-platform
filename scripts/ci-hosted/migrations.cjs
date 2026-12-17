'use strict';
const crypto = require('node:crypto');
const { git, targetFile } = require('./target-policy.cjs');
const { functionDefinitions, preservesBody } = require('./migration-functions.cjs');
const prefix = 'supabase/migrations/';
const filename = /^(\d+)_[a-zA-Z0-9_.-]+\.sql$/;
function expiryDate(value, now = new Date()) {
  const date = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value
    || value < now.toISOString().slice(0, 10)) throw new Error('Malformed or expired migration exception expiry');
  return value;
}
function exceptions(text, now = new Date()) {
  const allowed = new Map();
  if (!text.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith('#'))) return allowed;
  let expiry;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('expires ')) {
      if (expiry) throw new Error('Duplicate migration exception expiry');
      expiry = expiryDate(line.slice(8), now); continue;
    }
    const match = /^(\d+_[a-zA-Z0-9_.-]+\.sql) ([a-f0-9]{64})$/.exec(line);
    if (!match || allowed.has(match[1])) throw new Error('Malformed/duplicate migration exception; exact basename and SHA-256 required');
    allowed.set(match[1], match[2]);
  }
  if (!expiry) throw new Error('Migration exception file requires an explicit expiry');
  return allowed;
}
function orderFloor(baseFiles) {
  const names = baseFiles.filter(file => file.startsWith(prefix) && filename.test(file.slice(prefix.length))).map(file => file.slice(prefix.length));
  const stamps = names.map(name => name.split('_')[0]);
  const stamp = stamps.reduce((max, version) => version > max ? version : max, '');
  return { numeric: stamps.reduce((max, version) => BigInt(version) > max ? BigInt(version) : max, -1n), stamp,
    name: names.reduce((max, name) => name > max ? name : max, ''), latest: names.find(name => name.startsWith(`${stamp}_`)) };
}
function orderViolations(baseFiles, changes) {
  const { stamp, latest } = orderFloor(baseFiles);
  return changes.flatMap(([status, file]) => {
    if (status !== 'A' || !file.startsWith(prefix) || file.startsWith(`${prefix}archive/`)) return [];
    const version = filename.exec(file.slice(prefix.length))?.[1];
    if (!version || version > stamp) return [];
    return [`Migration order violation for ${file}. Base latest is ${prefix}${latest}. To fix it, re-stamp after ${stamp}.`];
  });
}
function outOfOrder(name, floor) {
  if (!filename.test(name)) return true;
  const stamp = name.split('_')[0];
  return BigInt(stamp) <= floor.numeric || stamp <= floor.stamp || name <= floor.name;
}
function assess(baseFiles, changes, allowed, objects) {
  const floor = orderFloor(baseFiles);
  const failed = []; const tolerated = []; const added = new Set();
  for (const [status, file] of changes) {
    const name = file.slice(prefix.length);
    const valid = file.startsWith(prefix) && filename.test(name);
    const object = objects.get(file);
    if (['A', 'M'].includes(status) && object?.mode !== '100644') { failed.push(`${status}: ${file} (not a plain 100644 file)`); continue; }
    if (status === 'A' && valid) {
      const stamp = BigInt(name.split('_')[0]).toString();
      if (added.has(stamp)) { failed.push(`duplicate stamp: ${file}`); continue; }
      added.add(stamp);
    }
    const oldAddition = status === 'A' && (!valid || outOfOrder(name, floor));
    if (status === 'A' && !oldAddition) continue;
    if (valid && allowed.has(name) && /^[a-f0-9]{64}$/.test(object?.digest || '') && allowed.get(name) === object.digest && (status === 'M' || oldAddition)) tolerated.push(file);
    else failed.push(`${status}: ${file}`);
  }
  return { failed, tolerated, last: floor.numeric.toString(), lastStamp: floor.stamp, lastName: floor.name };
}
function treeAt(revision, read) {
  const objects = new Map();
  for (const line of read(['ls-tree', '-r', '-z', revision, '--', prefix]).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, type, blob] = line.slice(0, tab).split(' ');
    objects.set(line.slice(tab + 1), { mode, type, blob });
  }
  return objects;
}

function readBlobs(objects, files, visit, read) {
  if (!files.length) return;
  const input = files.map(file => objects.get(file).blob).join('\n') + '\n';
  const raw = read(['cat-file', '--batch'], null, input);
  let offset = 0;
  for (const file of files) {
    const end = raw.indexOf(10, offset);
    const [id, type, size] = raw.subarray(offset, end).toString('ascii').split(' ');
    if (end < 0 || id !== objects.get(file).blob || type !== 'blob' || !/^\d+$/.test(size)) throw new Error('Invalid migration blob response');
    const length = Number(size);
    const start = end + 1;
    if (!Number.isSafeInteger(length) || start + length >= raw.length || raw[start + length] !== 10) throw new Error('Truncated migration content');
    visit(file, raw.subarray(start, start + length));
    offset = start + length + 1;
  }
  if (offset !== raw.length) throw new Error('Unexpected migration batch content');
}

function objectsAt(revision, changes, read = git, onContent = () => {}) {
  const objects = treeAt(revision, read);
  const selected = [...new Set(changes.filter(([status]) => ['A', 'M'].includes(status)).map(([, file]) => file))]
    .filter(file => objects.get(file)?.mode === '100644');
  readBlobs(objects, selected, (file, content) => {
    objects.get(file).digest = crypto.createHash('sha256').update(content).digest('hex');
    onContent(file, content);
  }, read);
  return objects;
}

function pullRequestFork(base, read) {
  const head = read(['rev-parse', '--verify', 'HEAD^2']).trim();
  const mergeBase = () => read(['merge-base', base, head]).trim();
  try {
    return mergeBase();
  } catch {
    if (read(['rev-parse', '--is-shallow-repository']).trim() !== 'true') {
      throw new Error('Cannot determine the pull request fork point from the target and PR head.');
    }
  }
  try {
    // Reuse the same filtered history as the later commit privacy check.
    read(['config', 'remote.origin.promisor', 'true']);
    read(['config', 'remote.origin.partialclonefilter', 'blob:none']);
    read(['fetch', '--no-tags', '--filter=blob:none', '--unshallow', 'origin', base, head], 'utf8', undefined, 40000);
    return mergeBase();
  } catch {
    throw new Error('Cannot determine the pull request fork point. Fetch target and PR history and rerun the migration check.');
  }
}

function activeMigration(file) {
  return file.startsWith(prefix) && filename.test(file.slice(prefix.length));
}

function latestDefinitions(objects, signatures, minFile, read) {
  const files = [...objects.keys()].filter(file => file >= minFile && activeMigration(file)).sort().reverse();
  const latest = new Map();
  const remaining = new Set(signatures);
  const batchSize = 64;
  for (let index = 0; index < files.length && remaining.size; index += batchSize) {
    readBlobs(objects, files.slice(index, index + batchSize), (file, content) => {
      if (!remaining.size) return;
      const definitions = functionDefinitions(content.toString('utf8'), remaining).reverse();
      for (const definition of definitions) {
        if (remaining.delete(definition.signature)) latest.set(definition.signature, { ...definition, file });
      }
    }, read);
  }
  return latest;
}

function overwriteViolations(base, pending, read = git) {
  if (!pending.length) return [];
  const fork = pullRequestFork(base, read);
  if (fork === base) return [];
  const target = treeAt(base, read);
  const original = treeAt(fork, read);
  const changed = file => target.get(file).blob !== original.get(file)?.blob;
  const firstChanged = [...target.keys()].filter(file => activeMigration(file) && changed(file)).sort()[0];
  if (!firstChanged) return [];

  const latest = latestDefinitions(target, pending.map(definition => definition.signature), firstChanged, read);
  const overlapping = pending.filter(definition => {
    const current = latest.get(definition.signature);
    return current && changed(current.file) && definition.directive !== current.file.slice(prefix.length);
  });
  const previous = latestDefinitions(original, overlapping.map(definition => definition.signature), prefix, read);
  return overlapping.flatMap(definition => {
    const current = latest.get(definition.signature);
    if (preservesBody(previous.get(definition.signature)?.body, current.body, definition.body)) return [];
    const source = current.file.slice(prefix.length);
    return [`Function overwrite in ${definition.file}: ${definition.signature} was updated on the target by ${source} after the PR forked. `
      + `Rebuild from the target definition, or record the reviewed reconciliation with "-- reconcile-function: ${source}" immediately above CREATE FUNCTION.`];
  });
}

function migrationDiff(base, read = git, head = 'HEAD') {
  if (!/^[a-f0-9]{40}$/.test(base || '')) throw new Error('Invalid migration base SHA');
  const baseFiles = read(['ls-tree', '-r', '--name-only', '-z', base, '--', prefix]).split('\0').filter(Boolean);
  const fields = read(['diff', '--no-renames', '--name-status', '-z', base, head, '--', prefix]).split('\0').filter(Boolean);
  if (fields.length % 2) throw new Error('Malformed migration diff');
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) changes.push([fields[i], fields[i + 1]]);
  return { baseFiles, changes };
}
function checkRevision(base, head = 'HEAD') {
  const { baseFiles, changes } = migrationDiff(base, git, head);
  const violations = orderViolations(baseFiles, changes);
  for (const message of violations) console.error(message);
  if (violations.length) throw new Error('Migration order check failed');
  const allowed = exceptions(targetFile('config/ci/migration-append-only-exceptions.txt', base));
  const pending = [];
  const additions = new Set(changes.filter(([status, file]) => status === 'A' && activeMigration(file)).map(([, file]) => file));
  const objects = objectsAt(head, changes, git, (file, content) => {
    if (process.env.GITHUB_EVENT_NAME === 'pull_request' && additions.has(file)) {
      for (const definition of functionDefinitions(content.toString('utf8'))) pending.push({ ...definition, file });
    }
  });
  const verdict = assess(baseFiles, changes, allowed, objects);
  for (const file of verdict.tolerated) console.log(`TOLERATED content-bound migration exception from target: ${file}`);
  for (const file of verdict.failed) console.error(`Append-only violation: ${JSON.stringify(file)}`);
  if (verdict.failed.length) throw new Error('Migration append-only check failed');
  const overwrites = overwriteViolations(base, pending);
  for (const message of overwrites) console.error(message);
  if (overwrites.length) throw new Error('Migration function overwrite check failed');
  console.log('PASS: migration order, plain-file modes, expiring content-bound exceptions and PR function reconciliation');
}
function checkPush(before) {
  const parent = git(['rev-parse', '--verify', 'HEAD~1^{commit}']).trim();
  if (!before || /^0{40}$/.test(before) || before === parent) return checkRevision(parent);
  if (!/^[a-f0-9]{40}$/.test(before)) throw new Error('Invalid migration push base SHA');

  // A net diff can hide reversed additions or a later edit to a new migration.
  if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    const event = JSON.parse(require('node:fs').readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if (!Array.isArray(event.commits) || !event.commits.length) throw new Error('Missing migration push history');
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['fetch', '--no-tags', `--depth=${event.commits.length + 1}`, 'origin', head]);
  }
  const commits = git(['rev-list', '--first-parent', '--reverse', `${before}..HEAD`]).trim().split('\n');
  if (!commits[0] || git(['rev-parse', '--verify', `${commits[0]}^1`]).trim() !== before) {
    throw new Error('Incomplete migration push history');
  }
  let base = before;
  for (const head of commits) {
    checkRevision(base, head);
    base = head;
  }
}
function main() {
  if (process.argv[2] === '--push') return checkPush(process.argv[3]);
  checkRevision(process.argv[2]);
}
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { exceptions, assess, objectsAt, orderFloor, outOfOrder, expiryDate, migrationDiff, orderViolations, checkPush };
