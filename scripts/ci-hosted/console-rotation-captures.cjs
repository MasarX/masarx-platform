'use strict';

// Admits nightly Console route screenshots for upload only when the run produced exactly the
// Design rotation set: one PNG and one JSON record per route and locale, each record bound to the
// checked-out commit and each image carrying painted masks at its recorded boxes (#2266).
const { copyFileSync, mkdirSync, readFileSync, readdirSync, lstatSync } = require('node:fs');
const { join, basename } = require('node:path');
const { findUnpaintedMask } = require('./png-mask-samples.cjs');

const locales = ['en', 'ar'];
const routes = [
  { capture: '1-dashboard', routePath: '/', role: 'finance_viewer' },
  { capture: '17-commands-shipments-create', routePath: '/commands/shipments.create', role: 'ops_admin' },
  { capture: '45-operate-shipments', routePath: '/operate/shipments', role: 'ops_admin' },
  { capture: '50-operations-pickups-requests', routePath: '/operations/pickups/requests', role: 'dispatcher' },
  { capture: '51-operations-pickups-waves', routePath: '/operations/pickups/waves', role: 'dispatcher' },
  { capture: '53-operations-routes', routePath: '/operations/routes', role: 'dispatcher' },
  { capture: '55-operations-shipment-amend-cancel', routePath: '/operations/shipment-amend-cancel', role: 'ops_admin' },
  { capture: '62-resources-shipments-new', routePath: '/resources/shipments/new', role: 'ops_admin' },
];
const expected = locales.flatMap(locale => routes.map(route => ({ ...route, locale, name: `${route.capture}-${locale}` })));
const sha = /^[a-f0-9]{40}$/;

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (lstatSync(path).isSymbolicLink()) throw new Error('UNEXPECTED_FILE ' + entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

// Returns the admitted PNG and JSON paths, or throws with a fixed reason and file name.
function verifyCaptures(resultsDir, checkoutSha) {
  if (!sha.test(checkoutSha || '')) throw new Error('BAD_CHECKOUT_SHA');
  const admitted = [];
  for (const locale of locales) {
    const files = walk(join(resultsDir, locale));
    // Every numbered file must belong to the exact set. A numbered diagnostic such as
    // `*-not-in-view.json` means a capture failed and blocks the upload.
    const numbered = files.filter(file => /^\d/.test(basename(file)));
    const wanted = new Set(expected.filter(item => item.locale === locale)
      .flatMap(({ name }) => [name + '.png', name + '.json']));
    for (const file of numbered) {
      if (!wanted.has(basename(file))) throw new Error('UNEXPECTED_FILE ' + basename(file));
    }
    for (const item of expected.filter(entry => entry.locale === locale)) {
      const find = suffix => {
        const matches = numbered.filter(file => basename(file) === item.name + suffix);
        if (matches.length !== 1) throw new Error((matches.length ? 'DUPLICATE ' : 'MISSING ') + item.name + suffix);
        return matches[0];
      };
      const png = find('.png');
      const json = find('.json');
      let record;
      try {
        record = JSON.parse(readFileSync(json, 'utf8'));
      } catch {
        throw new Error('BAD_RECORD ' + item.name);
      }
      if (record.outcome !== 'CAPTURED' || record.image !== item.name + '.png' ||
          record.routePath !== item.routePath || record.role !== item.role || record.checkoutSha !== checkoutSha) {
        throw new Error('BAD_RECORD ' + item.name);
      }
      if (findUnpaintedMask(readFileSync(png), record.viewport, record.maskBoxes)) {
        throw new Error('MASK_NOT_PAINTED ' + item.name);
      }
      admitted.push({ locale, png, json, name: item.name });
    }
  }
  return admitted;
}

function stage(admitted, uploadDir) {
  mkdirSync(uploadDir, { recursive: false, mode: 0o700 });
  for (const { png, json, name } of admitted) {
    copyFileSync(png, join(uploadDir, name + '.png'));
    copyFileSync(json, join(uploadDir, name + '.json'));
  }
}

if (require.main === module) {
  const [resultsDir, uploadDir] = process.argv.slice(2);
  try {
    if (!resultsDir || !uploadDir) throw new Error('USAGE');
    const admitted = verifyCaptures(resultsDir, process.env.EXPECTED_SHA);
    stage(admitted, uploadDir);
    console.log(`Admitted ${admitted.length} Console route screenshots with records at ${process.env.EXPECTED_SHA}`);
  } catch (error) {
    console.error('::error::Console route screenshots not admitted: ' +
      String(error && error.message).replace(/[^A-Za-z0-9 ._-]/g, ''));
    process.exitCode = 1;
  }
}

module.exports = { expected, verifyCaptures };
