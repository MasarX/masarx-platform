const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dbSpec = 'tests/integration/fieldops/fieldops-driver-go-live.test.js';
const edgeSpec = 'tests/integration/edge/public-shipment-tracking-e2e.test.js';

function withRunnerFixture(verify) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-runner-flags-'));
  const write = (relative, contents) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };

  try {
    const runner = write('scripts/tests/run-integration-cloud.js', fs.readFileSync(
      path.resolve(__dirname, '../../../scripts/tests/run-integration-cloud.js'),
    ));
    const loadEnv = JSON.stringify(require.resolve('../../../scripts/utils/load-env'));
    write('scripts/utils/load-env.js', `module.exports = require(${loadEnv});`);
    const printSetup = JSON.stringify(require.resolve('../../../scripts/ci-hosted/shipment-print.cjs'));
    write('scripts/ci-hosted/shipment-print.cjs', `module.exports = require(${printSetup});`);
    write('config/edge/functions.json', fs.readFileSync(
      path.resolve(__dirname, '../../../config/edge/functions.json'),
    ));
    write('scripts/edge/sync-shared.js', '');
    write('scripts/edge/verify-shared.js', '');
    write('scripts/edge/verify-npm-import-lock.js', '');
    write('scripts/tests/bootstrap/seed-integration-fixtures.js', '');
    write('node_modules/jest/bin/jest.js', `
      console.log('jest:' + JSON.stringify(process.argv.slice(2)));
      console.log('assertion-retries:' + process.env.JEST_RETRY_TIMES);
      if (process.env.FIXTURE_FAIL_ASSERTION === '1') {
        console.error('FAIL synthetic assertion');
        process.exitCode = 1;
      }
    `);
    const preload = write('preload.cjs', `
      Date.now = () => 0;
      globalThis.fetch = async (url, options) => {
        console.log('edge-probe:' + options.method + ' ' + new URL(url).pathname);
        return new Response(JSON.stringify({ error: { code: 'http_401' } }), {
          status: Number(process.env.FIXTURE_EDGE_STATUS || 401),
        });
      };
    `);
    const run = (args, env = {}) => {
      const result = spawnSync(process.execPath, ['--require', preload, runner, ...args], {
        cwd: root,
        encoding: 'utf8',
        env: {
          SystemRoot: process.env.SystemRoot,
          NODE_PATH: process.env.NODE_PATH,
          SUPABASE_URL: 'https://backend.example.invalid',
          ...env,
        },
      });
      if (result.error) throw result.error;
      return result;
    };
    verify({ write, run, loadEnv, root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('integration runner preserves caller flags through the runner and child environment loads', () => {
  withRunnerFixture(({ write, run, loadEnv }) => {
    const probe = `
      require(${loadEnv}).loadEnv();
      const { RUN_FIXTURE_EXPLICIT, RUN_FIXTURE_DEFAULT, FIXTURE_SETTING, ENV_FILE_OVERRIDE } = process.env;
      console.log('probe:' + JSON.stringify([RUN_FIXTURE_EXPLICIT, RUN_FIXTURE_DEFAULT, FIXTURE_SETTING, ENV_FILE_OVERRIDE]));
    `;
    write('scripts/tests/bootstrap/seed-integration-fixtures.js', probe);
    write('node_modules/jest/bin/jest.js', probe);
    write('flags.env', 'RUN_FIXTURE_EXPLICIT=true\nRUN_FIXTURE_DEFAULT=true\nFIXTURE_SETTING=file\n');

    const result = run(['--runTestsByPath', dbSpec], {
      ENV_FILE: 'flags.env',
      ENV_FILE_OVERRIDE: '1',
      RUN_FIXTURE_EXPLICIT: 'false',
      FIXTURE_SETTING: 'caller',
    });
    expect(result.status).toBe(0);
    const childValues = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('probe:'))
      .map((line) => JSON.parse(line.slice('probe:'.length)));
    const expected = ['false', 'true', 'file', '0'];
    expect(childValues).toEqual([expected, expected]);
  });
});

test('shipment print cannot reach readiness or fixtures through file selection or ambient toggles', () => {
  withRunnerFixture(({ write, run }) => {
    const { suite } = require('../../../scripts/ci-hosted/shipment-print.cjs');
    write(suite, "const enabled = process.env.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST === 'true';");
    write('flags.env', 'RUN_SHIPMENTS_PRINT_BENCHMARK_TEST=true\n');
    write('scripts/tests/bootstrap/seed-integration-fixtures.js', "console.log('fixtures:started');");
    for (const [argv, env] of [
      [['--runTestsByPath', suite], { ENV_FILE: 'flags.env' }],
      [['--runTestsByPath', suite], { RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'false' }],
      [['--runTestsByPath', suite, dbSpec], { RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'true' }],
      [[], { RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'true' }],
    ]) {
      const failed = run(argv, env);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('Setup failure: Shipment print');
      expect(failed.stdout).not.toMatch(/^(jest|fixtures|edge-probe):/m);
    }
    const ordinary = run(['--runTestsByPath', dbSpec, suite], {
      RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'false', INTEGRATION_AUTO_ENABLE_TEST_TOGGLES: '0',
    });
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout).toContain('edge-probe:GET');
    expect(ordinary.stdout).toContain('fixtures:started');
    expect(ordinary.stdout).toContain('jest:');
  });
});

test('a fast Jest assertion failure exits after exactly one launch', () => {
  withRunnerFixture(({ run }) => {
    const result = run(['--runTestsByPath', dbSpec], {
      FIXTURE_FAIL_ASSERTION: '1',
      JEST_RETRY_TIMES: '3',
    });
    expect(result.status).toBe(1);
    expect(result.stdout.match(/^jest:/gm)).toHaveLength(1);
    expect(result.stdout).toContain('assertion-retries:0');
    expect(result.stderr).toContain('FAIL synthetic assertion');
    expect(result.stderr).toContain('Test failure: Jest exited with code 1');
    expect(result.stderr).not.toContain('Setup failure');
  });
});

test.each(['EDGE_DEPLOY_SKIP', 'VERIFY_SKIP_EDGE_DEPLOY'])('%s fails setup when Edge specs are in scope', (flag) => {
  withRunnerFixture(({ run, root }) => {
    // Jest accepts positionals on both sides of --runTestsByPath.
    const absoluteEdgeSpec = path.join(root, edgeSpec);
    for (const args of [[], ['--runTestsByPath', dbSpec, edgeSpec], [absoluteEdgeSpec, '--runTestsByPath', dbSpec]]) {
      const result = run(args, { [flag]: '1' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Setup failure: Edge deployment was skipped (${flag})`);
      expect(result.stdout).not.toMatch(/^(jest|edge-probe):/m);
    }

    const args = ['--json', '--outputFile=result.json', '--runTestsByPath', dbSpec, 'tests/integration/label/layout-lint.test.js'];
    const result = run(args, { [flag]: '1', INTEGRATION_SKIP_EDGE_SHARED_SYNC: '1' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`jest:${JSON.stringify(['--config', path.join('config', 'tooling', 'jest.config.js'), '--runInBand', ...args])}`);
    expect(result.stdout).not.toContain('edge-probe:');
  });
});

test('checks Edge readiness before launching Jest for selected Edge specs', () => {
  withRunnerFixture(({ run }) => {
    const args = ['--runTestsByPath', edgeSpec];
    const ready = run(args);
    expect(ready.status).toBe(0);
    expect(ready.stdout.split(/\r?\n/)[0]).toBe('edge-probe:GET /functions/v1/api-gateway');
    expect(ready.stdout).toContain(edgeSpec);
    expect(ready.stdout).not.toContain('--testPathIgnorePatterns');

    const unavailable = run(args, { FIXTURE_EDGE_STATUS: '503' });
    expect(unavailable.status).toBe(1);
    expect(unavailable.stderr).toContain('Setup failure: Edge readiness probe received an unexpected api-gateway response (HTTP 503)');
    expect(unavailable.stdout).not.toMatch(/^jest:/m);
  });
});

test('fixture bootstrap failure is reported during setup before Jest starts', () => {
  withRunnerFixture(({ write, run }) => {
    write('scripts/tests/bootstrap/seed-integration-fixtures.js', 'process.exitCode = 1;');
    const result = run(['--runTestsByPath', dbSpec]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Setup failure: integration-fixture-bootstrap failed with exit code 1');
    expect(result.stdout).not.toMatch(/^jest:/m);
  });
});

test.each([
  'tests/integration/marketing/lead-duplicate-recovery.test.js',
  'tests/integration/workspace/landing-intake-readback.test.js',
  'tests/integration/pitch/pitch-demo-live.test.js',
])('enforces Edge readiness and skip guard when %s is selected by path', (spec) => {
  withRunnerFixture(({ run }) => {
    const skipped = run(['--runTestsByPath', spec], { EDGE_DEPLOY_SKIP: '1' });
    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain('Setup failure: Edge deployment was skipped (EDGE_DEPLOY_SKIP)');
    expect(skipped.stdout).not.toMatch(/^(jest|edge-probe):/m);

    const ready = run(['--runTestsByPath', spec]);
    expect(ready.status).toBe(0);
    expect(ready.stdout.split(/\r?\n/)[0]).toBe('edge-probe:GET /functions/v1/api-gateway');
  });
});

test('EDGE_DEPENDENT_SPECS covers every integration spec that exercises Edge functions', () => {
  const { needsEdge } = require('../../../scripts/tests/run-integration-cloud.js');
  const integrationRoot = path.resolve(__dirname, '../../integration');
  const edgeSignal = /\b(?:withMarketingLeadFixture|RUN_LIVE_PITCH_TESTS|RUN_EDGE_E2E|RUN_LOCAL_EDGE_TESTS|RUN_API_GATEWAY_HTTP_TESTS|RUN_WEBHOOK_HTTP_TESTS|RUN_LABELS_WEBHOOK_TESTS)\b|\/functions\/v1\//;
  const nonLiveEndpointFixtures = new Set([
    'tests/integration/integration-plugin-control-plane.lifecycle.test.js',
    'tests/integration/integrations/plugin-export-concurrency.test.js',
  ]);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.test.js') ? [full] : [];
  });
  const missing = walk(integrationRoot)
    .map((full) => path.relative(path.resolve(__dirname, '../../..'), full).split(path.sep).join('/'))
    .filter((rel) => !nonLiveEndpointFixtures.has(rel))
    .filter((rel) => edgeSignal.test(fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8')))
    .filter((rel) => !needsEdge(['--runTestsByPath', rel]));
  expect(missing).toEqual([]);
});
