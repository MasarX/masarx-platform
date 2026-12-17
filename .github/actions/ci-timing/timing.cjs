'use strict';

const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const state = path.join(env.RUNNER_TEMP, 'ci-job-timing.json');
const now = Date.now();
function seconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) throw new Error('Invalid CI phase duration');
  return ms / 1000;
}

function finish(timing) {
  if (!timing.phase || Object.hasOwn(timing.phases, timing.phase) || !Number.isFinite(timing.started)) {
    throw new Error('Missing or duplicate timing boundary');
  }
  timing.phases[timing.phase] = seconds(now - timing.started);
}

function publish(timing) {
  const build = ['database-build', 'database-replay-build'].includes(env.GITHUB_JOB);
  const backend = build || env.GITHUB_JOB === 'database-pgtap';
  const report = build ? 'backend.json' : 'pgtap.json';
  const file = path.join(env.GITHUB_WORKSPACE, 'ci-reports', report);
  let stages = [];
  if (backend && fs.existsSync(file)) {
    stages = JSON.parse(fs.readFileSync(file, 'utf8')).stages;
    if (!Array.isArray(stages)) throw new Error('Invalid database timing stages');
  }
  const duration = name => {
    const stage = stages.find(row => name.test(row.name));
    return stage ? seconds(stage.durationMs) : null;
  };
  const summary = {
    job: env.GITHUB_JOB,
    setup_seconds: Object.fromEntries(Object.entries(timing.phases).filter(([name]) => name !== 'workload' && name !== 'reporting')),
    npm_cache: timing.cache,
    image_pull_seconds: duration(/^image-pulls$/),
    replay_seconds: duration(/^migrations$/),
    // A workload may also include typechecking, builds or artifact handling.
    test_seconds: backend ? duration(/^pgtap:/) : null,
    workload_seconds: timing.phases.workload,
  };
  for (const stage of stages) {
    if (['npm-install', 'stack-start', 'autovacuum-off', 'database-settings', 'database-replay-export',
      'database-replay-verify', 'database-replay-restore', 'database-replay-service-bootstrap'].includes(stage.name)) {
      summary.setup_seconds[stage.name] = seconds(stage.durationMs);
    }
  }
  const payload = JSON.stringify(summary);
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### CI timing\n\n\`\`\`json\n${payload}\n\`\`\`\n`);
  console.log(`CI timing: ${payload}`);
}

if (env.STATE_timing === 'publish') {
  const timing = JSON.parse(fs.readFileSync(state, 'utf8'));
  finish(timing);
  if (!['prepare', 'workload'].every(phase => Object.hasOwn(timing.phases, phase))
    || Object.values(timing.phases).some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('Missing CI timing boundary');
  }
  publish(timing);
} else if (!env.STATE_timing) {
  const phase = env.INPUT_PHASE;
  const prepare = phase === 'prepare';
  const timing = prepare ? { phases: {}, cache: 'NOT_RUN' } : JSON.parse(fs.readFileSync(state, 'utf8'));
  if (!prepare) finish(timing);
  if (!phase || Object.hasOwn(timing.phases, phase)
    || (phase === 'reporting') !== Object.hasOwn(timing.phases, 'workload')) {
    throw new Error('Duplicate or out-of-order CI timing phase');
  }
  if (['hit', 'miss'].includes(env['INPUT_NPM-CACHE'])) timing.cache = env['INPUT_NPM-CACHE'];
  fs.writeFileSync(state, JSON.stringify({ ...timing, phase, started: now }), { flag: prepare ? 'wx' : 'w' });
  fs.appendFileSync(env.GITHUB_STATE, `timing=${prepare ? 'publish' : 'ignore'}\n`);
}
