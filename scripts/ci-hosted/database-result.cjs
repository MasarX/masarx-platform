'use strict';
const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { loadExceptions, exceptionEvidence } = require('./pgtap-exceptions.cjs');
const { sanitize } = require('./diagnostics.cjs');
const { rollbackChecks } = require('./rollback.cjs');
const { integrationCoverage, integrationInventory, exceptionFile } = require('./integration.cjs');
const { validWall } = require('./file-cost.cjs');
const { verifyShardPartition } = require('./shard-completeness.cjs');

const PGTAP_SHARD_COUNT = 6;
const cell = value => sanitize(value ?? 'UNKNOWN').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\|/g, '&#124;').replace(/[\r\n]+/g, ' ');
function databaseResult(build, shards, inventory, env = process.env, entries = []) {
  const context = JSON.parse(env.GATE_PROVENANCE);
  const validAttempt = value => /^[1-9]\d*$/.test(value || '');
  const currentAttempt = env.GITHUB_RUN_ATTEMPT;
  const requestedAttempt = env.GITHUB_EVENT_NAME === 'pull_request' ? env.GATE_ATTEMPT : undefined;
  const expectedAttempt = validAttempt(requestedAttempt) && validAttempt(currentAttempt) && BigInt(requestedAttempt) <= BigInt(currentAttempt)
    ? requestedAttempt : currentAttempt;
  const expectedHead = env.GITHUB_EVENT_NAME === 'pull_request' ? env.PR_HEAD : env.GITHUB_SHA;
  const buildJob = env.DATABASE_REPLAY_REQUESTED === 'true' ? 'database-replay-build' : 'database-build';
  const matchesProvenance = (record, producer_job, leg = '') => {
    const provenance = record?.provenance;
    if (!provenance || typeof provenance !== 'object') return false;
    const { run_attempt: actualAttempt, ...actualRest } = provenance;
    const expectedRest = { ...context };
    delete expectedRest.run_attempt;
    return isDeepStrictEqual(actualRest, { ...expectedRest, producer_job, leg })
      && validAttempt(actualAttempt) && validAttempt(expectedAttempt) && validAttempt(currentAttempt)
      && BigInt(expectedAttempt) <= BigInt(actualAttempt) && BigInt(actualAttempt) <= BigInt(currentAttempt);
  };
  let ok = env.BUILD_RESULT === 'success' && context.producer_job === 'ci-gate' && context.schema === 1
    && context.tested_sha === env.GITHUB_SHA && context.run_id === env.GITHUB_RUN_ID
    && validAttempt(currentAttempt) && validAttempt(expectedAttempt) && validAttempt(context.run_attempt)
    && BigInt(context.run_attempt) <= BigInt(expectedAttempt) && BigInt(expectedAttempt) <= BigInt(currentAttempt)
    && context.run_attempt === expectedAttempt
    && context.repo === env.GITHUB_REPOSITORY && context.workflow === env.GITHUB_WORKFLOW_REF
    && context.workflow_sha === env.GITHUB_WORKFLOW_SHA && /^[a-f0-9]{40}$/.test(expectedHead || '') && context.head_sha === expectedHead
    && /^[a-f0-9]{40}$/.test(context.base_sha);
  if (env.DATABASE_PRESENT === 'false') return { ok: ok && !build && env.PGTAP_RESULT === 'success' && shards.length === 0, markdown: 'Database subject absent; pgTAP skipped by design.\n' };
  ok = ok && env.DATABASE_PRESENT === 'true' && env.PGTAP_RESULT === 'success'
    && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '')
    && matchesProvenance(build, buildJob) && build.shard === undefined
    && build?.sha === env.GITHUB_SHA && build?.ok === true
    && Number.isInteger(build?.migrations) && build.migrations > 0 && build.migrations === build.migrationTotal
    && build?.migrationFailed === 0 && build?.migrationNotRun === 0 && build?.lint?.ok === true;
  const rollbackStages = (Array.isArray(build?.stages) ? build.stages : [])
    .filter(stage => typeof stage?.name === 'string' && stage.name.startsWith('rollback:'));
  const rollbackPassed = rollbackStages.length === rollbackChecks.length
    && rollbackStages.every((stage, index) => stage.name === rollbackChecks[index] && stage.status === 'passed');
  ok = ok && rollbackPassed;
  const lines = ['### Database result', '', `Build job: ${cell(env.BUILD_RESULT)}; pgTAP jobs: ${cell(env.PGTAP_RESULT)}`, '',
    '| Migrations applied | Failed | Not run |', '|---:|---:|---:|',
    `| ${cell(build?.migrations)} | ${cell(build?.migrationFailed)} | ${cell(build?.migrationNotRun)} |`, '',
    `Backend lint: ${build?.lint?.ok === true ? 'PASS' : 'FAIL / MISSING'}; existing exceptions: ${cell(build?.lint?.ignored)}`, '',
    '| Function | Lint message |', '|---|---|'];
  for (const finding of build?.lint?.findings || []) lines.push(`| ${cell(finding.function)} | ${cell(finding.message)} |`);
  if (build?.lint?.failure) lines.push('', `Lint failure: ${cell(build.lint.failure)}`);
  for (const command of build?.lint?.commands || []) if (!command.ok) lines.push('', `${cell(command.script)}: ${cell(command.failure?.message)}`);
  lines.push('', 'Rollback checks: ' + (rollbackPassed ? 'PASS' : 'FAIL / MISSING')
    + ' (' + rollbackStages.filter(stage => stage.status === 'passed').length + '/' + rollbackChecks.length + ' passed)');
  lines.push('', '| Shard | Migrations verified / failed | Files run | Passed | Failed | Result |', '|---|---:|---:|---:|---:|---|');
  if (shards.length !== PGTAP_SHARD_COUNT) ok = false;
  for (let index = 1; index <= PGTAP_SHARD_COUNT; index++) {
    const key = `${index}/${PGTAP_SHARD_COUNT}`;
    const matches = shards.filter(row => row.shard === key);
    const shard = matches.length === 1 ? matches[0] : undefined;
    const passed = matchesProvenance(shard, 'database-pgtap', String(index)) && shard?.sha === env.GITHUB_SHA && shard?.ok === true && shard?.failed === 0
      && shard?.migrations === build?.migrationTotal && shard?.migrationFailed === 0 && shard?.migrationNotRun === 0
      && Number.isInteger(shard?.run) && shard.run > 0 && shard.run === shard.passed
      && Array.isArray(shard.selected) && shard.run === shard.selected.length && Array.isArray(shard.notRun) && shard.notRun.length === 0;
    ok = ok && passed;
    lines.push(`| ${key} | ${cell(shard?.migrations)} / ${cell(shard?.migrationFailed)} | ${cell(shard?.run)} | ${cell(shard?.passed)} | ${cell(shard?.failed)} | ${passed ? 'PASS' : 'FAIL / MISSING'} |`);
  }
  const expected = inventory.filter(file => /\.sql$/i.test(file)).sort();
  const selected = shards.flatMap(shard => Array.isArray(shard.selected) ? shard.selected : []).sort();
  let coverage = false;
  let partitionError = '';
  try {
    verifyShardPartition(expected, shards.map(shard => shard.selected), { label: 'pgTAP', minShards: PGTAP_SHARD_COUNT });
    coverage = true;
  } catch (error) {
    partitionError = error.message;
  }
  ok = ok && coverage;
  lines.push('', `pgTAP coverage: ${coverage ? 'PASS' : 'FAIL'} (${selected.length} selected, ${expected.length} expected)`);
  if (partitionError) lines.push('', `pgTAP partition proof: ${cell(partitionError)}`);
  const executedCoverage = coverage && shards.every(shard => Array.isArray(shard.selected) && Array.isArray(shard.files)
    && shard.selected.length === shard.files.length
    && shard.files.every((row, index) => row?.status === 'passed' && validWall(row) && row.file === shard.selected[index]));
  ok = ok && executedCoverage;
  const executed = shards.reduce((total, shard) => total + (Array.isArray(shard.files) ? shard.files.length : 0), 0);
  lines.push(`pgTAP executed coverage: ${executedCoverage ? 'PASS' : 'FAIL'} (${executed} executed, ${expected.length} expected)`);
  for (const shard of shards) {
    if (shard.failure) lines.push('', `${cell(shard.shard)}: ${cell(shard.failure.message)}`);
    for (const file of shard.files || []) if (file.status === 'failed') {
      const first = String(file.error || '').split(/\r?\n/).find(line => /ERROR:|FATAL:|\bnot ok\b|looks like you (failed|planned)/i.test(line)) || String(file.error || '').split(/\r?\n/)[0];
      lines.push('', `${cell(shard.shard)} ${cell(file.file)}: ${cell(first)}`);
    }
  }
  const evidence = exceptionEvidence(entries, shards);
  for (const entry of evidence.accepted) lines.push('', `ACCEPTED (expires ${cell(entry.expires)}): ${cell(entry.file)}: ${cell(entry.assertion)}; ${cell(entry.reason)}; owner: ${cell(entry.owner)}`);
  for (const error of evidence.errors) lines.push('', `Exception ERROR: ${cell(error)}`);
  ok = ok && !evidence.errors.length;
  return { ok: Boolean(ok), markdown: `${lines.join('\n')}\n` };
}

function artifactIds(build, outputs) {
  const shards = Array.from({ length: PGTAP_SHARD_COUNT }, (_, i) => outputs['summary_' + (i + 1)]);
  const ids = [build, ...shards];
  if (Object.keys(outputs).length !== shards.length || ids.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) ||
      new Set(ids).size !== ids.length) throw new Error('Missing, invalid or duplicate database artifact IDs');
  return `build=${build}\nshards=${shards.join(',')}\n`;
}

function main() {
  if (process.argv[2] === '--artifact-ids') {
    const { BUILD_ID, SHARD_IDS, GITHUB_OUTPUT } = process.env;
    fs.appendFileSync(GITHUB_OUTPUT, artifactIds(BUILD_ID, JSON.parse(SHARD_IDS)));
    return;
  }
  const root = 'ci-reports/database-result';
  const errors = [];
  const read = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { errors.push(sanitize(error.message)); return undefined; }
  };
  const suffixAttempts = new Set();
  const suffixCurrent = process.env.GITHUB_RUN_ATTEMPT;
  const suffixRequested = process.env.GITHUB_EVENT_NAME === 'pull_request' ? process.env.GATE_ATTEMPT : undefined;
  if (/^[1-9]\d*$/.test(suffixCurrent || '')) {
    const lower = /^[1-9]\d*$/.test(suffixRequested || '') && BigInt(suffixRequested) <= BigInt(suffixCurrent)
      ? BigInt(suffixRequested) : BigInt(suffixCurrent);
    for (let attempt = lower; attempt <= BigInt(suffixCurrent); attempt += 1n) suffixAttempts.add(String(attempt));
  }
  const reports = (dir, name) => {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter(file => path.basename(file) === name) : [];
    return files.map(file => {
      const row = read(path.join(dir, file));
      const build = name === 'backend.json';
      const artifact = build ? 'backend-summary' : 'pgtap-summary-' + String(row?.shard).split('/')[0];
      const rowAttempt = row?.provenance?.run_attempt;
      // download-artifact flattens a single match. Multiple matches must preserve the producer directory.
      const flat = build && files.length === 1 && file === name;
      if (!/^[1-9]\d*$/.test(rowAttempt || '') || !suffixAttempts.has(rowAttempt) ||
          (!flat && file !== path.join(artifact + '-' + process.env.GITHUB_RUN_ID + '-' + rowAttempt, name))) {
        errors.push(`Invalid report artifact: ${file}`);
        return undefined;
      }
      return row;
    }).filter(Boolean);
  };
  const builds = reports(path.join(root, 'build'), 'backend.json');
  const build = builds.length === 1 ? builds[0] : undefined;
  if (builds.length > 1) errors.push('Duplicate database build reports');
  const shards = reports(path.join(root, 'shards'), 'pgtap.json');
  const inventoryRoot = process.env.DATABASE_INVENTORY_ROOT || '.';
  let entries = []; let inventory = [];
  let integration = '';
  if (process.env.DATABASE_PRESENT === 'true') {
    try {
      entries = loadExceptions();
      inventory = fs.readdirSync(path.join(inventoryRoot, 'supabase/tests/pgtap'));
      if (process.env.HOSTED_INTEGRATION_REQUIRED === 'true') {
        const reports = [...shards, { ...build, shard: 'build' }];
        const coverage = integrationCoverage(reports, integrationInventory(inventoryRoot), read(exceptionFile) ?? []);
        integration = `\nIntegration coverage: ${coverage.ok ? 'PASS' : 'FAIL'} (${coverage.seen}/${coverage.expected} reported, ${coverage.ran} executed, ${coverage.skipped.length} fully skipped with numbered exceptions)\n`;
        integration += coverage.skipped.map(row => `\n- Skipped: ${cell(row)}`).join('');
        integration += coverage.knownFailures.map(row => `\n- Known failure: ${cell(row)}`).join('');
        errors.push(...coverage.errors);
        if (!coverage.ok && !coverage.errors.length) errors.push('Integration inventory is empty');
      }
    } catch (error) { errors.push(sanitize(error.message)); }
  }
  const result = databaseResult(build, shards, inventory, process.env, entries);
  const markdown = result.markdown + integration + errors.map(error => `\nReport error: ${cell(error)}\n`).join('');
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (!result.ok || errors.length) process.exitCode = 1;
}
if (require.main === module) main();
module.exports = { artifactIds, databaseResult, PGTAP_SHARD_COUNT };
