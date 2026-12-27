#!/usr/bin/env node

/**
 * Deterministic frontend performance evidence for the supported web surfaces.
 *
 * This harness intentionally measures bounded in-memory work and inspects
 * existing build outputs. It does not start a server, call a tenant API, or
 * turn wall-clock variance into a flaky pass/fail gate.
 */
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_ROW_COUNT = 10_000;
const DEFAULT_BATCH_SIZE = 250;
const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_VISIBLE_ROWS = 24;
const DEFAULT_OVERSCAN = 8;

const elapsed = (fn) => {
  const start = performance.now();
  const value = fn();
  return { value, elapsedMs: Number((performance.now() - start).toFixed(3)) };
};

function makeSyntheticRows(count = DEFAULT_ROW_COUNT) {
  return Array.from({ length: count }, (_, index) => ({
    id: `perf-row-${index + 1}`,
    tracking_number: `PERF-${String(index + 1).padStart(5, '0')}`,
    status: index % 5 === 0 ? 'exception' : index % 2 === 0 ? 'in_transit' : 'delivered',
    import_value: (index * 17) % 10_000,
  }));
}

function benchmarkListRendering(rows, { visibleRows = DEFAULT_VISIBLE_ROWS, overscan = DEFAULT_OVERSCAN } = {}) {
  const sample = elapsed(() => rows.slice(0, visibleRows + overscan * 2).map((row) => ({
    key: row.id,
    label: row.tracking_number,
    status: row.status,
  })));
  return {
    rows: rows.length,
    renderedRows: sample.value.length,
    visibleRows,
    overscan,
    elapsedMs: sample.elapsedMs,
  };
}

function benchmarkBulkSelectionImport(rows, batchSize = DEFAULT_BATCH_SIZE) {
  const result = elapsed(() => {
    const selected = new Set(rows.map((row) => row.id));
    const imported = [];
    let checksum = 0;
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      const batch = rows.slice(offset, offset + batchSize).filter((row) => selected.has(row.id));
      batch.forEach((row) => {
        imported.push(row.id);
        checksum += row.import_value;
      });
    }
    return { selected, imported, checksum };
  });
  return {
    selectedRows: result.value.selected.size,
    importedRows: result.value.imported.length,
    batchSize,
    batches: Math.ceil(rows.length / batchSize),
    checksum: result.value.checksum,
    elapsedMs: result.elapsedMs,
  };
}

function buildTrackingMapRequestPlan(rowCount, pageSize = DEFAULT_PAGE_SIZE) {
  const pages = Math.ceil(rowCount / pageSize);
  // This is the request shape used by useTrackedShipments and its existing
  // Vitest mocks. It is a contract plan, not a live network waterfall.
  return {
    mode: 'mock-contract-plan',
    resources: {
      shipments: pages,
      shipment_directory: pages,
      geocodes: 1,
      hubs: 1,
      canonical_districts: 1,
    },
    requestCount: pages * 2 + 3,
    waterfallDepth: 2,
    pageSize,
  };
}

function inspectBundleOutputs() {
  const inspectDirectory = (relativeDirectory, extensions) => {
    const directory = path.join(REPO_ROOT, relativeDirectory);
    if (!fs.existsSync(directory)) {
      return { status: 'unavailable', reason: `missing build output: ${relativeDirectory}` };
    }
    const files = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (!extensions || extensions.some((extension) => entry.name.endsWith(extension))) files.push(full);
      }
    };
    walk(directory);
    if (files.length === 0) {
      return { status: 'unavailable', reason: `no ${extensions?.join('/') || 'files'} found in ${relativeDirectory}` };
    }
    const assets = files
      .map((file) => ({ file: path.relative(REPO_ROOT, file), bytes: fs.statSync(file).size }))
      .sort((a, b) => a.file.localeCompare(b.file));
    return { status: 'measured', files: assets.length, bytes: assets.reduce((total, asset) => total + asset.bytes, 0), assets };
  };

  return {
    consoleV2: inspectDirectory('apps/console-v2/dist/assets', ['.js']),
    console: inspectDirectory('apps/console/.next/static', ['.js', '.css']),
    portal: inspectDirectory('apps/portal/.next/static', ['.js', '.css']),
  };
}

function runBenchmark() {
  const rows = makeSyntheticRows();
  return {
    schemaVersion: 1,
    deterministic: true,
    datasetRows: rows.length,
    listRendering: benchmarkListRendering(rows),
    bulkSelectionImport: benchmarkBulkSelectionImport(rows),
    requests: buildTrackingMapRequestPlan(rows.length),
    markerUpdates: {
      status: 'unavailable',
      reason: 'No standalone marker-update throttling utility is exposed by the supported frontend surfaces.',
    },
    bundles: inspectBundleOutputs(),
  };
}

if (require.main === module) {
  const result = runBenchmark();
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Frontend performance benchmark (rows=${result.datasetRows}, deterministic=${result.deterministic})`);
    console.log(`list rendered=${result.listRendering.renderedRows}/${result.listRendering.rows} rows`);
    console.log(`bulk selected=${result.bulkSelectionImport.selectedRows} imported=${result.bulkSelectionImport.importedRows} batches=${result.bulkSelectionImport.batches}`);
    console.log(`request plan=${result.requests.requestCount} calls, waterfall depth=${result.requests.waterfallDepth} (${result.requests.mode})`);
    console.log(`marker throttling=${result.markerUpdates.status}`);
    for (const [app, snapshot] of Object.entries(result.bundles)) {
      console.log(`bundle ${app}=${snapshot.status}${snapshot.bytes == null ? ` (${snapshot.reason})` : ` ${snapshot.bytes} bytes`}`);
    }
  }
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  DEFAULT_PAGE_SIZE,
  DEFAULT_ROW_COUNT,
  benchmarkBulkSelectionImport,
  benchmarkListRendering,
  buildTrackingMapRequestPlan,
  inspectBundleOutputs,
  makeSyntheticRows,
  runBenchmark,
};
