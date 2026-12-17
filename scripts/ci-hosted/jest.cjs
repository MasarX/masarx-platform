'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { checkCommand, checkResults } = require('./test-selection-guard.cjs');
const { jestWalls, assessCost, costDecision, gapIndex, validatePolicy } = require('./file-cost.cjs');
const { weightedShards, evidence, partitionPlan, terminalPartition, prLayout, verifyShardPartition } = require('./shard-completeness.cjs');
const { targetBase, targetFile } = require('./target-policy.cjs');
const { sanitize, failureDetails } = require('./diagnostics.cjs');

const identity = (file, name) => createHash('sha256').update(JSON.stringify([file, name])).digest('hex');
// Plans and results must each contain every identity exactly once, in any order.
function planReasons(planned, actual, kind) {
  if (planned === undefined) return [];
  if (!Array.isArray(planned) && !(planned instanceof Set)) return [`INVALID_EXPECTED_${kind}`];
  const expected = new Set(planned);
  const reasons = [];
  if (!expected.size) reasons.push(`EMPTY_EXPECTED_${kind}`);
  if (expected.size !== (planned.length ?? planned.size)) reasons.push(`DUPLICATE_EXPECTED_${kind}`);
  if ([...expected].some(value => !actual.has(value))) reasons.push(`MISSING_${kind}`);
  if ([...actual].some(value => !expected.has(value))) reasons.push(`UNEXPECTED_${kind}`);
  return reasons;
}
function collectedIds(report, expectedFiles, root, selected = expectedFiles) {
  const assigned = new Set(selected);
  const discovered = new Set();
  const files = new Set();
  const ids = [];
  for (const suite of report.testResults) {
    const file = path.relative(root, suite.name).split(path.sep).join('/');
    if (files.has(file) || suite.status !== 'skipped' || !suite.assertionResults.length) {
      throw new Error(`Invalid Jest collection for ${file}`);
    }
    files.add(file);
    for (const test of suite.assertionResults) {
      if (test.status !== 'pending' || typeof test.fullName !== 'string' || !test.fullName.trim()) {
        throw new Error(`Invalid collected Jest assertion for ${file}`);
      }
      const id = identity(file, test.fullName);
      if (discovered.has(id)) throw new Error('Duplicate collected Jest ID in ' + file);
      discovered.add(id);
      if (assigned.has(file)) ids.push(id);
    }
  }
  if (report.success !== true || report.wasInterrupted !== false || report.numRuntimeErrorTestSuites || report.numTotalTests !== discovered.size ||
      report.numTotalTestSuites !== files.size || planReasons(expectedFiles, files, 'TEST_FILES').length) {
    throw new Error('Incomplete Jest collection');
  }
  if (assigned.size !== selected.length || selected.some(file => !files.has(file))) throw new Error('Invalid Jest assignment');
  return ids;
}
function jestCostIssues(walls, root, base, lane) {
  const costIssues = [];
  // The hosted guard runs from a temporary directory. Never substitute
  // candidate files for missing or unreadable blobs on a pinned base.
  const read = file => JSON.parse(base ? targetFile(file, base) : fs.readFileSync(file, 'utf8'));
  const policy = validatePolicy(read('config/ci/file-cost-policy.json'));
  // Self-check enforces gap expiry against candidate rows so a PR resolving an
  // expired target entry is not locked out by target-base Jest shards.
  const gaps = gapIndex(read('config/ci/ci-cost-gaps.json'));
  const plan = policy.plans.fast.some(mode => mode === process.env.GITHUB_EVENT_NAME || mode === process.env.TIA_MODE)
    ? 'fast' : 'full';
  const cohort = `${plan}-${lane}`;
  for (const [name, wall] of Object.entries(walls)) {
    const file = path.relative(root, name).split(path.sep).join('/');
    const cost = assessCost(policy, { wall, ceilingOnly: true });
    try {
      const decision = costDecision(gaps, { cohort, file }, cost);
      if (decision.status === 'gap') costIssues.push({ cohort, file: relativeFile(name, root), status: 'gap' });
    } catch (error) {
      if (!cost.ceiling) throw error;
      costIssues.push({ cohort, file: relativeFile(name, root), status: cost.status, durationMs: wall.durationMs });
    }
  }
  return costIssues;
}
function evaluate(report, expected, exitCode, root, {
  expectedFiles, expectedIds, base, lane = 'unit',
} = {}) {
  const failed = new Set();
  const executed = new Set();
  const files = new Set();
  const duplicates = new Set();
  const suiteReasons = new Set();
  let walls;
  try { walls = jestWalls(report); }
  catch { suiteReasons.add('INVALID_FILE_WALL_TIMES'); }
  const costIssues = walls ? jestCostIssues(walls, root, base, lane) : [];
  if (costIssues.some(issue => issue.status === 'needs-confirmation')) suiteReasons.add('FILE_COST_CEILING_EXCEEDED');
  let cases = 0;
  let skipped = 0;
  let runtimeError = Boolean(report.numRuntimeErrorTestSuites) || ![0, 1].includes(exitCode);
  for (const suite of report.testResults || []) {
    const file = path.relative(root, suite.name).split(path.sep).join('/');
    if (files.has(file)) suiteReasons.add('DUPLICATE_TEST_FILES');
    files.add(file);
    if (!['passed', 'failed'].includes(suite.status)) suiteReasons.add('NON_TERMINAL_SUITE');
    if (suite.status === 'failed' && !suite.assertionResults?.some(test => test.status === 'failed')) runtimeError = true;
    const before = cases;
    for (const test of suite.assertionResults || []) {
      // Known failures must still run. There are no approved assertion skips.
      if (!['passed', 'failed'].includes(test.status)) { skipped++; continue; }
      const id = identity(file, test.fullName);
      if (executed.has(id)) { runtimeError = true; duplicates.add(id); }
      executed.add(id);
      cases++;
      if (test.status === 'failed') failed.add(id);
    }
    if (cases === before) suiteReasons.add('FILE_WITHOUT_EXECUTED_ASSERTIONS');
  }
  const unexpected = [...failed].filter(id => !expected.has(id));
  const stale = [...expected].filter(id => !failed.has(id));
  const unexplainedExit = exitCode === 1 && !failed.size;
  const snapshotError = Boolean(report.snapshot?.failure || report.snapshot?.unchecked);
  const incomplete = report.wasInterrupted !== false || (report.success === false && (exitCode === 0 || !failed.size))
    || (report.numTotalTests !== undefined && report.numTotalTests !== cases + skipped)
    || (report.numTotalTestSuites !== undefined && report.numTotalTestSuites !== report.testResults?.length);
  const reasons = [
    ...(incomplete ? ['INTERRUPTED_OR_INCOMPLETE_RUN'] : []),
    ...checkResults(report, skipped),
    ...suiteReasons,
    ...planReasons(expectedFiles, files, 'TEST_FILES'),
    ...planReasons(expectedIds, executed, 'TEST_IDS'),
    ...(cases ? [] : ['NO_EXECUTED_ASSERTIONS']),
    ...(runtimeError ? ['RUNTIME_OR_SUITE_LOAD_ERROR'] : []),
    ...(duplicates.size ? ['DUPLICATE_TEST_IDENTITIES'] : []),
    ...(unexplainedExit ? ['EXIT_WITHOUT_FAILED_ASSERTIONS'] : []),
    ...(snapshotError ? ['SNAPSHOT_FAILURE_OR_UNCHECKED'] : []),
    ...(unexpected.length ? ['UNEXPECTED_ASSERTION_FAILURES'] : []),
    ...(stale.length ? ['STALE_EXPECTED_FAILURES'] : []),
  ];
  return { walls, costIssues, failed, executed, files, unexpected, stale, cases, skipped, runtimeError, unexplainedExit, snapshotError, duplicates, reasons,
    ok: reasons.length === 0 };
}
function parseEntries(text, lane) {
  const found = new Map(); const all = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const fields = line.split('\t');
    const [kind] = fields; const id = fields.at(-1);
    const file = fields.length === 3 ? fields[1] : null;
    if (![2, 3].includes(fields.length) || !['unit', 'ui', 'integration'].includes(kind)
      || !/^[a-f0-9]{64}$/.test(id) || all.has(`${kind}\t${id}`)
      || (file !== null && (!file.startsWith(`tests/${kind}/`) || file.includes('\\') || file.split('/').some(p => !p || p === '.' || p === '..')))) {
      throw new Error('Malformed/duplicate known-failures entry');
    }
    all.add(`${kind}\t${id}`);
    if (kind === lane) found.set(id, file);
  }
  return found;
}
function parseList(text, lane) { return new Set(parseEntries(text, lane).keys()); }
function retainedEntries(authority, proposed) {
  return new Map([...authority].filter(([id, file]) => proposed.has(id) && proposed.get(id) === file));
}
function shardOption(value = '') {
  if (!value) return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if (!match || Number(match[1]) > Number(match[2]) || Number(match[2]) > 64) throw new Error('Invalid Jest shard');
  return value;
}
function selectTiaFiles(lane, env = process.env, root = process.cwd()) {
  if (lane !== 'unit' && lane !== 'ui') return null;
  if (env.TIA_MODE !== 'tia') return null;
  const raw = String(env.TIA_TEST_FILES || '').trim();
  if (!raw) return null;
  const allowedPrefix = lane === 'unit' ? /^tests\/(?:unit|quality)\// : /^tests\/ui\//;
  const files = raw.split(',').map(f => f.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean).sort();
  if (new Set(files).size !== files.length) throw new Error('Duplicate Jest TIA file');
  if (!files.length) return null;
  for (const file of files) {
    if (!allowedPrefix.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) return null;
    if (!fs.existsSync(path.join(root, file))) return null;
  }
  return files;
}
// Optional target-owned maps contain { seconds: { "tests/<lane>/...": number } }.
// Native Jest discovery and the guarded runner must agree on each Ui Jest shard.
function weightedJestShard(files, shard, lane, base) {
  if (!shard || !['ui', 'unit'].includes(lane)) return null;
  const text = targetFile(`config/ci/jest-${lane}-timings.json`, base);
  if (!text) return null;
  const [index, count] = shard.split('/').map(Number);
  return weightedShards(files, JSON.parse(text).seconds, count, { label: lane + ' Jest' })[index - 1];
}
function partitionTiaFiles(files, shard, lane, base) {
  if (!shard) return files;
  const [index, total] = shard.split('/').map(Number);
  if (files.length >= total) {
    const weighted = weightedJestShard(files, shard, lane, base);
    if (weighted) return weighted;
  }
  if (files.length <= total) return index === 1 ? files : [];
  return files.filter((_, i) => (i % total) === (index - 1));
}
function jestPlan(context, lane, inventory, discovery, tiaFiles, base, collect, firstFiles) {
  const { legs: layout } = prLayout[lane];
  const partitions = layout.map((_, index) => {
    if (index === 0) return firstFiles;
    const logicalShard = (index + 1) + '/' + layout.length;
    if (tiaFiles) return partitionTiaFiles(tiaFiles, logicalShard, lane, base);
    return weightedJestShard(inventory, logicalShard, lane, base) ?? collect(['--shard=' + logicalShard]);
  });
  const nonempty = tiaFiles ? partitions.filter(files => files.length) : partitions;
  verifyShardPartition(tiaFiles ?? inventory, nonempty, { label: lane + ' Jest' });
  return partitionPlan(context, lane, partitions.map(files => ({
    files: evidence(files), ids: evidence(collectedIds(discovery, inventory, process.cwd(), files)),
  })));
}

function expectedForFiles(entries, inventory, selected) {
  const all = new Set(inventory); const own = new Set(selected);
  if (!all.size || !own.size || all.size !== inventory.length || own.size !== selected.length
    || selected.some(file => !all.has(file))) throw new Error('Invalid Jest shard inventory');
  const expected = new Set();
  for (const [id, file] of entries) {
    if (!file || !all.has(file)) throw new Error('Known failure has no collected file; regenerate the baseline from a real run');
    if (own.has(file)) expected.add(id);
  }
  return expected;
}
function relativeFile(file, root) {
  const relative = path.relative(root, file || root).split(path.sep).join('/');
  return sanitize(relative.startsWith('../') || path.isAbsolute(relative) ? `[external]/${path.basename(file)}` : relative);
}
function milliseconds(value) {
  return Number.isFinite(value) ? value : null;
}
function suiteRuntimeMs({ startTime, endTime }) {
  // Jest 29 assigns the same report-time timestamp to skipped suites and suites with execution errors.
  return Number.isFinite(startTime) && Number.isFinite(endTime) && endTime > startTime ? endTime - startTime : null;
}
function resultDetails(report, verdict, result, root) {
  const snapshot = report?.snapshot || {};
  const suites = Array.isArray(report?.testResults) ? report.testResults : [];
  return {
    process: failureDetails(result || {}),
    counts: Object.fromEntries(['numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numRuntimeErrorTestSuites',
      'numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'].map(key => [key, report?.[key] ?? null])),
    success: report?.success ?? null, wasInterrupted: report?.wasInterrupted ?? null,
    snapshot: { ...Object.fromEntries(Object.entries(snapshot).filter(([, value]) => ['number', 'boolean'].includes(typeof value))),
      filesRemovedList: (snapshot.filesRemovedList || []).map(file => relativeFile(file, root)),
      uncheckedKeysByFile: (snapshot.uncheckedKeysByFile || []).map(row => ({ file: relativeFile(row.filePath, root), keys: (row.keys || []).map(key => sanitize(key)) })) },
    duplicateIdentities: [...(verdict?.duplicates || [])],
    suites: suites.map(suite => {
      const wall = verdict?.walls?.[suite.name];
      // The native fields remain available for legacy diagnostic reports only.
      const runtime = wall?.durationMs ?? (verdict ? null : suiteRuntimeMs(suite));
      const failedWithoutFailedTests = suite.status === 'failed' && !suite.assertionResults?.some(test => test.status === 'failed');
      return {
        file: relativeFile(suite.name, root), status: suite.status,
        failureMessage: sanitize(suite.message || suite.failureMessage || ''),
        suiteLoadError: failedWithoutFailedTests ? sanitize(suite.message || suite.failureMessage || 'Suite failed without failed assertions') : null,
        runtime,
        runtime_ms: verdict ? runtime : milliseconds(suite.perfStats?.runtime) ?? runtime,
        start: runtime === null ? null : wall?.start ?? suite.startTime,
        end: runtime === null ? null : wall?.end ?? suite.endTime,
        ...(wall && { source: wall.source, durationMs: wall.durationMs }),
        tests: (suite.assertionResults || []).map(test => {
          const duration = milliseconds(test.duration);
          return {
            id: identity(path.relative(root, suite.name).split(path.sep).join('/'), test.fullName),
            fullName: sanitize(test.fullName), status: test.status,
            failureMessages: (test.failureMessages || []).map(message => sanitize(message)),
            duration,
            duration_ms: duration,
          };
        }),
      };
    }),
  };
}
const laneArgs = lane => lane === 'ui:fieldops' ? ['--runInBand'] : [];
function discoverJest(script, lane, env, paths = []) {
  const discoveryEnv = { ...env };
  delete discoveryEnv.UI_JEST_PROGRESS;
  const result = spawnSync('npm', ['run', '--silent', script, '--', '--json', '--reporters=default',
    '--testRunner=' + path.join(__dirname, 'jest-discovery.cjs'), ...laneArgs(lane),
    ...(paths.length ? ['--runTestsByPath', ...paths] : [])], {
    env: discoveryEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
  });
  if (result.error || result.signal || result.status !== 0) {
    throw new Error('Jest discovery failed for ' + lane + ': ' + sanitize(result.error?.message || result.stderr).slice(-1500));
  }
  return JSON.parse(result.stdout);
}
function main() {
  const lane = process.argv[2];
  if (!['unit', 'ui', 'ui:fieldops', 'integration'].includes(lane)) throw new Error('Invalid Jest lane');
  const fieldops = lane === 'ui:fieldops';
  const root = process.cwd();
  // FieldOps runs once on the first UI matrix leg, with its entire inventory.
  const shard = fieldops ? null : shardOption(process.env.JEST_SHARD);
  const proposedDiagnostics = process.env.JEST_DIAGNOSTIC_PROPOSAL === '1';
  const { GITHUB_OUTPUT: proofOutput, PR_PARTITION_PROOF: enabled, ...npmEnv } = process.env;
  const proof = !proposedDiagnostics && enabled === 'true' && lane !== 'integration'
    ? JSON.parse(process.env.GATE_PROVENANCE) : null;
  if (proof && !proofOutput) throw new Error('Missing partition output path');
  const suffix = (shard ? `.${shard.replace('/', '-of-')}` : '') + (proposedDiagnostics ? '.proposed' : '');
  const reportName = lane.replace(':', '-') + suffix;
  const list = 'config/ci/known-failures.txt';
  let temp; let base; let authority = new Map(); let entries = new Map(); let expected = new Set();
  let report; let verdict; let result; let expectedIds; let stage = 'configuration'; let errorMessage = null;
  let ranMulti = false;
  function writePartitionArtifacts(partReportName, partShard, partStage, partError, partExpected, partExpectedIds, partReport, partVerdict, partResult, failureRowsReported) {
    const summary = { lane, shard: partShard, proposedDiagnostics, sha: process.env.GITHUB_SHA || 'unknown', stage: partStage, error: partError,
      removedAllowances: authority.size - entries.size, baseline: list, baselineSource: base || null, expected: partExpected.size,
      ...(partExpectedIds && { plannedAssertions: partExpectedIds.length }),
      ...(partVerdict?.costIssues?.length && { costIssues: partVerdict.costIssues }),
      observedFailures: partVerdict?.failed.size ?? 0, executed: partVerdict?.cases ?? 0, skipped: partVerdict?.skipped ?? 0,
      unexpected: partVerdict?.unexpected.length ?? 0, staleOrNotFailed: partVerdict?.stale.length ?? 0,
      reasons: partVerdict?.reasons || ['JEST_INFRASTRUCTURE_OR_CONFIGURATION_FAILURE'], ok: partVerdict?.ok === true };
    fs.mkdirSync('ci-reports', { recursive: true });
    fs.writeFileSync(`ci-reports/${partReportName}.json`, `${JSON.stringify(summary, null, 2)}\n`);
    fs.writeFileSync(`ci-reports/jest-results.${partReportName}.json`, `${JSON.stringify({ ...summary, ...resultDetails(partReport, partVerdict, partResult, root) }, null, 2)}\n`);
    console.log(JSON.stringify(summary));
    if (summary.unexpected && !fieldops && !proposedDiagnostics && process.env.GITHUB_STEP_SUMMARY && process.env.JEST_ARTIFACT_NAME) {
      // Keep the checkout's reporting code outside the target-base gate process.
      const summaryEnv = { ...npmEnv, ...(partShard ? { JEST_SHARD: partShard } : {}) };
      if (!failureRowsReported && proofOutput) summaryEnv.GITHUB_OUTPUT = proofOutput;
      const rendered = spawnSync(process.execPath, ['scripts/ci-hosted/jest-failure-summary.cjs', lane, '--gate'], {
        env: summaryEnv,
        input: JSON.stringify(partVerdict.unexpected), stdio: ['pipe', 'ignore', 'ignore'], timeout: 10000,
      });
      if (rendered.error || rendered.status !== 0) {
        console.log('Jest summary unavailable');
      } else {
        return true;
      }
    }
    return failureRowsReported;
  }
  try {
    const config = `config/tooling/jest.config${lane === 'integration' ? '' : `.${lane.replace(':', '.')}`}.js`;
    if (!fs.existsSync(config)) throw new Error(`Missing ${config}`);
    // One target-owned baseline for all long-lived branches.
    base = targetBase();
    authority = parseEntries(targetFile(list, base), lane);
    const proposed = fs.existsSync(list) ? parseEntries(fs.readFileSync(list, 'utf8'), lane) : new Map();
    entries = retainedEntries(authority, proposed);
    expected = new Set(entries.keys());
    const script = `test:${lane}`;
    const scripts = JSON.parse(fs.readFileSync('package.json', 'utf8')).scripts || {};
    if (!scripts[script]) throw new Error(`Missing package.json script ${script}`);
    if (lane === 'unit' && scripts['pretest:unit']) {
      stage = 'preparation';
      result = spawnSync('npm', ['run', 'pretest:unit'], { env: npmEnv, timeout: 120000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (result.error || result.status !== 0) throw new Error('Explicit unit preparation failed');
    }
    stage = 'inventory';
    checkCommand(scripts[script]);
    checkCommand(process.argv.slice(3).join(' '));
    const env = { ...npmEnv, ENV_FILE: os.devNull, ENV_FILE_APPEND: '0', ENV_FILE_OVERRIDE: '0',
      QA_RUN_ID: '', JEST_RETRY_TIMES: '0',
      ...(lane === 'ui' || fieldops ? {} : { NODE_OPTIONS: '--experimental-vm-modules' }) };
    const collect = args => {
      result = spawnSync('npm', ['run', '--silent', script, '--', '--listTests', '--json', ...laneArgs(lane), ...args], {
        env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
      });
      if (result.error || result.status !== 0) throw new Error('Jest inventory failed');
      const files = JSON.parse(result.stdout);
      if (!Array.isArray(files) || files.some(file => typeof file !== 'string')) throw new Error('Invalid Jest inventory');
      return files.map(file => path.relative(root, file).split(path.sep).join('/'));
    };
    const fastIntegration = lane === 'integration' && process.argv[3] === '--runTestsByPath';
    const integrationPaths = fastIntegration ? process.argv.slice(4) : [];
    if (fastIntegration) {
      if (shard || !integrationPaths.length || integrationPaths.some(file => !/^tests\/integration\/[\w/-]+\.test\.js$/.test(file))) {
        throw new Error('Expected unsharded integration test paths');
      }
      expected.clear();
    }
    const inventory = fastIntegration ? integrationPaths : collect([]);
    const discovery = proposedDiagnostics ? null : discoverJest(script, lane, env, integrationPaths);
    const tiaFiles = selectTiaFiles(lane, process.env, root);
    if (proof && lane === 'unit' && shard === '1/1') {
      if (proof.leg !== '1') throw new Error('Invalid consolidated Unit runner leg');
      const logicalCount = prLayout.unit.legs.length;
      const logicalLayout = Array(logicalCount).fill('1');
      const logicalShards = logicalLayout.map((_, index) => `${index + 1}/${logicalCount}`);
      const partitionFiles = logicalShards.map(logicalShard => (
        tiaFiles
          ? partitionTiaFiles(tiaFiles, logicalShard, lane, base)
          : (weightedJestShard(inventory, logicalShard, lane, base) ?? collect(['--shard=' + logicalShard]))
      ));
      const nonempty = tiaFiles ? partitionFiles.filter(files => files.length) : partitionFiles;
      verifyShardPartition(tiaFiles ?? inventory, nonempty, { label: lane + ' Jest' });
      const plan = partitionPlan(proof, lane, partitionFiles.map(files => ({
        files: evidence(files), ids: evidence(collectedIds(discovery, inventory, root, files)),
      })), logicalLayout);
      fs.appendFileSync(proofOutput, 'plan=' + JSON.stringify(plan) + '\n');
      ranMulti = true;
      const terminalReports = [];
      const partErrors = [];
      let failureRowsReported = false;
      for (let index = 0; index < logicalShards.length; index++) {
        const logicalShard = logicalShards[index];
        const partFiles = partitionFiles[index];
        const partReportName = `${lane}.${logicalShard.replace('/', '-of-')}`;
        let partTemp; let partReport; let partVerdict; let partResult; let partExpectedIds;
        let partStage = 'inventory'; let partError = null;
        let partExpected = new Set();
        try {
          if (tiaFiles && partFiles.length === 0) {
            collectedIds(discovery, inventory, root);
            partStage = 'tia-skip';
            partVerdict = { failed: new Set(), unexpected: [], stale: [], cases: 0, skipped: 0, runtimeError: false,
              unexplainedExit: false, snapshotError: false, duplicates: new Set(), reasons: ['TIA_EMPTY_SHARD'], ok: true };
            console.log(`[jest-tia] ${lane} shard ${logicalShard}: 0 assigned TIA files (${tiaFiles.length} total); exiting cleanly.`);
            terminalReports.push(terminalPartition(proof, lane, logicalShard, [], []));
          } else {
            partExpected = tiaFiles
              ? new Set([...entries].filter(([, file]) => file && partFiles.includes(file)).map(([id]) => id))
              : expectedForFiles(entries, inventory, partFiles);
            partExpectedIds = collectedIds(discovery, inventory, root, partFiles);
            partTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-jest-'));
            const partOutput = path.join(partTemp, 'results.json');
            partStage = 'execution';
            if (tiaFiles) {
              console.log(`[jest-tia] ${lane} shard ${logicalShard}: running ${partFiles.length} TIA-selected test file(s): ${partFiles.join(', ')}`);
            }
            partResult = spawnSync('npm', ['run', script, '--', ...laneArgs(lane), '--runTestsByPath', ...partFiles, '--json', `--outputFile=${partOutput}`,
              `--reporters=${require.resolve('./jest-file-wall.cjs')}`, '--reporters=default'], {
              env: { ...env, JEST_SHARD: logicalShard }, timeout: 300000,
              encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
            });
            if (partResult.error?.code === 'ETIMEDOUT') throw new Error('Jest deadline exceeded: ' + lane + ' ' + partStage);
            if (!fs.existsSync(partOutput)) throw new Error('Jest infrastructure/configuration failure; no valid JSON result');
            partStage = 'result-parse';
            partReport = JSON.parse(fs.readFileSync(partOutput, 'utf8'));
            partStage = 'gate';
            partVerdict = evaluate(partReport, partExpected, partResult.error || partResult.signal ? null : partResult.status, root,
              { expectedFiles: partFiles, expectedIds: partExpectedIds, base, lane });
            for (const id of partVerdict.failed) {
              if (partExpected.has(id)) console.log(`::warning title=Known failure tolerated::${lane}: ${id} from target ${base}`);
            }
            fs.mkdirSync('ci-reports', { recursive: true });
            const candidate = [`# observed ${lane}; candidate ${process.env.GITHUB_SHA || 'unknown'}; NOT automatically approved`,
              ...[...partVerdict.failed].sort().map(id => {
                const suite = partReport.testResults.find(s => s.assertionResults?.some(t => t.status === 'failed' && identity(path.relative(root, s.name).split(path.sep).join('/'), t.fullName) === id));
                return `${lane}\t${relativeFile(suite.name, root)}\t${id}`;
              }), ''].join('\n');
            fs.writeFileSync(`ci-reports/known-failures-observed.${partReportName}.txt`, candidate);
            if (!partVerdict.ok) throw new Error(`Jest gate failed: ${partVerdict.reasons.join(', ')}`);
            terminalReports.push(terminalPartition(proof, lane, logicalShard, [...partVerdict.files], [...partVerdict.executed]));
          }
        } catch (error) {
          partError = sanitize(error.message);
          partErrors.push(`${logicalShard}: ${partError}`);
        } finally {
          failureRowsReported = writePartitionArtifacts(
            partReportName, logicalShard, partStage, partError, partExpected, partExpectedIds, partReport, partVerdict, partResult, failureRowsReported,
          );
          if (partTemp) fs.rmSync(partTemp, { recursive: true, force: true });
        }
      }
      if (partErrors.length) throw new Error(partErrors.join('; '));
      fs.appendFileSync(proofOutput, 'reports=' + JSON.stringify(terminalReports) + '\n');
      return;
    }
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-jest-'));
    const output = path.join(temp, 'results.json');
    const shardTiaFiles = tiaFiles ? partitionTiaFiles(tiaFiles, shard, lane, base) : null;
    if (tiaFiles && shardTiaFiles.length === 0) {
      collectedIds(discovery ?? discoverJest(script, lane, env, integrationPaths), inventory, root);
      stage = 'tia-skip';
      if (proof) {
        const row = terminalPartition(proof, lane, shard, [], []);
        fs.appendFileSync(proofOutput, 'reports=' + JSON.stringify([row]) + '\n');
      }
      verdict = { failed: new Set(), unexpected: [], stale: [], cases: 0, skipped: 0, runtimeError: false,
        unexplainedExit: false, snapshotError: false, duplicates: new Set(), reasons: ['TIA_EMPTY_SHARD'], ok: true };
      console.log(`[jest-tia] ${lane} shard ${shard}: 0 assigned TIA files (${tiaFiles.length} total); exiting cleanly.`);
      return;
    }
    let paths = fastIntegration ? integrationPaths : shardTiaFiles;
    let expectedFiles = paths ?? inventory;
    if (shard && !tiaFiles) {
      stage = 'inventory';
      paths = weightedJestShard(inventory, shard, lane, base);
      expectedFiles = paths ?? collect([`--shard=${shard}`]);
      expected = expectedForFiles(entries, inventory, expectedFiles);
    } else if (shardTiaFiles) {
      expected = new Set([...entries].filter(([, file]) => file && shardTiaFiles.includes(file)).map(([id]) => id));
    }
    // Discovery precedes execution. Reuse it to plan all logical shards once,
    // even when the current physical leg will run only one of them.
    if (proof && !fieldops && shard === '1/' + prLayout[lane].legs.length) {
      const plan = jestPlan(proof, lane, inventory, discovery, tiaFiles, base, collect, expectedFiles);
      fs.appendFileSync(proofOutput, 'plan=' + JSON.stringify(plan) + '\n');
    }
    const actualDiscovery = discovery ?? discoverJest(script, lane, env, expectedFiles);
    expectedIds = collectedIds(actualDiscovery, proposedDiagnostics ? expectedFiles : inventory, root, expectedFiles);
    stage = 'execution';
    const jestArgs = paths
      ? ['--runTestsByPath', ...paths]
      : (shard ? [`--shard=${shard}`] : []);
    if (shardTiaFiles) {
      console.log(`[jest-tia] ${lane}${shard ? ` shard ${shard}` : ''}: running ${shardTiaFiles.length} TIA-selected test file(s): ${shardTiaFiles.join(', ')}`);
    }
    result = spawnSync('npm', ['run', script, '--', ...laneArgs(lane), ...jestArgs, '--json', `--outputFile=${output}`,
      `--reporters=${require.resolve('./jest-file-wall.cjs')}`, '--reporters=default'], {
      env, timeout: lane === 'ui' ? 240000 : 300000,
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error?.code === 'ETIMEDOUT') throw new Error('Jest deadline exceeded: ' + lane + ' ' + stage);
    if (!fs.existsSync(output)) throw new Error('Jest infrastructure/configuration failure; no valid JSON result');
    stage = 'result-parse';
    report = JSON.parse(fs.readFileSync(output, 'utf8'));
    stage = 'gate';
    verdict = evaluate(report, expected, result.error || result.signal ? null : result.status, root, { expectedFiles, expectedIds, base, lane });
    for (const id of verdict.failed) {
      if (expected.has(id)) console.log(`::warning title=Known failure tolerated::${lane}: ${id} from target ${base}`);
    }
    fs.mkdirSync('ci-reports', { recursive: true });
    // Observations never grant an allowance.
    const candidate = [`# observed ${lane}; candidate ${process.env.GITHUB_SHA || 'unknown'}; NOT automatically approved`,
      ...[...verdict.failed].sort().map(id => {
        const suite = report.testResults.find(s => s.assertionResults?.some(t => t.status === 'failed' && identity(path.relative(root, s.name).split(path.sep).join('/'), t.fullName) === id));
        return `${lane}\t${relativeFile(suite.name, root)}\t${id}`;
      }), ''].join('\n');
    fs.writeFileSync(`ci-reports/known-failures-observed.${reportName}.txt`, candidate);
    if (!verdict.ok) throw new Error(`Jest gate failed: ${verdict.reasons.join(', ')}`);
    if (proof) {
      const row = terminalPartition(proof, lane, fieldops ? '1/1' : shard, [...verdict.files], [...verdict.executed]);
      fs.appendFileSync(proofOutput, 'reports=' + JSON.stringify([row]) + '\n');
    }
  } catch (error) {
    errorMessage = sanitize(error.message);
    throw error;
  } finally {
    if (!ranMulti) {
      writePartitionArtifacts(reportName, shard, stage, errorMessage, expected, expectedIds, report, verdict, result, false);
    }
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(sanitize(error.message)); process.exitCode = 1; }
}
module.exports = { discoverJest, collectedIds, identity, evaluate, parseList, parseEntries, retainedEntries, shardOption, selectTiaFiles, partitionTiaFiles, weightedJestShard, expectedForFiles, relativeFile, resultDetails, suiteRuntimeMs };
