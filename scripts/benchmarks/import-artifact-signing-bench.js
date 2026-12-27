#!/usr/bin/env node
// Synthetic, offline comparison of import file signing at a base ref and in the working tree.
// Usage: node scripts/benchmarks/import-artifact-signing-bench.js [base-ref]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { StorageClient } = require('@supabase/storage-js');
const ts = require('typescript');

const root = path.resolve(__dirname, '../..');
const file = 'supabase/functions/resource-import-studio/index.ts';
const organizationId = '22222222-2222-4222-8222-222222222222';
const fileCounts = [1, 2, 100, 250];
const iterations = 15;

function loadHydrate(text, canonicalStorageKey) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const statement = source.statements.find(entry => ts.isVariableStatement(entry) &&
    entry.declarationList.declarations[0].name.getText(source) === 'hydrateArtifacts');
  if (!statement) throw new Error('hydrateArtifacts was not found');
  const code = ts.transpileModule(statement.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const asRecord = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  return new Function('asRecord', 'canonicalStorageKey', 'IMPORT_BUCKET', 'SIGNED_URL_TTL_SECONDS',
    `${code}; return hydrateArtifacts;`)(asRecord, canonicalStorageKey, 'tabular-imports', 3600);
}

async function main() {
  const baseRef = process.argv[2] || 'origin/main';
  const { canonicalStorageKey } = await import('../../supabase/functions/_shared/mod.mjs');
  const versions = {
    base: loadHydrate(execFileSync('git', ['show', `${baseRef}:${file}`], { cwd: root, encoding: 'utf8' }), canonicalStorageKey),
    current: loadHydrate(fs.readFileSync(path.join(root, file), 'utf8'), canonicalStorageKey),
  };
  let requests = 0;
  const server = http.createServer(async (request, response) => {
    requests += 1;
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(JSON.parse(body).paths.map(key => ({
      path: key, error: null, signedURL: `/object/sign/tabular-imports/${encodeURI(key)}?token=synthetic`,
    }))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const storage = new StorageClient(`http://127.0.0.1:${server.address().port}`, {});
    const results = [];
    for (const files of fileCounts) {
      const run = { organization_id: organizationId, artifacts: Array.from({ length: files }, (_, index) => ({
        storage_bucket: 'tabular-imports', storage_key: `${organizationId}/imports/recipients/${index}.csv`,
      })) };
      const samples = { base: [], current: [] };
      const counts = {};
      const outputs = {};
      // One warm-up round, then alternate the versions so host noise reaches both.
      for (let round = 0; round <= iterations; round += 1) {
        for (const name of round % 2 ? ['base', 'current'] : ['current', 'base']) {
          requests = 0;
          const start = performance.now();
          outputs[name] = await versions[name]({ storage }, run);
          if (round > 0) samples[name].push(performance.now() - start);
          counts[name] = requests;
        }
      }
      if (JSON.stringify(outputs.base) !== JSON.stringify(outputs.current) ||
        outputs.current.artifacts.some(entry => !entry.signed_url)) throw new Error('The versions returned different results');
      for (const name of ['base', 'current']) {
        const median = samples[name].sort((left, right) => left - right)[Math.floor(iterations / 2)];
        results.push({ files, version: name, requests: counts[name], median_ms: Number(median.toFixed(2)),
          files_per_second: Math.round(files / median * 1000) });
      }
    }
    console.log(JSON.stringify({ node: process.version, base_ref: baseRef, iterations, results }, null, 2));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
