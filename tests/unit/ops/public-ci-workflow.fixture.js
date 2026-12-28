'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const yaml = require('yaml');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8');
const workflow = yaml.parse(body);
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
const publicCiPrTypes = [...readyTypes];
const fullJobs = [
  'database-build', 'database-pgtap', 'build-console', 'build-portal-landing', 'e2e',
  'signed-in-browser', 'fieldops-android-detox', 'policy-base',
];
const fullEvent = "${{ github.event_name != 'pull_request' || inputs.suites == 'pgtap' }}";
const fullRunning = "${{ github.event_name != 'pull_request' && inputs.suites != 'pgtap' && !cancelled() }}";
const coldBuildEvent = "${{ github.event_name != 'pull_request' && !inputs.reuse_database_replay && inputs.suites != 'pgtap' && !cancelled() }}";
const replayEvent = "${{ always() && ((github.event_name != 'pull_request' && (inputs.suites == 'pgtap' || inputs.reuse_database_replay) || inputs.suites == 'pgtap') && (github.event_name != 'pull_request' || !github.event.pull_request.draft)) && (needs.policy-base.result == 'success' || needs.policy-base.result == 'skipped') }}";
const shardEvent = "${{ always() && (github.event_name != 'pull_request' || inputs.suites == 'pgtap') && !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) && (needs.policy-base.result == 'success' || needs.policy-base.result == 'skipped') && needs.database-replay-build.result != 'failure' }}";
const databaseEscalation = "${{ needs.ci-gate-checks.outputs.database == 'true' }}";
// Hosted Unit and Ui Jest legs export their own leg. A fixture that runs the evidence step sets the leg explicitly.
const runnerLegReset = { RUNNER_LEG: '', PGTAP_SHARD: '' };
const databaseCheckoutCondition = "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.database-policy.outcome == 'success' }}";
const browserEvent = "${{ github.event_name != 'pull_request' && inputs.suites != 'pgtap' && !cancelled() && needs.database-replay-build.result != 'failure' }}";
const fullOnlyConditions = [browserEvent, fullEvent, fullRunning, coldBuildEvent, replayEvent, shardEvent, databaseEscalation];

function evaluateJobExpression(expression, context) {
  return runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, '').replace(/needs\.([\w-]+)/g, "needs['$1']"),
    context, { timeout: 1000 });
}

function successfulJobGraph(event, inputs = {}, draft = false) {
  const needs = {};
  const context = {
    github: { event_name: event, ref: 'refs/heads/main', event: { repository: { fork: false }, pull_request: { draft } } },
    inputs, needs, always: () => true, cancelled: () => false,
  };
  function result(id) {
    if (needs[id]) return needs[id];
    const job = workflow.jobs[id];
    [].concat(job.needs ?? []).forEach(result);
    needs[id] = {
      result: evaluateJobExpression(job.if, context) ? 'success' : 'skipped',
      outputs: { pr_base: 'test-base', ui: 'true' },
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
  databaseEscalation,
  databaseCheckoutCondition,
  downloadArtifact,
  fullEvent,
  fullJobs,
  fullOnlyConditions,
  fullRunning,
  publicCiPrTypes,
  readWorkflow,
  readWorkflows,
  readyTypes,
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
