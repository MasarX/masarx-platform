const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const yaml = require('yaml');

const workflow = yaml.parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
const stepsOf = job => ['Guard deployment ref', 'Report deployment URLs and outcomes']
  .map(name => job.steps.find(step => step.name === name));

// A main push deploys DEV. A release candidate tag deploys staging.
const dev = { job: workflow.jobs.summary, environment: 'dev', event: 'push', ref: 'refs/heads/main' };
const staging = { job: workflow.jobs['stg-summary'], environment: 'stg', event: 'push', ref: 'refs/tags/v1.2.3-rc.1' };

function renderSummary({ job, environment, event, ref }, results) {
  const [guard, report] = stepsOf(job);
  const needs = { admit: { result: 'success', outputs: { lane: 'example' } }, ...results };
  // Supply the values GitHub resolves from the job environment and toJSON(needs).
  expect(job.env.DEPLOY_ENV).toBe(environment);
  expect(report.env.RESULTS).toBe('${{ toJSON(needs) }}');
  expect(Object.keys(needs).sort()).toEqual([...job.needs].sort());

  const directory = mkdtempSync(join(tmpdir(), 'deploy-summary-'));
  const summaryFile = join(directory, 'summary.md');
  try {
    const env = {
      PATH: process.env.PATH,
      DEPLOY_ENV: environment,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      STG_RELEASE_REF_PATTERN: job.env.STG_RELEASE_REF_PATTERN,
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

test('renders the DEV heading and exact surface outcomes for a deploy on main', () => {
  const lines = renderSummary(dev, {
    database,
    'label-render-probe': success,
    console: { result: 'success', outputs: { preview_origin: 'https://console-preview.example.com' } },
    'console-v2': success,
    portal: { result: 'success', outputs: { preview_origin: 'https://portal-preview.example.com' } },
    landing: { result: 'success', outputs: { configured: 'false' } },
    ingress: { result: 'success', outputs: { url: 'https://ingress-dev.example.com' } },
    'api-caller-proof': success,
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
    '| portal | success | See deploy log |',
    '| landing | skipped: not configured | ? |',
    '| ingress | success | https://ingress-dev.example.com |',
    '| api-caller-proof | success | ? |',
    '',
  ]);
});

test('renders the staging heading and exact surface outcomes for a candidate tag deploy', () => {
  const lines = renderSummary(staging, {
    'stg-database': database,
    'stg-console': { result: 'success', outputs: { preview_origin: 'https://console-preview.example.com' } },
    'console-v2-stg': success,
    'stg-portal': { result: 'success', outputs: { preview_origin: 'https://portal-preview.example.com' } },
    'landing-stg': { result: 'success', outputs: { url: 'https://landing-stg.example.com' } },
    'stg-ingress': { result: 'success', outputs: { url: 'https://ingress-stg.example.com' } },
    'stg-release-journeys': success,
  });

  expect(lines).not.toContain('## Deploy dev');
  expect(lines).toEqual([
    '## Deploy stg', '', ...columns,
    '| stg-database | success | ? |',
    '| Database apply | success | |',
    '| Edge publication | success | |',
    '| stg-console | success | See deploy log |',
    '| console-v2-stg | success | ? |',
    '| stg-portal | success | See deploy log |',
    '| landing-stg | success | https://landing-stg.example.com |',
    '| stg-ingress | success | https://ingress-stg.example.com |',
    '| stg-release-journeys | success | ? |',
    '',
  ]);
});

test.each([
  ['superseded DEV', dev, { result: 'success', outputs: { configured: 'true', superseded: 'true' } }, 'skipped: superseded'],
  ['unconfigured staging', staging, { result: 'failure', outputs: { configured: 'false' } }, 'failure'],
])('reports the database outcome for %s', (_name, run, databaseResult, outcome) => {
  const needs = Object.fromEntries(run.job.needs.filter(name => name !== 'admit').map(name => [name, skipped]));
  const databaseJob = run === dev ? 'database' : 'stg-database';
  needs[databaseJob] = {
    result: databaseResult.result,
    outputs: { database_apply: 'unrecorded', edge_publication: 'skipped', ...databaseResult.outputs },
  };
  const lines = renderSummary(run, needs);

  expect(lines.filter(line => line.startsWith(`| ${databaseJob} |`))).toEqual([`| ${databaseJob} | ` + outcome + ' | ? |']);
  expect(lines).toContain('| Database apply | unrecorded | |');
  expect(lines).toContain('| Edge publication | skipped | |');
});
