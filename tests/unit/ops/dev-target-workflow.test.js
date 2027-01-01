const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const workflow = name => parse(readFileSync(join(root, '.github/workflows', name + '.yml'), 'utf8'));
const main = workflow('main');
const scheduled = workflow('scheduled-security-health');
const selector = 'select-dev-target';
const script = 'scripts/deploy/select-dev-target.sh';
const manual = ['dev-api-schemas', 'dev-dry-run', 'fieldops-play-internal'];
const health = ['dev-database-size', 'dev-edge-startup', 'dev-diagnostic', 'dev-outbound-probe', 'dev-sweep-users', 'dev-sweep-capture'];

function select(target, lane, event = 'workflow_dispatch', fallback = 'false:2', attempt = '2') {
  const directory = mkdtempSync(join(tmpdir(), 'dev-target-'));
  try {
    const output = join(directory, 'output');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-O', 'nocasematch', script], {
      cwd: root, encoding: 'utf8', timeout: 5000,
      env: {
        PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_OUTPUT: output, LANE: lane, DEV_DEPLOY_TARGET: target, DEV_TARGET_FALLBACK: fallback,
      },
    });
    expect(result.error).toBeUndefined();
    return { status: result.status, log: result.stdout + result.stderr, output: existsSync(output) ? readFileSync(output, 'utf8') : '' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([undefined, '', ' ', 'MANAGED', 'Self-Hosted', 'managed ', ' self-hosted', 'cloud', 'managed\nroute=self-hosted:2'])(
  'rejects invalid target %j without disclosing input or emitting a route', target => {
    for (const [lane, event] of [['train', 'push'], ['dev-database-size', 'schedule'], ['dev-api-schemas', 'workflow_dispatch']]) {
      expect(select(target, lane, event)).toEqual({
        status: 1, output: '', log: '::error::Set DEV_DEPLOY_TARGET in the dev environment to exactly managed or self-hosted.\n',
      });
    }
  },
);

test.each([['train', 'push'], ['dev-database-size', 'schedule']])('%s requires admission from the current attempt', (lane, event) => {
  // On a selector-only rerun the visible managed value could now come from a repository fallback.
  for (const proof of ['false', 'false:1', 'true:2', 'true', '', 'FALSE', 'FALSE:2', 'false:02', 'false:2\n']) {
    expect(select('managed', lane, event, proof)).toEqual({
      status: 1, output: '', log: expect.stringMatching(/^::error::Define DEV_DEPLOY_TARGET only in the dev environment.*rerun from admission/),
    });
  }
  for (const attempt of ['', '0', '02', 'invalid']) {
    expect(select('managed', lane, event, 'false:' + attempt, attempt)).toMatchObject({ status: 1, output: '' });
  }
  for (const attempt of ['1', '2', '10']) {
    expect(select('managed', lane, event, 'false:' + attempt, attempt)).toEqual({
      status: 0, output: 'route=managed:' + attempt + '\n', log: '',
    });
  }
});

test.each(['push', 'workflow_dispatch'])('the %s train admits exactly one deployment route for this attempt', event => {
  for (const target of ['managed', 'self-hosted']) {
    expect(select(target, 'train', event)).toEqual({ status: 0, output: 'route=' + target + ':2\n', log: '' });
  }
});

test.each([...manual, ...health])('manual %s requires managed DEV', lane => {
  expect(select('managed', lane)).toEqual({ status: 0, output: 'route=managed:2\n', log: '' });
  expect(select('self-hosted', lane)).toEqual({ status: 1, output: '', log: expect.stringMatching(/^::error::.*DEV_DEPLOY_TARGET=managed/) });
});

test('only a scheduled size report can skip successfully on self-hosted DEV', () => {
  expect(select('self-hosted', 'dev-database-size', 'schedule')).toEqual({ status: 0, output: '', log: expect.stringMatching(/^::notice::Skipping/) });
  expect(select('managed', 'dev-database-size', 'schedule')).toEqual({ status: 0, output: 'route=managed:2\n', log: '' });
});

test.each([
  ['main', main, ['train', ...manual]],
  ['health', scheduled, health],
])('%s selects once from the DEV environment before admitting any managed job', (_, { jobs, on }, lanes) => {
  const gate = jobs[selector];
  expect(jobs.admit.environment).toBeUndefined();
  expect(jobs.admit.outputs.dev_target_fallback).toBe("${{ format('{0}:{1}', toJSON(vars.DEV_DEPLOY_TARGET != ''), github.run_attempt) }}");
  expect(gate.environment).toEqual({ name: 'dev', deployment: false });
  expect(gate.outputs).toEqual({ route: '${{ steps.select.outputs.route }}' });
  expect(gate.steps).toEqual([
    { uses: expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/), with: {
      ref: '${{ github.sha }}', 'persist-credentials': false, 'sparse-checkout': 'scripts/deploy',
    } },
    { id: 'select', env: {
      DEV_DEPLOY_TARGET: '${{ vars.DEV_DEPLOY_TARGET }}', DEV_TARGET_FALLBACK: '${{ needs.admit.outputs.dev_target_fallback }}',
      LANE: '${{ needs.admit.outputs.lane }}',
    }, run: 'bash ' + script },
  ]);
  expect(JSON.stringify(gate)).not.toContain('secrets.');
  expect(JSON.stringify(jobs).match(/DEV_DEPLOY_TARGET/g)).toHaveLength(3);
  expect([...gate.if.matchAll(/lane == '([\w-]+)'/g)].map(match => match[1])).toEqual(lanes);
  const operations = on.workflow_dispatch.inputs.operation.options.filter(op => op.startsWith('dev-') || op === 'fieldops-play-internal');
  expect(operations.sort()).toEqual(lanes.filter(lane => lane !== 'train').sort());
  for (const lane of lanes) {
    const id = { train: 'database', 'dev-dry-run': 'database-dry-run' }[lane] ?? lane;
    expect(jobs[id].if).toContain("needs.admit.outputs.lane == '" + lane + "'");
    expect(jobs[id].needs).toContain(selector);
  }
  // The shared bundle uses build placeholders. Every managed consumer, even a partial rerun
  // with successful predecessors or a !cancelled() step, requires this attempt's route.
  for (const [id, job] of Object.entries(jobs)) {
    if ([selector, 'build-bundle', 'self-hosted-dev'].includes(id)) continue;
    if (!['dev', 'play-internal'].includes(job.environment?.name ?? job.environment) && id !== 'recovery-scope') continue;
    expect(job.needs).toContain(selector);
    const terms = job.if.replace(/^\$\{\{ | \}\}$/g, '').split(' && ');
    expect(terms).toContain("needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt)");
    if (terms.includes('!cancelled()')) expect(terms).toContain("needs.select-dev-target.result == 'success'");
  }
});

test('the verified handoff is exclusive to self-hosted DEV and independent of hosted credentials', () => {
  const gate = main.jobs[selector];
  expect(gate.needs).toEqual(['admit', 'verify-dev-bundle']);
  expect(gate.if).toContain("!cancelled() && needs.admit.result == 'success'");
  expect(gate.if).toContain("(needs.admit.outputs.lane != 'train' || needs.verify-dev-bundle.result == 'success')");
  const job = main.jobs['self-hosted-dev'];
  expect(job.needs).toEqual(['admit', 'verify-dev-bundle', 'main-gate', selector]);
  expect(job.if).toBe("${{ needs.admit.outputs.lane == 'train' && !cancelled() && needs.main-gate.result == 'success' && "
    + "needs.verify-dev-bundle.result == 'success' && needs.select-dev-target.result == 'success' && "
    + "needs.select-dev-target.outputs.route == format('self-hosted:{0}', github.run_attempt) }}");
  expect(JSON.stringify(job)).not.toContain('secrets.');
  expect(job.steps.find(step => step.name === 'Verify immutable release bundle').run).toContain('git get-tar-commit-id');
  expect(job.steps.find(step => step.id === 'upload_dev_deploy_request').with.name).toBe('dev-deploy-request-${{ github.sha }}');
});

test('the startup probe requires both actual frozen Edge materialization and upload receipts', () => {
  const job = scheduled.jobs['dev-edge-startup'];
  expect(job.if).toBe("needs.admit.outputs.lane == 'dev-edge-startup' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) && github.repository == 'MasarX/masarx-platform'");
  const probe = job.steps.find(step => step.run?.includes('verify-dev-edge-startup.cjs'));
  const [, filter] = probe.run.match(/jq -er '([\s\S]+?)'\) \|\|/);
  const steps = main.jobs.database.steps.filter(step => step.name).map(({ name }) => ({ name, conclusion: 'success' }));
  const evaluate = receipts => spawnSync('jq', ['-er', filter], {
    input: JSON.stringify({ jobs: [{ id: 42, name: 'database', conclusion: 'success', steps: receipts }] }),
    encoding: 'utf8', timeout: 5000,
  });
  expect(evaluate(steps)).toMatchObject({ status: 0, stdout: '42\n' });
  for (const name of ['Materialize the verified immutable Edge build', main.jobs.database.steps.find(step => step.id === 'deploy').name]) {
    expect(evaluate(steps.map(step => step.name === name ? { name, conclusion: 'skipped' } : step))).toMatchObject({ status: 4, stdout: '' });
  }
});
