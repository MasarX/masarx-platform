'use strict';
const fs = require('node:fs');
const path = require('node:path');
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
const publicCiPrTypes = [...readyTypes, 'edited', 'unlabeled'];
const fullJobs = [
  'database-build', 'database-pgtap', 'build-console', 'build-portal-landing', 'e2e',
  'signed-in-browser', 'fieldops-android-detox', 'policy-base',
];
const fullEvent = "${{ github.event_name != 'pull_request' }}";
const fullRunning = "${{ github.event_name != 'pull_request' && !cancelled() }}";
const coldBuildEvent = "${{ github.event_name != 'pull_request' && !inputs.reuse_database_replay && !cancelled() }}";
const replayEvent = "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay }}";
const shardEvent = "${{ github.event_name != 'pull_request' && !cancelled() && needs.database-replay-build.result != 'failure' }}";
const databaseCheckoutCondition = "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.database-policy.outcome == 'success' }}";
const fullOnlyConditions = [fullEvent, fullRunning, coldBuildEvent, replayEvent, shardEvent];

module.exports = {
  body,
  checkout,
  coldBuildEvent,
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
  sameRepository,
  sameRun,
  shardEvent,
  shellLines,
  workflow,
  workflowDir,
  workflowSource,
};
