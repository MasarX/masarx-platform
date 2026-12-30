'use strict';

const { workflowEvents } = require('./hosted-workflow-budget.cjs');

const cap = p95 => Math.max(3, Math.ceil(p95 * 1.5));
const positive = value => Number.isFinite(value) && value > 0;
const validDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
  && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date);

function checkDate(date, today) {
  if (!validDate(date) || date > today || Date.parse(today) - Date.parse(date) > 35 * 86400000) {
    throw new Error('invalid, future or stale measured_at: ' + date);
  }
}

function checkSample(row, inheritedDate, today) {
  checkDate(Object.hasOwn(row, 'measured_at') ? row.measured_at : inheritedDate, today);
  if (!positive(row.p95_minutes)) throw new Error('missing or invalid p95_minutes');
  if (!Object.hasOwn(row, 'legs_p95_minutes')) return row.p95_minutes;
  if (!row.legs_p95_minutes || typeof row.legs_p95_minutes !== 'object' || Array.isArray(row.legs_p95_minutes)) {
    throw new Error('invalid matrix leg p95_minutes');
  }
  const legs = Object.values(row.legs_p95_minutes);
  if (!legs.length || !legs.every(positive)) throw new Error('invalid matrix leg p95_minutes');
  return Math.max(...legs);
}

// Only accept expressions whose complete set of possible results is known.
function limits(job) {
  const value = job['timeout-minutes'];
  if (typeof value === 'number') return [{ minutes: value }];
  if (typeof value !== 'string') throw new Error('missing or unresolvable timeout-minutes');
  const expression = /^\$\{\{\s*(.*?)\s*\}\}$/.exec(value)?.[1] ?? '';
  const matrix = /^matrix\.(\w+)\.(\w+)$/.exec(expression);
  if (matrix) {
    const axis = job.strategy?.matrix?.[matrix[1]];
    if (Array.isArray(axis) && axis.length && !job.strategy.matrix.include
      && axis.every(leg => typeof leg?.name === 'string' && leg.name)) {
      return axis.map(leg => ({ name: leg.name, minutes: leg[matrix[2]] }));
    }
  }
  const choice = /^([\w.]+(?:\s*(?:==|!=)\s*'[^']*')?)\s*&&\s*(\d+)\s*\|\|\s*(\d+)$/.exec(expression)
    ?? /^([\w.]+)\s*\?\s*(\d+)\s*:\s*(\d+)$/.exec(expression);
  if (!choice) throw new Error('missing or unresolvable timeout-minutes');
  return [{ condition: choice[1], minutes: Number(choice[2]) }, { minutes: Number(choice[3]) }];
}

function checkTracking(review, today) {
  const gaps = new Map();
  if (review === undefined) return gaps;
  if (!review || !Array.isArray(review.exceptions) || typeof review.owner !== 'string' || !review.owner.trim()
    || !Number.isSafeInteger(review.issue) || review.issue <= 0 || !validDate(review.expires) || review.expires < today) {
    throw new Error('Invalid or expired timeout review owner, issue or expiry');
  }
  for (const { status, reason, jobs } of review.exceptions) {
    if (!['unsampled', 'shortcut'].includes(status) || typeof reason !== 'string' || !reason.trim()
      || !Array.isArray(jobs) || !jobs.length) throw new Error('Invalid timeout exception status, reason or jobs');
    for (const key of jobs) {
      if (gaps.has(key)) throw new Error('Duplicate timeout exception: ' + key);
      gaps.set(key, status);
    }
  }
  return gaps;
}

function indexSamples(workflows, timings, today) {
  const samples = new Map();
  function add(key, row, date, callerP95) {
    if (samples.has(key)) throw new Error('Duplicate timing job: ' + key);
    samples.set(key, { row, date, callerP95 });
  }
  for (const section of [timings, ...Object.values(timings)]) {
    if (typeof section?.workflow !== 'string') continue;
    const jobs = workflows[section.workflow]?.jobs;
    if (!jobs) throw new Error('Missing workflow: ' + section.workflow);
    for (const [id, row] of Object.entries(section.jobs)) {
      const key = section.workflow + '/' + id;
      const job = jobs[id];
      if (!job) throw new Error('Unknown timing job: ' + key);
      if (job.uses?.startsWith('./')) {
        const called = job.uses.slice(2);
        const targets = Object.keys(workflows[called].jobs);
        const date = row.measured_at ?? section.measured_at;
        const callerP95 = checkSample(row, section.measured_at, today);
        for (const target of targets) {
          const sample = row.called_jobs ? row.called_jobs[target] : targets.length === 1 ? row : undefined;
          if (sample) add(called + '/' + target, sample, date, callerP95);
        }
      } else if (row.status !== 'projected') {
        // A dated follow-up may supersede a historical sample for just this job.
        const source = row.sample === undefined ? section : section[row.sample];
        if (!source?.jobs?.[id]) throw new Error('Missing timing source for ' + key);
        add(key, source.jobs[id], source.measured_at);
      }
    }
  }

  return samples;
}

// The suites that validate main run in both of these lanes. Deploy, release and manual lanes are not CI.
const runsIn = (job, lane) => String(job.if).includes(`needs.admit.outputs.lane == '${lane}'`);

function activeCi(workflow, job) {
  if (job.if === false || job.if === '${{ false }}' || /^github\.event_name == 'workflow_dispatch'(?: && |$)/.test(job.if)) {
    return false;
  }
  if (String(job.if).includes('needs.admit.outputs.lane') && !(runsIn(job, 'train') && runsIn(job, 'nightly'))) return false;
  return workflowEvents(workflow.on ?? {}).some(event =>
    ['pull_request', 'pull_request_target'].includes(event)
    || (event === 'push' && (workflow.on.push?.branches || !workflow.on.push?.tags)));
}

function checkJob(key, workflow, job, sample, gaps, today) {
  const branches = limits(job);
  if (branches.some(({ minutes }) => !Number.isSafeInteger(minutes) || minutes <= 0)) {
    throw new Error('expected finite positive integer timeout-minutes');
  }
  const shortest = Math.min(...branches.map(branch => branch.minutes));
  if (job.steps?.some(step => typeof step['timeout-minutes'] === 'number' && step['timeout-minutes'] >= shortest)) {
    throw new Error('step timeout must be below the job timeout');
  }
  const { row, date, callerP95 } = sample ?? {};
  if (callerP95 && branches.some(({ minutes }) => minutes > cap(callerP95))) {
    throw new Error('timeout-minutes exceeds caller cap ' + cap(callerP95));
  }
  const gap = gaps.get(key);
  if (gap === 'unsampled' && (!row || (row.status === 'unsampled' && row.p95_minutes == null))) {
    if (activeCi(workflow, job)) throw new Error('active CI requires measured p95_minutes');
    gaps.delete(key);
    return;
  }
  if (!row) throw new Error('missing p95_minutes sample');
  const p95 = checkSample(row, date, today);
  if (gap === 'shortcut') {
    gaps.delete(key);
    return;
  }
  for (const { minutes, condition, name } of branches) {
    // Only the explicitly named branch is unsampled. Still enforce the other branch.
    if (condition && gaps.get(key + '#' + condition) === 'unsampled') {
      gaps.delete(key + '#' + condition);
      continue;
    }
    const leg = name === undefined ? p95 : row.legs_p95_minutes?.[name];
    if (!positive(leg)) throw new Error('missing matrix leg p95_minutes: ' + name);
    if (minutes > cap(leg)) {
      throw new Error(`timeout-minutes ${minutes} exceeds cap ${cap(leg)}${name ? ' for ' + name : ''}`);
    }
  }
}

function evaluateTimeouts(workflows, timings, today) {
  if (!validDate(today)) throw new Error('Expected a UTC date');
  checkDate(timings.measured_at, today);
  const gaps = checkTracking(timings.timeout_review, today);
  const tracked = [...gaps.keys()];
  const samples = indexSamples(workflows, timings, today);
  const errors = [];
  let runners = 0;
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (!Object.hasOwn(job, 'runs-on')) continue;
      runners++;
      const key = file + '/' + id;
      try {
        checkJob(key, workflow, job, samples.get(key), gaps, today);
      } catch (error) {
        errors.push(key + ': ' + error.message);
      }
    }
  }
  for (const key of gaps.keys()) errors.push('Unused timeout exception: ' + key);
  return { runners, tracked, errors };
}

module.exports = { cap, checkSample, evaluateTimeouts, limits };
