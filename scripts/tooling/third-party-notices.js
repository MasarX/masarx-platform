const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile } = require('../ops/ci/package-lock-generator');

const LOCKFILES = ['package-lock.json', 'tooling/apps/deploy/package-lock.json'];
const NOTICE = 'THIRD-PARTY-NOTICES';
const COMMAND = 'node scripts/tooling/third-party-notices.js';
const USAGE = `Usage: ${COMMAND} --write|--check`;
const HEADER = ['Package | Version | Declared terms', '--- | --- | ---'];
const PACKAGE_NAME = /^(?:@[^/|@\s]+\/)?[^/|@\s]+$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readText(root, file) {
  try {
    return UTF8.decode(fs.readFileSync(path.join(root, file)));
  } catch (error) {
    throw new Error(`${file}: cannot read UTF-8 file (${error.code})`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readPackages(root, file) {
  const source = readText(root, file);
  let lock;
  try {
    lock = JSON.parse(source);
  } catch {
    throw new Error(`${file}: invalid JSON`);
  }
  if (lock?.lockfileVersion !== 3 || !isRecord(lock.packages) || !isRecord(lock.packages[''])) {
    throw new Error(`${file}: expected an npm v3 lockfile with a packages map and root entry`);
  }
  return lock.packages;
}

function packageRows(root, file) {
  const packages = readPackages(root, file);
  const { workspaces = [] } = packages[''];
  if (!Array.isArray(workspaces) || !workspaces.every(pattern => typeof pattern === 'string' && pattern)) {
    throw new Error(`${file}: expected workspace path patterns in the root entry`);
  }

  const rows = [];
  for (const [location, descriptor] of Object.entries(packages)) {
    const label = `${file}: ${location || '(root package)'}`;
    if (!isRecord(descriptor)) throw new Error(`${label}: expected a package descriptor`);

    const segments = location.split('/');
    const modulesIndex = segments.lastIndexOf('node_modules');
    if (modulesIndex === -1) continue;
    const installedName = segments.slice(modulesIndex + 1).join('/');
    if (!PACKAGE_NAME.test(installedName)) throw new Error(`${label}: invalid install path`);

    let entry = descriptor;
    if (descriptor.link === true) {
      const target = descriptor.resolved;
      if (typeof target !== 'string' || !target || !Object.hasOwn(packages, target)
          || !isRecord(packages[target]) || packages[target].link) {
        throw new Error(`${label}: invalid link target`);
      }
      // Linked workspace packages belong to this project. Third-party links use their target metadata.
      if (workspaces.some(pattern => path.posix.matchesGlob(target, pattern))) continue;
      entry = packages[target];
    } else if (descriptor.link !== undefined && descriptor.link !== false) {
      throw new Error(`${label}: expected a boolean link flag`);
    }

    const { name = installedName, version, license = 'Not declared' } = entry;
    if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
      throw new Error(`${label}: invalid package name`);
    }
    if (typeof version !== 'string' || !VERSION.test(version)) {
      throw new Error(`${label}: missing or invalid version`);
    }
    if (typeof license !== 'string' || !license || license !== license.trim() || /[|\r\n]/.test(license)) {
      throw new Error(`${label}: invalid license declaration`);
    }
    rows.push(`${name} | ${version} | ${license}`);
  }
  return rows;
}

function tableBounds(source) {
  const markers = [...source.matchAll(/^<!-- (BEGIN|END) GENERATED NPM PACKAGE TABLE -->(\r?\n|$)/gm)];
  const [begin, end] = markers;
  if (markers.length !== 2 || begin[1] !== 'BEGIN' || end[1] !== 'END' || !begin[2]) {
    throw new Error(`${NOTICE}: expected one ordered pair of generated table markers`);
  }
  return { start: begin.index + begin[0].length, end: end.index, newline: begin[2] };
}

function describeDrift(actual, expectedRows) {
  const actualRows = actual.split(/\r?\n/).slice(HEADER.length, -1);
  const actualSet = new Set(actualRows);
  const expectedSet = new Set(expectedRows);
  const missing = expectedRows.filter(row => !actualSet.has(row));
  const unexpected = [...actualSet].filter(row => !expectedSet.has(row));
  const details = [`${NOTICE} differs from the committed npm lockfiles.`];
  for (const [label, rows] of [['Missing', missing], ['Unexpected', unexpected]]) {
    if (rows.length) details.push(`${label} entries (${rows.length}, up to 5 shown):\n  ${rows.slice(0, 5).join('\n  ')}`);
  }
  if (!missing.length && !unexpected.length) details.push('Table formatting, ordering, or duplicate rows differ.');
  details.push(`Regenerate with ${COMMAND} --write.`);
  return details.join('\n');
}

function syncNotices(root, mode) {
  if (mode !== '--write' && mode !== '--check') {
    throw new Error(USAGE);
  }
  const rows = [...new Set(LOCKFILES.flatMap(file => packageRows(root, file)))].sort();
  const source = readText(root, NOTICE);
  const { start, end, newline } = tableBounds(source);
  const expected = [...HEADER, ...rows, ''].join(newline);
  const actual = source.slice(start, end);
  if (actual !== expected) {
    if (mode === '--check') throw new Error(describeDrift(actual, rows));
    atomicWriteFile(path.join(root, NOTICE), source.slice(0, start) + expected + source.slice(end));
  }
  return rows.length;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) throw new Error(USAGE);
    const count = syncNotices(path.resolve(__dirname, '../..'), args[0]);
    console.log(`${NOTICE} matches both npm lockfiles (${count} entries).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { syncNotices };
