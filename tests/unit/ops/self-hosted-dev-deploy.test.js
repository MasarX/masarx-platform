const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequest, writeRequest } = require('../../../scripts/deploy/self-hosted-dev.cjs');

const sha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const artifact = `release-bundle-${sha}`;

describe('self-hosted DEV pull-controller handoff', () => {
  test('creates a commit-bound immutable artifact request without host credentials', () => {
    expect(createRequest({ sha, digest, runId: '42', artifact })).toEqual({
      schema: 1, commit: sha, bundle_sha256: digest, run_id: 42,
      artifact_name: artifact, target: 'self-hosted-dev',
    });
  });

  test('writes the request for the controller to pull', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'self-hosted-dev-'));
    const output = path.join(directory, 'request.json');
    try {
      writeRequest({ output, sha, digest, runId: '42', artifact });
      expect(JSON.parse(fs.readFileSync(output, 'utf8')).artifact_name).toBe(artifact);
      expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual(expect.not.objectContaining({ private_key: expect.anything(), host: expect.anything() }));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('rejects unbound or malformed requests', () => {
    expect(() => createRequest({ sha: 'bad', digest, runId: '42', artifact })).toThrow(/SHA/);
    expect(() => createRequest({ sha, digest: 'bad', runId: '42', artifact })).toThrow(/digest/);
    expect(() => createRequest({ sha, digest, runId: '0', artifact })).toThrow(/Run ID/);
  });
});

test('keeps managed DEV and STG deploy policy inputs intact', () => {
  const { surfaces } = require('../../../config/ci/deploy-surfaces.json');
  const database = surfaces.find(({ surface_id }) => surface_id === 'db');
  expect(database.allowed_secret_keys_by_stage.dev).toEqual([...database.allowed_secret_keys, 'DEV_RECOVERY_BINDING']);
  expect(database.allowed_var_keys_by_stage.dev).toEqual([...database.allowed_var_keys, 'DEV_DEPLOY_TARGET']);
  expect(database.allowed_secret_keys_by_stage.stg).toContain('SUPABASE_ACCESS_TOKEN');
  expect(database.allowed_var_keys_by_stage.stg).toContain('DEPLOY_TARGET_ENV');
  expect(database.allowed_var_keys_by_stage.stg).not.toContain('DEV_DEPLOY_TARGET');
});
