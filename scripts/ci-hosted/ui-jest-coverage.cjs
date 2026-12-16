'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs');

function assertRunContext(run, sha) {
  if (!/^[1-9]\d*$/.test(run) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('Invalid Ui Jest run ID or checkout SHA');
  }
}

function fileEvidence(files) {
  if (!files.length || files.some(file => typeof file !== 'string' || !file) || new Set(files).size !== files.length) {
    throw new Error('Empty, duplicate or invalid Ui Jest files');
  }
  const digest = createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex');
  return { count: files.length, digest };
}

function recordShard() {
  const { GITHUB_RUN_ID: run, GITHUB_SHA: sha, JEST_SHARD: shard, GITHUB_OUTPUT: output } = process.env;
  assertRunContext(run, sha);
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error('Invalid Ui Jest shard identifier');
  const reportPath = `ci-reports/jest-results.ui.${shard.replace('/', '-of-')}.json`;
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (report.lane !== 'ui' || report.shard !== shard || report.sha !== sha || report.ok !== true) {
    throw new Error(`Invalid Ui Jest report for shard ${shard}`);
  }
  const files = report.suites.map(suite => suite.file).sort();
  const evidence = fileEvidence(files);
  const log = fs.readFileSync('ci-reports/ui-progress.jsonl', 'utf8').replace(/\n$/, '');
  const events = log ? log.split('\n').map(line => JSON.parse(line)) : [];
  for (const status of ['started', 'finished']) {
    const progress = events.filter(event => event.status === status).map(event => event.file).sort();
    if (progress.length !== files.length || progress.some((file, index) => file !== files[index])) {
      throw new Error(`Incomplete Ui Jest progress for shard ${shard}: ${status}`);
    }
  }
  fs.appendFileSync(output, `report=${JSON.stringify({ provenance: JSON.parse(process.env.GATE_PROVENANCE), run, sha, shard, ...evidence })}\n`);
}

if (require.main === module) recordShard();
module.exports = { assertRunContext, fileEvidence };
