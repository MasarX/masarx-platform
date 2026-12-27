#!/usr/bin/env node
/**
 * Synthetic modest benchmark for Goal lane 4 bulk import optimizations:
 * 1. Batched + deduplicated artifact signing in resource-import-studio (query count & latency)
 * 2. Pre-compiled column/rule coercion in packages/api/src/tabular-import.ts (throughput)
 *
 * Uses strictly synthetic in-memory fixtures and zero production data.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const ts = require('typescript');

const repoRoot = path.resolve(__dirname, '../..');
const edgeIndexPath = path.join(repoRoot, 'supabase/functions/resource-import-studio/index.ts');
const tabularImportPath = path.join(repoRoot, 'packages/api/src/tabular-import.ts');
const uploadLimitsPath = path.join(repoRoot, 'supabase/functions/resource-import-studio/upload-limits.ts');

function loadTsModule(filePath, overrides = {}) {
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.hasOwn(overrides, specifier)) return overrides[specifier];
    return require(specifier);
  };
  vm.runInNewContext(transpiled, {
    module: mod,
    exports: mod.exports,
    require: localRequire,
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Error,
    TextDecoder,
    TextEncoder,
    Uint8Array,
  });
  return mod.exports;
}

async function loadBatchedHydrateArtifacts() {
  const shared = await import(path.join(repoRoot, 'supabase/functions/_shared/mod.mjs'));
  const sourceText = fs.readFileSync(edgeIndexPath, 'utf8');
  const sourceFile = ts.createSourceFile(edgeIndexPath, sourceText, ts.ScriptTarget.Latest, true);
  const statement = sourceFile.statements.find(
    (entry) =>
      ts.isVariableStatement(entry) &&
      entry.declarationList.declarations[0]?.name.getText(sourceFile) === 'hydrateArtifacts',
  );
  const transpiled = ts.transpileModule(
    `${statement.getText(sourceFile)}\nmodule.exports = { hydrateArtifacts };`,
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const mod = { exports: {} };
  const asRecord = (value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  vm.runInNewContext(transpiled, {
    module: mod,
    exports: mod.exports,
    console,
    asRecord,
    IMPORT_BUCKET: 'tabular-imports',
    SIGNED_URL_TTL_SECONDS: 3600,
    ...shared,
  });
  return { hydrateArtifacts: mod.exports.hydrateArtifacts, canonicalStorageKey: shared.canonicalStorageKey };
}

async function benchmarkArtifactHydration() {
  const { hydrateArtifacts, canonicalStorageKey } = await loadBatchedHydrateArtifacts();
  const orgId = '11111111-1111-4111-8111-111111111111';
  const uniqueKeys = 200;
  const duplicateKeys = 50;
  const artifacts = [];
  for (let i = 0; i < uniqueKeys; i += 1) {
    artifacts.push({
      id: `art-${i}`,
      storage_bucket: 'tabular-imports',
      storage_key: `${orgId}/imports/shipments/chunk-${i}.csv`,
    });
  }
  for (let i = 0; i < duplicateKeys; i += 1) {
    artifacts.push({
      id: `art-dup-${i}`,
      storage_bucket: 'tabular-imports',
      storage_key: `${orgId}/imports/shipments/chunk-${i}.csv`,
    });
  }

  const simulatedRoundTripMs = 1;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Baseline: row-by-row N+1 createSignedUrls([key]) calls.
  let baselineQueries = 0;
  const baselineFrom = () => ({
    createSignedUrls: async (keys) => {
      baselineQueries += 1;
      await sleep(simulatedRoundTripMs);
      return {
        data: keys.map((key) => ({ path: key, signedUrl: `https://signed.test/${encodeURIComponent(key)}` })),
        error: null,
      };
    },
  });

  const baselineStart = performance.now();
  const baselineArtifacts = [];
  for (const artifact of artifacts) {
    const key = canonicalStorageKey(artifact.storage_key, orgId);
    const { data } = await baselineFrom().createSignedUrls([key], 3600);
    baselineArtifacts.push({ ...artifact, signed_url: data[0].signedUrl });
  }
  const baselineMs = performance.now() - baselineStart;

  // Optimized: batched + deduplicated hydrateArtifacts.
  let optimizedQueries = 0;
  const optimizedClient = {
    storage: {
      from: () => ({
        createSignedUrls: async (keys) => {
          optimizedQueries += 1;
          await sleep(simulatedRoundTripMs);
          return {
            data: keys.map((key) => ({ path: key, signedUrl: `https://signed.test/${encodeURIComponent(key)}` })),
            error: null,
          };
        },
      }),
    },
  };

  const optimizedStart = performance.now();
  const optimizedRun = await hydrateArtifacts(optimizedClient, {
    organization_id: orgId,
    artifacts,
  });
  const optimizedMs = performance.now() - optimizedStart;

  if (optimizedRun.artifacts.length !== baselineArtifacts.length) {
    throw new Error('Artifact count mismatch between baseline and optimized hydration');
  }
  for (let i = 0; i < artifacts.length; i += 1) {
    if (optimizedRun.artifacts[i].signed_url !== baselineArtifacts[i].signed_url) {
      throw new Error(`Signed URL mismatch at artifact ${i}`);
    }
  }

  return {
    artifact_count: artifacts.length,
    unique_keys: uniqueKeys,
    duplicate_keys: duplicateKeys,
    baseline_queries: baselineQueries,
    optimized_queries: optimizedQueries,
    query_reduction_factor: Number((baselineQueries / optimizedQueries).toFixed(2)),
    baseline_ms: Number(baselineMs.toFixed(2)),
    optimized_ms: Number(optimizedMs.toFixed(2)),
    speedup_factor: Number((baselineMs / Math.max(optimizedMs, 0.01)).toFixed(2)),
  };
}

function benchmarkTabularPreparation() {
  const uploadLimits = loadTsModule(uploadLimitsPath);
  const tabularImport = loadTsModule(tabularImportPath, {
    '../../../supabase/functions/resource-import-studio/upload-limits': uploadLimits,
  });

  const lookupOptions = Array.from({ length: 25 }, (_, i) => ({
    value: `status_${i}`,
    label: `Shipment Status ${i}`,
    aliases: [`STS ${i}`, `State-${i}`],
  }));
  const enumValues = Array.from({ length: 12 }, (_, i) => `service_tier_${i}`);

  const resource = {
    key: 'shipments',
    relation: 'public.shipments',
    import: { enabled: true, default_write_mode: 'create' },
    columns: [
      { key: 'tracking_number', label: 'Tracking Number', edit_type: 'text', import: { enabled: true, required: true } },
      { key: 'status', label: 'Status', edit_type: 'text', import: { enabled: true, lookup: { category: 'status', options: lookupOptions } } },
      { key: 'tier', label: 'Tier', edit_type: 'text', import: { enabled: true, enum_values: enumValues } },
      { key: 'weight_kg', label: 'Weight', edit_type: 'number', import: { enabled: true } },
      { key: 'is_cod', label: 'COD', edit_type: 'boolean', import: { enabled: true } },
      { key: 'tags', label: 'Tags', edit_type: 'array', import: { enabled: true } },
    ],
  };

  const rules = [
    { source_column: 'Tracking', target_field: 'tracking_number', enabled: true },
    { source_column: 'Status', target_field: 'status', enabled: true },
    { source_column: 'Tier', target_field: 'tier', enabled: true },
    { source_column: 'Weight', target_field: 'weight_kg', enabled: true },
    { source_column: 'COD', target_field: 'is_cod', enabled: true },
    { target_field: 'tags', value_mode: 'fixed', fixed_value: 'synthetic-batch', enabled: true },
  ];

  const rowCount = 2000;
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    Tracking: ` TRK-${String(i + 1).padStart(6, '0')} `,
    Status: `State-${i % 25}`,
    Tier: `Service Tier ${i % 12}`,
    Weight: `${(i % 20) + 1}.${i % 10}`,
    COD: i % 2 === 0 ? 'yes' : 'no',
  }));

  // Baseline: uncompiled row-by-row coerceTabularValue calls (previous implementation pattern).
  const columnByKey = new Map(resource.columns.map((c) => [c.key, c]));
  const baselineStart = performance.now();
  const baselinePrepared = rows.map((row, index) => {
    const mappedRow = {};
    for (const rule of rules) {
      const col = columnByKey.get(rule.target_field);
      const raw = rule.value_mode === 'fixed' ? rule.fixed_value : row[rule.source_column];
      const sourceCol = rule.value_mode === 'fixed' ? '__fixed__' : rule.source_column;
      const coerced = tabularImport.coerceTabularValue(raw, col, sourceCol);
      if (coerced.value !== undefined) mappedRow[rule.target_field] = coerced.value;
    }
    return { row_number: index + 1, mapped_row: mappedRow };
  });
  const baselineMs = performance.now() - baselineStart;

  // Optimized: pre-compiled prepareTabularRows.
  const optimizedStart = performance.now();
  const optimizedPrepared = tabularImport.prepareTabularRows({
    rows,
    rules,
    resource,
    writeMode: 'create',
  });
  const optimizedMs = performance.now() - optimizedStart;

  for (let i = 0; i < rowCount; i += 1) {
    if (
      optimizedPrepared[i].mapped_row.status !== baselinePrepared[i].mapped_row.status ||
      optimizedPrepared[i].mapped_row.tier !== baselinePrepared[i].mapped_row.tier ||
      optimizedPrepared[i].mapped_row.tracking_number !== baselinePrepared[i].mapped_row.tracking_number
    ) {
      throw new Error(`Row coercion mismatch at row ${i}`);
    }
  }

  return {
    row_count: rowCount,
    columns_per_row: rules.length,
    baseline_ms: Number(baselineMs.toFixed(2)),
    optimized_ms: Number(optimizedMs.toFixed(2)),
    baseline_rows_per_sec: Math.round((rowCount / baselineMs) * 1000),
    optimized_rows_per_sec: Math.round((rowCount / Math.max(optimizedMs, 0.01)) * 1000),
    speedup_factor: Number((baselineMs / Math.max(optimizedMs, 0.01)).toFixed(2)),
  };
}

async function main() {
  const artifactHydration = await benchmarkArtifactHydration();
  const tabularPreparation = benchmarkTabularPreparation();
  console.log(
    JSON.stringify(
      {
        benchmark: 'bulk-import-lane-4',
        synthetic_only: true,
        artifact_hydration: artifactHydration,
        tabular_preparation: tabularPreparation,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
