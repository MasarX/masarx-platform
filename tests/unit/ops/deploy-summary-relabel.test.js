const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const yaml = require('yaml');

const workflow = yaml.parse(readFileSync(resolve(__dirname, '../../../.github/workflows/deploy.yml'), 'utf8'));
const { summary } = workflow.jobs;
const guard = summary.steps.find(step => step.name === 'Guard deployment ref');
const report = summary.steps.find(step => step.name === 'Report deployment URLs and outcomes');

// DEV is a reusable call from Nightly full suite on main. Staging is called by the RC tag push.
const dev = { environment: 'dev', event: 'workflow_dispatch', ref: 'refs/heads/main' };
const staging = { environment: 'stg', event: 'push', ref: 'refs/tags/v1.2.3-rc.1' };

function renderSummary({ environment, event, ref }, needs) {
  // Supply the values GitHub resolves from inputs.environment and toJSON(needs).
  expect(workflow.env.DEPLOY_ENV).toBe("${{ inputs.environment || 'dev' }}");
  expect(report.env.RESULTS).toBe('${{ toJSON(needs) }}');
  expect(Object.keys(needs).sort()).toEqual([...summary.needs].sort());

  const directory = mkdtempSync(join(tmpdir(), 'deploy-summary-'));
  const summaryFile = join(directory, 'summary.md');
  try {
    const env = {
      PATH: process.env.PATH,
      DEPLOY_ENV: environment,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      STG_RELEASE_REF_PATTERN: workflow.env.STG_RELEASE_REF_PATTERN,
      GITHUB_STEP_SUMMARY: summaryFile,
      RESULTS: JSON.stringify(needs),
    };
    for (const step of [guard, report]) {
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step.run], {
        cwd: directory, env, encoding: 'utf8', timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ status: 0, stderr: '' });
    }
    return readFileSync(summaryFile, 'utf8').split('\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const success = { result: 'success', outputs: {} };
const skipped = { result: 'skipped', outputs: {} };
const database = {
  result: 'success',
  outputs: {
    configured: 'true', superseded: 'false', database_apply: 'success',
    edge_publication: 'success', edge_deployed: 'true',
  },
};
const columns = ['| Surface | Result | URL |', '| --- | --- | --- |'];

test('renders the DEV heading and exact surface outcomes for a Nightly deploy on main', () => {
  const lines = renderSummary(dev, {
    database,
    'label-render-probe': success,
    console: { result: 'success', outputs: { preview_origin: 'https://console-preview.example.com' } },
    'console-v2': success,
    'console-v2-stg': skipped,
    portal: { result: 'success', outputs: { preview_origin: 'https://portal-preview.example.com' } },
    landing: { result: 'success', outputs: { configured: 'false' } },
    'landing-stg': skipped,
    ingress: { result: 'success', outputs: { url: 'https://ingress-dev.example.com' } },
    'api-caller-proof': success,
    'signed-in-journeys': success,
    'stg-release-journeys': skipped,
  });

  expect(lines).not.toContain('## Deploy stg');
  expect(lines).toEqual([
    '## Deploy dev', '', ...columns,
    '| database | success | ? |',
    '| Database apply | success | |',
    '| Edge publication | success | |',
    '| label-render-probe | success | ? |',
    '| console | success | See deploy log |',
    '| console-v2 | success | ? |',
    '| console-v2-stg | skipped | ? |',
    '| portal | success | See deploy log |',
    '| landing | skipped: not configured | ? |',
    '| landing-stg | skipped | ? |',
    '| ingress | success | https://ingress-dev.example.com |',
    '| api-caller-proof | success | ? |',
    '| signed-in-journeys | success | ? |',
    '| stg-release-journeys | skipped | ? |',
    '',
  ]);
});

test('renders the staging heading and exact surface outcomes for a candidate tag deploy', () => {
  const lines = renderSummary(staging, {
    database,
    'label-render-probe': skipped,
    console: { result: 'success', outputs: { preview_origin: 'https://console-preview.example.com' } },
    'console-v2': skipped,
    'console-v2-stg': success,
    portal: { result: 'success', outputs: { preview_origin: 'https://portal-preview.example.com' } },
    landing: skipped,
    'landing-stg': { result: 'success', outputs: { url: 'https://landing-stg.example.com' } },
    ingress: { result: 'success', outputs: { url: 'https://ingress-stg.example.com' } },
    'api-caller-proof': skipped,
    'signed-in-journeys': skipped,
    'stg-release-journeys': success,
  });

  expect(lines).not.toContain('## Deploy dev');
  expect(lines).toEqual([
    '## Deploy stg', '', ...columns,
    '| database | success | ? |',
    '| Database apply | success | |',
    '| Edge publication | success | |',
    '| label-render-probe | skipped | ? |',
    '| console | success | See deploy log |',
    '| console-v2 | skipped | ? |',
    '| console-v2-stg | success | ? |',
    '| portal | success | See deploy log |',
    '| landing | skipped | ? |',
    '| landing-stg | success | https://landing-stg.example.com |',
    '| ingress | success | https://ingress-stg.example.com |',
    '| api-caller-proof | skipped | ? |',
    '| signed-in-journeys | skipped | ? |',
    '| stg-release-journeys | success | ? |',
    '',
  ]);
});

test.each([
  ['superseded DEV', dev, { result: 'success', outputs: { configured: 'true', superseded: 'true' } }, 'skipped: superseded'],
  ['unconfigured staging', staging, { result: 'failure', outputs: { configured: 'false' } }, 'failure'],
])('reports the database outcome for %s', (_name, run, databaseResult, outcome) => {
  const needs = Object.fromEntries(summary.needs.map(name => [name, skipped]));
  needs.database = {
    result: databaseResult.result,
    outputs: { database_apply: 'unrecorded', edge_publication: 'skipped', ...databaseResult.outputs },
  };
  const lines = renderSummary(run, needs);

  expect(lines.filter(line => line.startsWith('| database |'))).toEqual(['| database | ' + outcome + ' | ? |']);
  expect(lines).toContain('| Database apply | unrecorded | |');
  expect(lines).toContain('| Edge publication | skipped | |');
});
