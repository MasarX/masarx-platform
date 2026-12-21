'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const test = globalThis.test || require('node:test').test;

const workflow = '.github/workflows/api-ingress-artifact.yml';
const repository = 'MasarX/masarx-platform';
const ref = 'refs/heads/main';
const sha = 'a'.repeat(40);
const origin = 'https://github.com';
const url = origin + '/' + repository;
const source = Buffer.from('export default { fetch() {} };\r\n');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const load = () => require('../../../scripts/deploy/api-ingress-artifact.cjs');
// Bare bash on Windows can start WSL, so use Git Bash there.
const bash = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';

test('only the isolated signing job on the first protected main push attempt can attest', () => {
  const body = readFileSync(resolve(__dirname, '../../..', workflow), 'utf8');
  const { on, permissions, jobs } = parse(body);
  assert.deepEqual(on, { push: { branches: ['main'] } });
  assert.deepEqual(permissions, {});
  assert.deepEqual(Object.keys(jobs), ['produce', 'sign', 'verify']);
  assert.doesNotMatch(body, /\b(?:environment:|secrets\b|vars\.|deployments:|packages:|overwrite:)/);
  for (const job of Object.values(jobs)) {
    assert.equal(job['runs-on'], 'ubuntu-24.04');
    assert.equal(job.if, jobs.produce.if);
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /^actions\/[\w-]+@[a-f0-9]{40}$/);
      if (step.uses?.startsWith('actions/checkout@')) {
        assert.equal(step.with.ref, '${{ github.sha }}');
        assert.equal(step.with['persist-credentials'], false);
      }
    }
  }
  assert.equal(jobs.produce.if.split(/\s*&&\s*/).join(' && '), [
    "github.repository == 'MasarX/masarx-platform'", 'github.event.repository.fork == false',
    "github.ref == 'refs/heads/main'", 'github.ref_protected', '!github.event.deleted',
    'github.event.after == github.sha', 'github.workflow_sha == github.sha',
  ].join(' && '));
  assert.deepEqual(jobs.produce.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(jobs.sign.permissions, { 'id-token': 'write', attestations: 'write' });
  assert.deepEqual(jobs.verify.permissions, { contents: 'read', actions: 'read', attestations: 'read' });
  assert.equal(jobs.sign.needs, 'produce');
  assert.deepEqual(jobs.verify.needs, ['produce', 'sign']);
  assert.equal(jobs.sign.steps.length, 3);
  assert.match(jobs.sign.steps[2].uses, /^actions\/attest-build-provenance@/);
  assert.deepEqual(jobs.sign.steps[2].with, { 'subject-checksums': 'SHA256SUMS' });
  const uploads = jobs.produce.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.deepEqual(uploads.map(step => step.id), ['worker', 'manifest']);
  for (const step of uploads) {
    assert.equal(step.with.archive, false);
    assert.equal(step.with['if-no-files-found'], 'error');
    assert.equal(step.with['include-hidden-files'], false);
    assert.equal(step.with['retention-days'] * 24,
      require('../../../config/ci/actions-artifact-retention-policy.json').default_retention_hours);
    assert.match(body, new RegExp('steps\\.' + step.id + "\\.outcome == 'success'"));
  }
  const download = jobs.verify.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with['artifact-ids'], '${{ needs.produce.outputs.ids }}');
  assert.equal(download.with['skip-decompress'], true);
  assert.equal(download.with['digest-mismatch'], 'error');
  assert.match(jobs.verify.steps.at(-1).run, /api-ingress-artifact\.cjs verify/);
});

test('every job refuses a later attempt in its first step, including a rerun of that job alone', () => {
  const { spawnSync } = require('node:child_process');
  const { isDeepStrictEqual } = require('node:util');
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../..', workflow), 'utf8'));
  const guard = {
    name: 'Refuse any attempt after the first',
    env: { ATTEMPT: '${{ github.run_attempt }}' },
    shell: 'bash',
    run: 'test "$ATTEMPT" = 1',
  };
  // Run a parsed guard as GitHub runs a bash step.
  const passes = (script, attempt) => {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      env: { ATTEMPT: attempt }, timeout: 3000,
    });
    assert.ifError(result.error);
    return result.status === 0;
  };
  assert.deepEqual(Object.keys(jobs), ['produce', 'sign', 'verify']);
  for (const [name, job] of Object.entries(jobs)) {
    // A job condition on the attempt would skip a rerun of this job and report it as passing.
    assert.doesNotMatch(String(job.if), /run_attempt/, name);
    // The guard precedes checkout, uploads, token use, signing, downloads and verification.
    const [first] = job.steps;
    assert.deepEqual(first, guard, name);
    assert.equal(job.steps.filter(step => isDeepStrictEqual(step, guard)).length, 1, name);
    // A full or single-job rerun of this job reaches this step with a later attempt.
    assert.equal(passes(first.run, '1'), true, name);
    for (const later of ['2', '3', '10', '', '01', '1 ', ' 1']) {
      assert.equal(passes(first.run, later), false, name + ' attempt ' + JSON.stringify(later));
    }
  }
});

test('a changed module with a matching replacement manifest and checksums is not the Git blob', () => {
  const { verifyFiles } = load();
  const fixture = evidence(Buffer.from(source.toString().replace('\r\n', '\n')));
  assert.throws(() => verifyFiles(context(), source, fixture), /Worker bytes/);
});

function context() {
  return {
    GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: '42', GITHUB_REF: ref, GITHUB_SHA: sha,
    GITHUB_RUN_ID: '71', GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: origin,
    GITHUB_EVENT_NAME: 'push', GITHUB_REF_PROTECTED: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_WORKFLOW_REF: repository + '/' + workflow + '@' + ref, GITHUB_WORKFLOW_SHA: sha,
  };
}

function runs() {
  const repo = { id: 42, full_name: repository, fork: false };
  return { total_count: 1, workflow_runs: [{
    id: 71, run_attempt: 1, event: 'push', path: workflow, head_sha: sha, head_branch: 'main',
    repository: repo, head_repository: { ...repo }, status: 'in_progress', conclusion: null,
  }] };
}

function evidence(worker = source) {
  const manifest = load().manifestBytes(context(), worker, '83');
  const files = [worker, manifest];
  const artifacts = files.map((bytes, index) => ({
    name: ['api-ingress.mjs', 'api-ingress.json'][index], id: 83 + index,
    size_in_bytes: bytes.length, digest: 'sha256:' + hash(bytes), expired: false,
  }));
  return { files, ids: '83,84', listing: { total_count: 2, artifacts } };
}

function proof() {
  const { files } = evidence();
  return [{ verificationResult: {
    signature: { certificate: { runnerEnvironment: 'github-hosted' } },
    statement: {
      _type: 'https://in-toto.io/Statement/v1', predicateType: 'https://slsa.dev/provenance/v1',
      subject: files.map((bytes, i) => ({
        name: ['83/api-ingress.mjs', '84/api-ingress.json'][i], digest: { sha256: hash(bytes) },
      })),
      predicate: {
        buildDefinition: {
          buildType: 'https://actions.github.io/buildtypes/workflow/v1',
          externalParameters: { workflow: { path: workflow, repository: url, ref } },
          internalParameters: { github: {
            repository_id: '42', event_name: 'push', runner_environment: 'github-hosted',
          } },
          resolvedDependencies: [{ uri: 'git+' + url + '@' + ref, digest: { gitCommit: sha } }],
        },
        runDetails: {
          builder: { id: url + '/' + workflow + '@' + ref },
          metadata: { invocationId: url + '/actions/runs/71/attempts/1' },
        },
      },
    },
  } }];
}

test('no forks, replaced workflows, duplicate runs, partial listings or reruns', () => {
  const { checkRun } = load();
  checkRun(context(), runs());
  for (const override of [
    { GITHUB_REPOSITORY: 'fork/project' }, { GITHUB_REPOSITORY_ID: '' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_SHA: 'abc' }, { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_REF: 'refs/tags/main' }, { RUNNER_ENVIRONMENT: 'other' },
    { GITHUB_WORKFLOW_REF: 'another' }, { GITHUB_RUN_ID: '071' },
  ]) assert.throws(() => checkRun({ ...context(), ...override }, runs()));
  for (const mutate of [
    r => r.total_count++, r => r.workflow_runs.push(r.workflow_runs[0]), r => r.workflow_runs.pop(),
    r => r.workflow_runs[0].head_repository.id++, r => r.workflow_runs[0].repository.fork = true,
    r => r.workflow_runs[0].head_repository.full_name = 'another/repo',
    r => r.workflow_runs[0].head_sha = 'b'.repeat(40), r => r.workflow_runs[0].run_attempt++,
    r => r.workflow_runs[0].path = 'untrusted.yml', r => r.workflow_runs[0].event = 'workflow_dispatch',
    r => r.workflow_runs[0].head_branch = 'topic', r => r.workflow_runs[0].id++,
    r => r.workflow_runs[0].conclusion = 'failure',
  ]) {
    const value = runs();
    mutate(value);
    assert.throws(() => checkRun(context(), value));
  }
});

test('exact bytes, canonical manifest and both unique unexpired artifact records are required', () => {
  const { verifyFiles } = load();
  const fixture = evidence();
  const manifest = JSON.parse(fixture.files[1]);
  assert.equal(manifest.sha256, hash(source));
  assert.equal(manifest.size, source.length);
  assert.equal(manifest.artifactId, '83');
  assert.equal(manifest.sha, sha);
  assert.equal(manifest.run, '71');
  assert.equal(manifest.attempt, '1');
  verifyFiles(context(), source, fixture);
  for (const mutate of [
    f => f.files[1] = Buffer.from('{}'), f => f.files[0] = Buffer.alloc(0),
    f => f.listing.total_count++, f => f.listing.artifacts.pop(),
    f => f.listing.artifacts[1] = f.listing.artifacts[0],
    f => f.listing.artifacts[0].digest = 'sha256:' + '0'.repeat(64),
    f => f.listing.artifacts[1].expired = true, f => delete f.listing.artifacts[0].expired,
    f => f.listing.artifacts[0].size_in_bytes++, f => f.listing.artifacts[1].id++,
    f => f.ids = '83,83', f => f.ids = '83,84,85', f => f.ids = '83,084',
  ]) {
    const value = evidence();
    mutate(value);
    assert.throws(() => verifyFiles(context(), source, value));
  }
});

test('allow only a single syntactically valid self-contained module without executing it', () => {
  const { checkModule } = load();
  checkModule(Buffer.from("throw Error('do not execute'); export default {};"));
  for (const prefix of [
    "import './dep.mjs';", "import/* late */('./dep.mjs');", "export * from './dep.mjs';",
    "export\n{ x } from './dep.mjs';", "require('./dep');", 'const invalid = ;',
  ]) assert.throws(() => checkModule(Buffer.concat([Buffer.from(prefix), source])));
  assert.throws(() => checkModule(Buffer.alloc(0)));
});

test('require a single verified statement covering the exact producer, invocation and both subjects', () => {
  const { verifyFiles, verifyProof } = load();
  const subjects = verifyFiles(context(), source, evidence());
  verifyProof(context(), subjects, proof());
  for (const invalid of [null, {}, [], [...proof(), ...proof()], [{}]]) {
    assert.throws(() => verifyProof(context(), subjects, invalid));
  }
  for (const mutate of [
    v => v.signature.certificate.runnerEnvironment = 'other', v => delete v.signature,
    v => v.statement.subject.pop(), v => v.statement.subject[0].name = '89/api-ingress.mjs',
    v => v.statement.subject[1].digest.sha256 = hash(source), v => v.statement.predicateType = 'other',
    v => v.statement.predicate.runDetails.metadata.invocationId += '2',
    v => v.statement.predicate.runDetails.builder.id = 'another',
    v => v.statement.predicate.buildDefinition.externalParameters.workflow.path = 'other',
    v => v.statement.predicate.buildDefinition.externalParameters.workflow.ref = 'refs/heads/topic',
    v => v.statement.predicate.buildDefinition.externalParameters.workflow.repository = 'fork',
    v => v.statement.predicate.buildDefinition.internalParameters.github.repository_id = '43',
    v => v.statement.predicate.buildDefinition.internalParameters.github.event_name = 'workflow_dispatch',
    v => v.statement.predicate.buildDefinition.internalParameters.github.runner_environment = 'other',
    v => v.statement.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = 'b'.repeat(40),
  ]) {
    const result = proof();
    mutate(result[0].verificationResult);
    assert.throws(() => verifyProof(context(), subjects, result));
  }
});

test('a CLI failure, missing evidence or unverified JSON cannot authorize the artifact', () => {
  const { verifyAttestation, verifyFiles } = load();
  const subjects = verifyFiles(context(), source, evidence());
  verifyAttestation(context(), subjects, (...args) => {
    assert.deepEqual(args, [
      'attestation', 'verify', 'release/api-ingress.json', '--repo', repository,
      '--signer-workflow', repository + '/' + workflow, '--signer-digest', sha,
      '--source-digest', sha, '--source-ref', ref, '--format', 'json',
    ]);
    return proof();
  });
  for (const read of [
    () => { throw new Error('Unavailable'); }, () => null, () => '{', () => [{ attestation: proof()[0] }],
  ]) assert.throws(() => verifyAttestation(context(), subjects, read));
});

test('the signing shell accepts only the two exact, ID-qualified digest lines', () => {
  const { mkdtempSync, rmSync, existsSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { spawnSync } = require('node:child_process');
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../..', workflow), 'utf8'));
  const script = jobs.sign.steps.find(step => step.name === 'Accept only the two ID-qualified SHA-256 subjects').run;
  const valid = proof()[0].verificationResult.statement.subject.map(s => s.digest.sha256 + '  ' + s.name).join('\n');
  function sign(subjects, ids = '83,84') {
    const cwd = mkdtempSync(resolve(tmpdir(), 'ingress-sign-'));
    try {
      const result = spawnSync(bash, ['-eo', 'pipefail', '-c', script], {
        cwd, env: { SUBJECTS: subjects, IDS: ids }, timeout: 3000,
      });
      assert.ifError(result.error);
      const file = resolve(cwd, 'SHA256SUMS');
      if (result.status !== 0) {
        assert.equal(existsSync(file), false);
        return false;
      }
      assert.equal(readFileSync(file, 'utf8'), valid + '\n');
      return true;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  assert.equal(sign(valid), true);
  for (const invalid of ['', valid.slice(1), valid + '\n' + valid, valid.replace('83/', '84/'),
    valid.replace('mjs', 'js'), valid.replace('84/', '../')]) assert.equal(sign(invalid), false);
  assert.equal(sign(valid, '83,83'), false);
  assert.equal(sign(valid, '84,83'), false);
});

test('malformed GitHub responses fail closed with the evidence they lack', () => {
  const { checkRun, verifyAttestation, verifyFiles } = load();
  for (const listing of [null, {}, { total_count: 1, workflow_runs: [null] }, { ...runs(), total_count: '1' }]) {
    assert.throws(() => checkRun(context(), listing), /ingress producer|producer run/);
  }
  for (const listing of [null, { total_count: 2, artifacts: [null, null] }, { total_count: 2, artifacts: {} }]) {
    assert.throws(() => verifyFiles(context(), source, { ...evidence(), listing }),
      /two distinct ingress artifacts|Invalid artifact evidence/);
  }
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const subjects = verifyFiles(context(), source, evidence());
  const bin = mkdtempSync(resolve(tmpdir(), 'ingress-gh-'));
  const path = process.env.PATH;
  try {
    process.env.PATH = bin;
    for (const body of ["printf '{'", 'exit 1', 'exit 0', "printf '[]'"]) {
      writeFileSync(resolve(bin, 'gh'), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
      assert.throws(() => verifyAttestation(context(), subjects),
        /Unavailable or malformed GitHub attestation evidence|unique verified attestation/);
    }
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
});
