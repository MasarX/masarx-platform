'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

const repository = 'MasarX/masarx-platform';
const workflow = '.github/workflows/api-ingress-artifact.yml';
const ref = 'refs/heads/main';
const root = 'tooling/apps/api-ingress-worker';
const entry = 'src/index.mjs';
const names = ['api-ingress.mjs', 'api-ingress.json'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function requireEvidence(ok, message) {
  if (!ok) throw new Error(message);
}

function id(value) {
  requireEvidence(typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
    && Number.isSafeInteger(Number(value)), 'Invalid evidence ID');
  return Number(value);
}

function checkRun(env, listing) {
  const sha = env.GITHUB_SHA;
  requireEvidence(env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === 'push'
    && env.GITHUB_REF === ref && env.GITHUB_REF_PROTECTED === 'true'
    && env.GITHUB_RUN_ATTEMPT === '1' && env.RUNNER_ENVIRONMENT === 'github-hosted'
    && env.GITHUB_WORKFLOW_REF === repository + '/' + workflow + '@' + ref
    && env.GITHUB_WORKFLOW_SHA === sha && /^[0-9a-f]{40}$/.test(sha), 'Unexpected producer context');
  const repoId = id(env.GITHUB_REPOSITORY_ID);
  const runId = id(env.GITHUB_RUN_ID);
  requireEvidence(listing?.total_count === 1 && Array.isArray(listing.workflow_runs)
    && listing.workflow_runs.length === 1, 'Expected exactly one ingress producer for this commit');
  const [run] = listing.workflow_runs;
  requireEvidence(run?.id === runId && run.run_attempt === 1 && run.head_sha === sha
    && run.head_branch === 'main' && run.event === 'push' && run.path === workflow
    && run.status === 'in_progress' && run.conclusion === null
    && [run.repository, run.head_repository].every(repo =>
      repo?.id === repoId && repo.full_name === repository && repo.fork === false),
  'Unexpected producer run or source repository');
}

function checkModule(bytes) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // Conservative by design, including comments. Any new module syntax needs a packaging decision.
  requireEvidence(source.trim() && /\bexport\s+default\b/.test(source)
    && !/\bimport\b|\brequire\b|\bexport\b(?!\s+(?:default|const)\b)/.test(source),
  'Expected a self-contained ingress module');
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: bytes, stdio: 'pipe' });
}

function gitSource(sha) {
  requireEvidence(/^[0-9a-f]{40}$/.test(sha), 'Invalid Git commit');
  const git = (...args) => execFileSync('git', args);
  requireEvidence(git('rev-parse', 'HEAD').toString().trim() === sha, 'Checkout SHA mismatch');
  const blob = path => git('cat-file', 'blob', sha + ':' + root + '/' + path);
  const main = execFileSync('python3', ['-I', '-c',
    'import sys,tomllib; print(tomllib.load(sys.stdin.buffer)["main"],end="")'],
  { input: blob('wrangler.toml'), encoding: 'utf8' });
  requireEvidence(main === entry, 'Ingress entry point changed');
  const bytes = blob(entry);
  checkModule(bytes);
  return bytes;
}

function manifestBytes(env, worker, artifactId) {
  id(artifactId);
  return Buffer.from(JSON.stringify({
    version: 1, repository, repositoryId: env.GITHUB_REPOSITORY_ID, workflow, ref, sha: env.GITHUB_SHA,
    run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, runner: env.RUNNER_ENVIRONMENT,
    source: root + '/' + entry, artifactId, name: names[0], size: worker.length, sha256: digest(worker),
  }) + '\n');
}

function verifyFiles(env, source, { ids, files, listing }) {
  const parts = ids.split(',');
  requireEvidence(parts.length === 2 && id(parts[0]) !== id(parts[1])
    && listing?.total_count === 2 && Array.isArray(listing.artifacts)
    && listing.artifacts.length === 2, 'Expected two distinct ingress artifacts');
  requireEvidence(source.equals(files[0]), 'Worker bytes differ from Git');
  requireEvidence(manifestBytes(env, source, parts[0]).equals(files[1]), 'Ingress manifest mismatch');
  return names.map((name, i) => {
    const item = listing.artifacts.find(row => row?.id === id(parts[i]));
    const sha256 = digest(files[i]);
    requireEvidence(item?.name === name && item.expired === false
      && item.size_in_bytes === files[i].length && item.digest === 'sha256:' + sha256,
    'Invalid artifact evidence for ' + name);
    return { name: parts[i] + '/' + name, digest: { sha256 } };
  });
}

function verifyProof(env, subjects, results) {
  requireEvidence(Array.isArray(results) && results.length === 1, 'Expected a unique verified attestation');
  const result = results[0]?.verificationResult;
  const statement = result?.statement;
  const definition = statement?.predicate?.buildDefinition;
  const details = statement?.predicate?.runDetails;
  const github = definition?.internalParameters?.github;
  const url = env.GITHUB_SERVER_URL + '/' + repository;
  requireEvidence(result?.signature?.certificate?.runnerEnvironment === 'github-hosted'
    && statement?._type === 'https://in-toto.io/Statement/v1'
    && statement.predicateType === 'https://slsa.dev/provenance/v1'
    && isDeepStrictEqual(statement.subject, subjects)
    && definition?.buildType === 'https://actions.github.io/buildtypes/workflow/v1'
    && isDeepStrictEqual(definition.externalParameters?.workflow, { repository: url, path: workflow, ref })
    && github?.repository_id === env.GITHUB_REPOSITORY_ID && github.event_name === 'push'
    && github.runner_environment === 'github-hosted'
    && isDeepStrictEqual(definition.resolvedDependencies, [
      { uri: 'git+' + url + '@' + ref, digest: { gitCommit: env.GITHUB_SHA } },
    ])
    && details?.builder?.id === url + '/' + workflow + '@' + ref
    && details.metadata?.invocationId === url + '/actions/runs/' + env.GITHUB_RUN_ID + '/attempts/1',
  'Ingress provenance does not match the producer or subjects');
}

function gh(...args) {
  try {
    return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30000, stdio: 'pipe' }));
  } catch {
    throw new Error('Unavailable or malformed GitHub ' + args[0] + ' evidence');
  }
}

function verifyAttestation(env, subjects, read = gh) {
  // Query by the run-specific manifest, since Worker bytes may be identical across many commits.
  // verifyProof accepts only GitHub-hosted runners in both the certificate and the provenance.
  const verified = read('attestation', 'verify', 'release/' + names[1], '--repo', repository,
    '--signer-workflow', repository + '/' + workflow, '--signer-digest', env.GITHUB_SHA,
    '--source-digest', env.GITHUB_SHA, '--source-ref', ref, '--format', 'json');
  verifyProof(env, subjects, verified);
}

function main(mode, env) {
  const path = name => 'release/' + name;
  const sha = env.GITHUB_SHA;
  const api = 'repos/' + repository + '/actions/';
  const output = text => appendFileSync(env.GITHUB_OUTPUT, text + '\n');
  const source = gitSource(sha);
  if (mode === 'manifest') {
    requireEvidence(env.WORKER_DIGEST === digest(source), 'Worker upload failed or digest changed');
    writeFileSync(path(names[1]), manifestBytes(env, source, env.WORKER_ID), { flag: 'wx' });
    return;
  }

  // Limit by exact SHA, then reject any second result or incomplete count instead of picking a winner.
  checkRun(env, gh('api', api + 'workflows/' + workflow.split('/').at(-1)
    + '/runs?event=push&head_sha=' + sha + '&per_page=2'));
  if (mode === 'produce') {
    mkdirSync('release');
    writeFileSync(path(names[0]), source, { flag: 'wx' });
    return;
  }

  const ids = mode === 'seal' ? env.WORKER_ID + ',' + env.MANIFEST_ID : env.ARTIFACT_IDS;
  const files = names.map(name => readFileSync(path(name)));
  const listing = gh('api', api + 'runs/' + env.GITHUB_RUN_ID + '/artifacts?per_page=3');
  const subjects = verifyFiles(env, source, { ids, files, listing });
  if (mode === 'seal') {
    requireEvidence(env.WORKER_DIGEST === digest(files[0]) && env.MANIFEST_DIGEST === digest(files[1]),
      'Upload digests do not match local files');
    output('ids=' + ids);
    output('checksums<<END\n' + subjects.map(s => s.digest.sha256 + '  ' + s.name).join('\n') + '\nEND');
    return;
  }

  requireEvidence(mode === 'verify', 'Invalid ingress artifact operation');
  verifyAttestation(env, subjects);
  appendFileSync(env.GITHUB_STEP_SUMMARY, 'Verified ingress at ' + sha + ', run ' + env.GITHUB_RUN_ID
    + ' attempt 1\n\n' + subjects.map(s => s.name + ' sha256:' + s.digest.sha256).join('\n\n') + '\n');
}

if (require.main === module) main(process.argv[2], process.env);
module.exports = { checkModule, checkRun, gitSource, manifestBytes, verifyAttestation, verifyFiles, verifyProof };
