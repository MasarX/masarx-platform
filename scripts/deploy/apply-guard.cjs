const { appendFileSync, readFileSync } = require('node:fs');

const attemptMarker = 'Record database push attempt';
const completionMarker = 'Record database apply completion';
const legacyDeploy = 'Apply migrations and deploy registered edge functions';
const defaultHistoryDays = '30';
const deploymentBranches = ['main', 'dev'];
const devWorkflow = 'deploy.yml';
const queuedStatuses = ['queued', 'waiting', 'pending', 'requested'];
const activeStatuses = [...queuedStatuses, 'in_progress'];
const shaPattern = /^[0-9a-f]{40}$/;
class HistoryLimitError extends Error {}

async function* pages(get, path, field) {
  for (let page = 1; page <= 10; page++) {
    const result = await get(`${path}&per_page=100&page=${page}`);
    if (result.total_count >= 1000) throw new HistoryLimitError();
    const rows = result[field];
    yield* rows;
    if (rows.length < 100) return;
  }
  throw new HistoryLimitError();
}

async function releaseRefAllowed(get, env, record, tip) {
  const refuse = reason => {
    record('G3: ' + reason);
    return false;
  };
  record('G1: not applicable to tag refs');

  if (!env.GITHUB_REF?.startsWith('refs/tags/')) return refuse('release ref must be a tag');
  const tag = env.GITHUB_REF.slice('refs/tags/'.length);
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.[1-9]\d*$/.test(tag)) {
    return refuse('tag must be a numbered release candidate (vX.Y.Z-rc.N)');
  }
  record('G3: release candidate tag name matched');

  const ref = (await get('/git/ref/tags/' + tag))?.object;
  if (ref?.type !== 'tag' || typeof ref.sha !== 'string' || !shaPattern.test(ref.sha)) {
    return refuse('release candidate tag must be annotated');
  }
  record('G3: release candidate tag is annotated');

  const sha = env.GITHUB_SHA;
  const target = (await get('/git/tags/' + ref.sha))?.object;
  if (typeof sha !== 'string' || !shaPattern.test(sha) || target?.type !== 'commit' || target.sha !== sha) {
    return refuse('release candidate tag must resolve to github.sha');
  }
  record('G3: release candidate tag resolves to github.sha');

  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && !env.EXPECTED_SHA) {
    return refuse('expected_sha is required for a tag dispatch');
  }
  if (env.EXPECTED_SHA && env.EXPECTED_SHA !== sha) return refuse('expected_sha must equal github.sha');
  record(env.EXPECTED_SHA ? 'G3: expected_sha matched github.sha' : 'G3: expected_sha was not supplied');

  const comparison = await get('/compare/' + sha + '...' + tip);
  if (!['identical', 'ahead'].includes(comparison?.status)) return refuse('release commit is not on main');
  record('G3: release commit is on main');
  return true;
}

async function mainTip(get) {
  const tip = (await get('/git/ref/heads/main'))?.object?.sha;
  if (typeof tip !== 'string' || !shaPattern.test(tip)) throw new Error('Invalid main tip');
  return tip;
}

async function* databaseApplies(get, env, run, isTag, { checkName, caller }, latestCompletedAt) {
  const { id, run_attempt: currentAttempt } = run;
  const ownRun = String(id) === env.GITHUB_RUN_ID;
  const attemptLimit = ownRun ? Number(env.GITHUB_RUN_ATTEMPT) - 1 : currentAttempt;
  if (attemptLimit === 0) return;

  const environment = isTag ? 'staging' : 'DEV';
  const { check_suite_id: suite, head_sha: sha } = run;
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(suite) || suite < 1
      || !shaPattern.test(sha ?? '') || !Number.isSafeInteger(currentAttempt)
      || !Number.isSafeInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > currentAttempt) {
    throw new Error(`Invalid ${environment} deploy run identity`);
  }
  const incompleteHistory = `Incomplete ${environment} database check history`;
  const unknownApply = reason => {
    // The last update of a completed run bounds when any of its jobs could have finished.
    const completedAt = Date.parse(run.updated_at);
    if (run.status !== 'completed' || !Number.isFinite(completedAt)) throw new Error(reason);
    return { conclusion: 'incomplete', completedAt, reason };
  };
  const readChecks = async name => {
    const query = `check_name=${encodeURIComponent(name)}&filter=all&per_page=100`;
    const result = await get(`/check-suites/${suite}/check-runs?${query}`);
    if (!Array.isArray(result?.check_runs) || result.total_count !== result.check_runs.length) {
      throw new Error(incompleteHistory);
    }
    for (const check of result.check_runs) {
      if (check?.name !== name || check.app?.slug !== 'github-actions' || check.head_sha !== sha
          || check.check_suite?.id !== suite || !Number.isSafeInteger(check.id) || check.id < 1) {
        throw new Error(`Invalid ${environment} database check identity`);
      }
    }
    return result.check_runs;
  };
  const tier3 = caller === 'promote-dev';
  const referencesWorkflow = file => Array.isArray(run.referenced_workflows)
    && run.referenced_workflows.some(ref => ref?.path?.includes(`/.github/workflows/${file}@`));
  // Both layouts reference the suite. Older runs nested promotion inside it.
  const readDeployChecks = async name => {
    const checks = await readChecks(name);
    if (!checks.length && tier3 && referencesWorkflow('nightly-suite.yml')) return readChecks('tier3 / ' + name);
    return checks;
  };
  const skippedOnEveryAttempt = checks => new Set(checks.map(check => check.id)).size === currentAttempt
    && checks.length === currentAttempt
    && checks.every(check => check.status === 'completed' && check.conclusion === 'skipped');

  // A workflow can fail after a successful database apply. Read the database check across every attempt.
  const checks = await readDeployChecks(checkName);
  if (checks.length === 0) {
    if (activeStatuses.includes(run.status)) return;
    if (run.status === 'completed'
        && ['cancelled', 'skipped', 'startup_failure'].includes(run.conclusion)) return;
    // A gate can skip the reusable deploy job before GitHub creates any of its child checks.
    if (caller && run.status === 'completed') {
      const callers = await readDeployChecks(caller);
      if (skippedOnEveryAttempt(callers)) return;
      // When ref classification fails, GitHub can skip the entire suite before creating promotion checks.
      if (tier3 && callers.length === 0 && skippedOnEveryAttempt(await readChecks('tier3'))) return;
      // Older Nightly runs had no deploy job. Their workflow references positively identify the hosted-only runs.
      if (tier3 && callers.length === 0 && referencesWorkflow('public-ci.yml')
          && run.referenced_workflows.every(ref => typeof ref?.path === 'string'
            && !ref.path.includes('/.github/workflows/deploy.yml@'))) return;
    }
    yield unknownApply(incompleteHistory);
    return;
  }

  for (const check of checks) {
    // This guard holds the database job's concurrency group while other active jobs wait.
    if (run.status !== 'completed' && activeStatuses.includes(check.status)) continue;
    if (check.status !== 'completed' || typeof check.conclusion !== 'string') {
      yield unknownApply(`Unknown ${environment} database check result`);
      continue;
    }
    if (check.conclusion === 'skipped') continue;
    const completedAt = Date.parse(check.completed_at);
    if (!Number.isFinite(completedAt)) {
      yield unknownApply('Invalid database completion time');
      continue;
    }
    if (completedAt < latestCompletedAt) continue;

    const job = await get(`/actions/jobs/${check.id}`);
    if (job?.id !== check.id || job.run_id !== id || job.head_sha !== sha || job.name !== check.name
        || job.status !== check.status || job.conclusion !== check.conclusion
        || Date.parse(job.completed_at) !== completedAt || !Number.isSafeInteger(job.run_attempt)
        || job.run_attempt < 1 || job.run_attempt > currentAttempt) {
      throw new Error(`${environment} database job does not match its check`);
    }
    if (job.run_attempt > attemptLimit) continue;
    // GitHub can timestamp an unassigned job without starting a step.
    const unassigned = [null, 0].includes(job.runner_id) && [null, ''].includes(job.runner_name);
    if (unassigned && Array.isArray(job.steps) && job.steps.every(step => typeof step?.name === 'string'
        && step.started_at == null && ((step.status === 'completed' && step.conclusion === 'skipped')
          || (queuedStatuses.includes(step.status) && step.conclusion === null)))) continue;

    // Missing or malformed step records cannot rule out an apply attempt or confirm that it finished.
    const steps = Array.isArray(job.steps) && job.steps.length && job.steps.every(step =>
      typeof step?.name === 'string' && typeof step.conclusion === 'string') ? job.steps : undefined;
    const marker = steps?.find(step => step.name === attemptMarker);
    const completion = steps?.find(step => step.name === completionMarker);
    const legacy = steps?.find(step => step.name === legacyDeploy);
    // Cancellation can prevent the marker from running after the combined step starts.
    const attempted = !steps || ['success', 'cancelled', 'timed_out'].includes(legacy?.conclusion)
      || marker?.conclusion === 'success' || (!marker && legacy?.conclusion === 'failure');
    const completed = completion?.conclusion === 'success';
    if (!attempted && !completed) continue;

    // Older runs with identified apply steps have only the combined job conclusion as evidence.
    const incomplete = completion || !steps;
    const conclusion = completed ? 'success' : (incomplete ? 'incomplete' : job.conclusion);
    yield { conclusion, completedAt };
  }
}

async function mainCommitAllowed(get, expected, tip, record, label) {
  if (typeof expected !== 'string' || !shaPattern.test(expected)) {
    record(`G3: ${label} expected_sha must be a 40-character commit SHA`);
    return false;
  }
  const comparison = await get('/compare/' + expected + '...' + tip);
  if (!['identical', 'ahead'].includes(comparison?.status)) {
    record(`G3: ${label} expected_sha is not on main`);
    return false;
  }
  record(`G3: ${label} commit is on main`);
  return true;
}

async function evaluate(get, env, record) {
  const workflowRef = env.GITHUB_WORKFLOW_REF;
  const workflowFile = workflowRef
    ? /^[^/]+\/[^/]+\/\.github\/workflows\/([^/@]+\.ya?ml)@refs\/.+$/.exec(workflowRef)?.[1]
    : devWorkflow;
  if (!workflowFile) throw new Error('Invalid GITHUB_WORKFLOW_REF');
  const workflow = '/actions/workflows/' + encodeURIComponent(workflowFile) + '/runs';
  const releaseCandidateTag = env.GITHUB_REF?.startsWith('refs/tags/');
  const continuousStaging = env.DEPLOY_ENV === 'stg' && env.DEPLOY_CONTINUOUS_STG === 'true' && env.GITHUB_REF === 'refs/heads/main';
  const manualMainStaging = env.DEPLOY_ENV === 'stg' && env.DEPLOY_CONTINUOUS_STG !== 'true'
    && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    && env.GITHUB_REF === 'refs/heads/main';
  const stagingDeploy = releaseCandidateTag || continuousStaging || manualMainStaging;

  const tip = await mainTip(get);
  const maxHistoryDays = 400;
  const historyDays = env.DB_APPLY_HISTORY_DAYS || defaultHistoryDays;
  // GitHub returns no runs for a created= range starting before 1970, which would read as "no previous apply".
  if (!/^[1-9]\d*$/.test(historyDays) || Number(historyDays) > maxHistoryDays) {
    throw new Error(`DB_APPLY_HISTORY_DAYS must be a positive whole number of days, at most ${maxHistoryDays}`);
  }

  if (!stagingDeploy && env.GITHUB_EVENT_NAME === 'push') {
    let replacement;
    if (env.GITHUB_SHA !== tip) {
      for await (const run of pages(get, `${workflow}?branch=main&event=push&head_sha=${tip}`, 'workflow_runs')) {
        if (run.run_number > Number(env.RUN_NUMBER) && (!replacement || run.run_number > replacement.run_number)) {
          replacement = run;
        }
      }
    }
    if (replacement) {
      const { id, status, conclusion } = replacement;
      if (status === 'completed' && !['success', 'failure'].includes(conclusion)) {
        record(`G1: superseding run ${id} for ${tip} was ${conclusion}; dispatch expected_sha=${tip}`);
        return 'refused';
      }
      record(`G1: superseded by ${tip}`);
      return 'superseded';
    }
    record('G1: no superseding push');
    record('G3: not applicable to push');
  } else if (!stagingDeploy && workflowFile === 'main.yml') {
    record('G1: promotion runs after main verification');
    if (!(await mainCommitAllowed(get, env.EXPECTED_SHA, tip, record, 'main train'))) return 'refused';
  } else if (!stagingDeploy) {
    record(workflowFile === 'nightly.yml' ? 'G1: promotion runs after Tier 3 checks' : 'G1: not applicable to dispatch');
    if (env.EXPECTED_SHA !== tip || env.GITHUB_SHA !== tip) {
      record('G3: expected_sha must equal both the main tip and github.sha');
      return 'refused';
    }
    record(workflowFile === 'nightly.yml' ? 'G3: Tier 3 SHA matched' : 'G3: dispatch SHA matched');
  }

  const now = Date.now();
  const historyStart = new Date(now - Number(historyDays) * 24 * 60 * 60 * 1000);
  if (releaseCandidateTag && !(await releaseRefAllowed(get, env, record, tip))) return 'refused';
  if (continuousStaging) {
    record('G1: continuous staging runs after DEV promotion');
    if (!(await mainCommitAllowed(get, env.EXPECTED_SHA, tip, record, 'continuous staging'))) return 'refused';
  }
  if (manualMainStaging) {
    record('G1: not applicable to manual staging dispatch');
    if (!(await mainCommitAllowed(get, env.EXPECTED_SHA, tip, record, 'manual staging'))) return 'refused';
  }
  const isoSecond = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const created = encodeURIComponent(`${isoSecond(historyStart)}..${isoSecond(new Date(now))}`);
  let latest;
  const histories = [{ workflow, branches: stagingDeploy ? [''] : deploymentBranches,
    checkName: (releaseCandidateTag || manualMainStaging) ? 'deploy / database' : continuousStaging ? 'promote-stg / database' : 'database',
    caller: (releaseCandidateTag || manualMainStaging) ? 'deploy' : continuousStaging ? 'promote-stg' : undefined }];
  if (!stagingDeploy && workflowFile === 'nightly.yml') {
    histories[0].branches = ['main'];
    histories[0].checkName = 'promote-dev / database';
    histories[0].caller = 'promote-dev';
    histories.push({ workflow: '/actions/workflows/deploy.yml/runs', branches: deploymentBranches, checkName: 'database' });
  } else if (!stagingDeploy && workflowFile === 'main.yml') {
    histories[0].branches = ['main'];
    histories[0].checkName = 'promote-dev / database';
    histories[0].caller = 'promote-dev';
    histories.push({ workflow: '/actions/workflows/nightly.yml/runs', branches: ['main'], checkName: 'promote-dev / database', caller: 'promote-dev' });
    histories.push({ workflow: '/actions/workflows/deploy.yml/runs', branches: deploymentBranches, checkName: 'database' });
  } else if (continuousStaging) {
    histories[0].branches = ['main'];
    histories.push({ workflow: '/actions/workflows/deploy-stg.yml/runs', branches: [''], checkName: 'deploy / database', caller: 'deploy' });
  } else if (manualMainStaging) {
    histories.push({ workflow: '/actions/workflows/main.yml/runs', branches: ['main'], checkName: 'promote-stg / database', caller: 'promote-stg' });
  }
  for (const history of histories) {
    for (const branch of history.branches) {
      const branchFilter = branch ? 'branch=' + branch + '&' : '';
      for await (const run of pages(get, `${history.workflow}?${branchFilter}created=${created}`, 'workflow_runs')) {
        // A completed run cannot contain a job that finished after the run was updated.
        if (latest && run.status === 'completed' && Date.parse(run.updated_at) < latest.completedAt) continue;
        for await (const apply of databaseApplies(get, env, run, stagingDeploy, history, latest?.completedAt)) {
          const { conclusion, completedAt } = apply;
          if (!latest || completedAt > latest.completedAt ||
              (completedAt === latest.completedAt && conclusion !== 'success')) {
            latest = { id: run.id, ...apply };
          }
        }
      }
    }
  }
  if (!latest) {
    record('G2: no previous apply found');
  } else if (latest.conclusion === 'success') {
    record(`G2: previous apply at run ${latest.id} concluded success`);
  } else {
    if (latest.reason) record(`G2: ${latest.reason} at run ${latest.id}`);
    const rearmed = stagingDeploy ? env.DB_REARMED_AT : env.DEV_DB_REARMED_AT;
    const rearmedAt = Date.parse(rearmed);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(rearmed ?? '') ||
        !(rearmedAt > latest.completedAt && rearmedAt <= now)) {
      record(`G2: previous apply failed at run ${latest.id}; re-arm required`);
      return 'refused';
    }
    record(`G2: re-armed after run ${latest.id}`);
  }
  return 'allow';
}

function databaseHeader(env, section) {
  return '## ' + (env.DEPLOY_ENV || 'dev').toUpperCase() + ' database ' + section;
}

function summarize(log, status, elapsed, env) {
  if (status === 'preapply-failed') {
    return [
      databaseHeader(env, 'apply'), '',
      `- SHA: ${env.GITHUB_SHA}`,
      `- Pre-apply failed after ${elapsed}s before the migration push started.`,
      '',
    ].join('\n');
  }
  const applied = new Set();
  let pending;
  let failed = false;
  let retries = 0;
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('::warning::Supabase db push failed with SQLSTATE ')) {
      if (line.startsWith('::warning::Supabase db push failed with SQLSTATE 40P01 ')) retries++;
      pending = undefined;
      failed = false;
      continue;
    }
    if (failed) continue;
    if (line.startsWith('ERROR: ')) {
      pending = undefined;
      failed = true;
      continue;
    }
    const match = /^Applying migration (\d+_[a-z0-9_.-]+\.sql)\.\.\.$/i.exec(line);
    if (match) {
      if (pending) applied.add(pending);
      pending = match[1];
    }
  }
  if (status === '0' && pending) applied.add(pending);
  const names = [...applied];
  const redact = name => {
    if (!name) return 'None';
    const privateValues = [env.SUPABASE_PROJECT_REF, env.SUPABASE_ACCESS_TOKEN, env.SUPABASE_DB_PASSWORD, env.SUPABASE_JWT_SECRET];
    return privateValues.some(value => value && name.includes(value)) ? 'Redacted' : `\`${name}\``;
  };
  return [
    databaseHeader(env, 'apply'), '',
    `- SHA: ${env.GITHUB_SHA}`,
    `- Migration push duration: ${elapsed}s`,
    `- Migrations applied: ${names.length}${status === '0' ? '' : ' (confirmed from CLI progress; push failed)'}`,
    `- First migration: ${redact(names[0])}`,
    `- Last migration: ${redact(names.at(-1))}`,
    `- 40P01 retries: ${retries}`,
    '',
  ].join('\n');
}

async function guard(env, fetchRequest = fetch, releaseRefOnly = false) {
  const get = async path => {
    const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${path}`;
    const endpoint = path.split('?')[0];
    let response;
    try {
      response = await fetchRequest(url, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return await response.json();
    } catch (error) {
      if (response?.ok && error?.name === 'SyntaxError') throw new Error(`invalid JSON from ${endpoint}`);
      const reason = error?.cause?.code || error?.message || 'unknown error';
      throw new Error(`GitHub API read failed for ${endpoint}: ${reason}`);
    }
    throw new Error(`GitHub API returned HTTP ${response.status} for ${endpoint}`);
  };
  let rearmed = false;
  const record = decision => {
    if (decision.startsWith('G2: re-armed after ')) rearmed = true;
    appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${decision}\n`);
    console.log(decision);
  };
  appendFileSync(env.GITHUB_STEP_SUMMARY, databaseHeader(env, 'guard') + '\n\n');
  try {
    if (releaseRefOnly) return await releaseRefAllowed(get, env, record, await mainTip(get)) ? 0 : 1;
    const result = await evaluate(get, env, record);
    if (result === 'refused') return 1;
    appendFileSync(env.GITHUB_OUTPUT, `superseded=${result === 'superseded'}\n`);
    if (rearmed) appendFileSync(env.GITHUB_OUTPUT, 'rearmed=true\n');
    return 0;
  } catch (error) {
    const detail = error instanceof HistoryLimitError ? 'history scan limit reached' : error?.message || 'unknown error';
    const redacted = env.GH_TOKEN ? detail.replaceAll(env.GH_TOKEN, '[redacted]') : detail;
    const message = `Guard could not verify GitHub deployment state: ${redacted.replace(/[\r\n]+/g, ' ')}`;
    appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
    console.error(`::error::${message.replaceAll('%', '%25')}`);
    return 1;
  }
}

if (require.main === module) {
  const [mode, log, status, elapsed] = process.argv.slice(2);
  if (mode === 'summarize') {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summarize(readFileSync(log, 'utf8'), status, elapsed, process.env));
  } else {
    guard(process.env, fetch, mode === 'release-ref').then(status => { process.exitCode = status; });
  }
}

module.exports = { evaluate, guard, summarize };
