'use strict';

const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

// SemVer permits prerelease and build identifiers. Numeric prerelease identifiers cannot start with zero.
const exactSemver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function validateDetoxArchive(manifest, lockfile) {
  const version = manifest?.devDependencies?.detox;
  if (typeof version !== 'string' || !exactSemver.test(version)) {
    throw new Error('package.json devDependencies.detox must be an exact SemVer pin.');
  }

  const entry = lockfile?.packages?.['node_modules/detox'];
  if (!entry || entry.version !== version) {
    throw new Error('package-lock.json node_modules/detox must match the Detox version in package.json.');
  }

  const url = entry.resolved;
  if (url !== `https://registry.npmjs.org/detox/-/detox-${version}.tgz`) {
    throw new Error('package-lock.json must resolve Detox to its exact npm registry tarball URL.');
  }

  const { integrity } = entry;
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error('package-lock.json Detox integrity must use SHA-512.');
  }
  const base64 = integrity.slice('sha512-'.length);
  const digest = Buffer.from(base64, 'base64');
  // Node's decoder tolerates whitespace and invalid characters. Require a canonical round trip.
  if (digest.length !== 64 || digest.toString('base64') !== base64) {
    throw new Error('package-lock.json Detox integrity must contain a canonical base64 SHA-512 digest.');
  }
  return { version, url, sha512: digest.toString('hex') };
}

function readDetoxArchive(repoRoot = resolve(__dirname, '../../..')) {
  const readJson = file => JSON.parse(readFileSync(resolve(repoRoot, file), 'utf8'));
  return validateDetoxArchive(readJson('package.json'), readJson('package-lock.json'));
}

if (require.main === module) {
  try {
    const [mode, ...extra] = process.argv.slice(2);
    if (extra.length || (mode !== '--json' && mode !== '--version')) {
      throw new Error('Usage: node fieldops-detox-archive.cjs --json|--version');
    }
    const archive = readDetoxArchive();
    console.log(mode === '--version' ? archive.version : JSON.stringify(archive));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { readDetoxArchive, validateDetoxArchive };
