'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const yaml = require('yaml');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8');
const mainWorkflow = yaml.parse(body);
// Hosted CI is ci-gate and the producers it requires. `admit` only selects the lane.
const workflow = {
  ...mainWorkflow,
  jobs: Object.fromEntries(Object.entries(mainWorkflow.jobs)
    .filter(([id]) => id === 'ci-gate' || (id !== 'admit' && mainWorkflow.jobs['ci-gate'].needs.includes(id)))),
};
const workflowDir = path.resolve(__dirname, '../../../.github/workflows');
const workflowSource = file => fs.readFileSync(path.join(workflowDir, file), 'utf8');
const readWorkflow = file => yaml.parse(workflowSource(file));
const readWorkflows = () => new Map(fs.readdirSync(workflowDir).filter(file => /\.ya?ml$/.test(file))
  .map(file => [file, readWorkflow(file)]));
const shellLines = source => source.replace(/[ \t]*\\\r?\n[ \t]*/g, ' ').split('\n').map(line => line.trim());
const checkout = /^actions\/checkout@/i;
const downloadArtifact = /^actions\/download-artifact@/i;
const sameRun = '${{ github.run_id }}';
const sameRepository = '${{ github.repository }}';

const readyTypes = ['opened', 'synchronize', 'reopened', 'ready_for_review'];
const fullJobs = [
  'database-build', 'database-pgtap', 'build-console', 'build-portal-landing', 'e2e',
  'signed-in-browser', 'detox', 'fixture-detox', 'policy-base',
];
const suiteLanes = "(needs.admit.outputs.lane == 'train' || needs.admit.outputs.lane == 'nightly' || needs.admit.outputs.lane == 'hosted-ci')";
const fullEvent = 'true';
const fullRunning = `\${{ ${suiteLanes} && inputs.suites != 'pgtap' && !cancelled() }}`;
const coldBuildEvent = `\${{ ${suiteLanes} && !inputs.reuse_database_replay && inputs.suites != 'pgtap' && !cancelled() }}`;
const replayBuildEvent = "${{ needs.admit.outputs.lane == 'hosted-ci' && (inputs.suites == 'pgtap' || inputs.reuse_database_replay) }}";
const replayEvent = "${{ github.event_name == 'workflow_dispatch' && (inputs.suites == 'pgtap' || inputs.reuse_database_replay) }}";
const shardEvent = `\${{ ${suiteLanes} && !cancelled() && needs.database-replay-build.result != 'failure' }}`;
// Hosted Unit and Ui Jest legs export their own leg. A fixture that runs the evidence step sets the leg explicitly.
const runnerLegReset = { RUNNER_LEG: '', PGTAP_SHARD: '' };
const databaseCheckoutCondition = "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.database-policy.outcome == 'success' }}";
const browserEvent = `\${{ ${suiteLanes} && inputs.suites != 'pgtap' && !cancelled() && needs.database-replay-build.result != 'failure' }}`;
const eventLanes = { push: 'train', schedule: 'nightly', workflow_dispatch: 'hosted-ci' };

function evaluateJobExpression(expression, context) {
  return runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, '').replace(/needs\.([\w-]+)/g, "needs['$1']"),
    context, { timeout: 1000 });
}

function successfulJobGraph(event, inputs = {}, draft = false, database = false) {
  const needs = { admit: { result: 'success', outputs: { lane: eventLanes[event] } }, 'android-sign': { result: 'skipped', outputs: {} } };
  const context = {
    github: { event_name: event, ref: 'refs/heads/main', event: { repository: { fork: false } } },
    inputs, needs, always: () => true, cancelled: () => false,
  };
  function result(id) {
    if (needs[id]) return needs[id];
    const job = workflow.jobs[id];
    [].concat(job.needs ?? []).forEach(result);
    needs[id] = {
      result: evaluateJobExpression(job.if, context) ? 'success' : 'skipped',
      outputs: { pr_base: 'test-base', ui: 'true', database: String(database) },
    };
    return needs[id];
  }
  const jobs = Object.keys(workflow.jobs).filter(id => result(id).result === 'success');
  return { jobs, gateName: evaluateJobExpression(workflow.jobs['ci-gate'].name, context) };
}

module.exports = {
  body,
  browserEvent,
  checkout,
  coldBuildEvent,
  databaseCheckoutCondition,
  downloadArtifact,
  fullEvent,
  fullJobs,
  eventLanes,
  fullRunning,
  mainWorkflow,
  readWorkflow,
  readWorkflows,
  readyTypes,
  replayBuildEvent,
  replayEvent,
  runnerLegReset,
  sameRepository,
  sameRun,
  shardEvent,
  shellLines,
  successfulJobGraph,
  workflow,
  workflowDir,
  workflowSource,
};
