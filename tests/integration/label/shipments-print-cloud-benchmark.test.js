/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { measuredBoxes } = require('./shipment-print-summary');
const { checkedEnvironment, suite } = require('../../../scripts/ci-hosted/shipment-print.cjs');
const shouldRunBenchmark = process.env.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST === 'true';
const benchmarkTest = shouldRunBenchmark ? test : test.skip;

function resolveBenchmarkScenarios(tmpDir) {
  const profile = String(process.env.SHIPMENTS_PRINT_BENCHMARK_PROFILE || 'quick').trim().toLowerCase();

  if (profile === 'final') {
    return [
      { label: 'single-optimize', boxes: 1, iterations: 5, out: path.join(tmpDir, 'single-optimize-5.json') },
      { label: 'multi-optimize', boxes: 5, iterations: 5, out: path.join(tmpDir, 'multi-optimize-5.json') },
      { label: 'single-candidate', boxes: 1, iterations: 10, out: path.join(tmpDir, 'single-candidate-10.json') },
      { label: 'multi-candidate', boxes: 5, iterations: 10, out: path.join(tmpDir, 'multi-candidate-10.json') },
      { label: 'single-final', boxes: 1, iterations: 20, out: path.join(tmpDir, 'single-final-20.json') },
      { label: 'multi-final', boxes: 5, iterations: 20, out: path.join(tmpDir, 'multi-final-20.json') },
    ];
  }

  if (profile === 'candidate') {
    return [
      { label: 'single-optimize', boxes: 1, iterations: 5, out: path.join(tmpDir, 'single-optimize-5.json') },
      { label: 'multi-optimize', boxes: 5, iterations: 5, out: path.join(tmpDir, 'multi-optimize-5.json') },
      { label: 'single-candidate', boxes: 1, iterations: 10, out: path.join(tmpDir, 'single-candidate-10.json') },
      { label: 'multi-candidate', boxes: 5, iterations: 10, out: path.join(tmpDir, 'multi-candidate-10.json') },
    ];
  }

  return [
    { label: 'single-optimize', boxes: 1, iterations: 5, out: path.join(tmpDir, 'single-optimize-5.json') },
    { label: 'multi-optimize', boxes: 5, iterations: 5, out: path.join(tmpDir, 'multi-optimize-5.json') },
  ];
}

function runCommand(command, args, { env, label }) {
  const result = spawnSync(command, args, {
    env,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim();
    const stdout = String(result.stdout || '').trim();
    const details = [stderr, stdout].filter(Boolean).join('\n');
    throw new Error(`${label} failed (${command} ${args.join(' ')}):\n${details}`);
  }
  return result;
}

async function checkRendererRole(env) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/resolve_settings_merged`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      authorization: `Bearer ${env.LABEL_RENDERER_DB_JWT}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ p_category: 'label_print_policy', p_scope_type: 'global', p_scope_id: null }),
  });
  if (!response.ok) throw new Error(`Disposable renderer role probe failed (HTTP ${response.status})`);
}

function parseBenchmarkSummary({ out: filePath, label, boxes }) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    file: filePath,
    boxes: measuredBoxes(parsed, label, boxes),
    iterations: parsed?.config?.iterations ?? null,
    target_download_ms: parsed?.config?.target_download_ms ?? null,
    first_request: parsed?.metrics?.first_request ?? null,
    second_request: parsed?.metrics?.second_request ?? null,
  };
}

benchmarkTest('shipments print download latency benchmark (cloud, fresh-only)', async () => {
  jest.setTimeout(1000 * 60 * 120);

  const env = checkedEnvironment(process.env, process.argv.slice(2), 'jest');
  await checkRendererRole(env);
  const root = path.resolve(process.cwd());
  const tmpDir = path.join(root, 'tmp', 'shipments-print-cloud-benchmark');
  fs.mkdirSync(tmpDir, { recursive: true });

  const benchmarkScript = path.join(root, 'scripts', 'ops', 'labels-print-download-latency-benchmark.js');

  // Optimize-first default profile keeps cloud iteration loops short; candidate/final are opt-in by env.
  const scenarios = resolveBenchmarkScenarios(tmpDir);

  const benchmarkEnv = { ...env, PRINT_STAGE: 'nested', PRINT_SUITE: suite };

  const summaries = [];
  for (const scenario of scenarios) {
    runCommand(
      process.execPath,
      [
        benchmarkScript,
        '--iterations',
        String(scenario.iterations),
        '--boxes',
        String(scenario.boxes),
        '--target-download-ms',
        '100',
        '--expires-seconds',
        '900',
        '--out',
        scenario.out,
      ],
      {
        env: benchmarkEnv,
        label: `benchmark ${scenario.label}`,
      },
    );

    const summary = {
      scenario: scenario.label,
      ...parseBenchmarkSummary(scenario),
    };
    summaries.push(summary);
    console.log(`[shipments-print-cloud-benchmark] ${JSON.stringify(summary)}`);
  }

  const aggregatePath = path.join(tmpDir, 'aggregate.json');
  fs.writeFileSync(
    aggregatePath,
    `${JSON.stringify({ generated_at: new Date().toISOString(), summaries }, null, 2)}\n`,
    'utf8',
  );
  console.log(`[shipments-print-cloud-benchmark] aggregate=${aggregatePath}`);
});
