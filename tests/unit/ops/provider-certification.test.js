const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parse } = require('yaml');
const integrationExceptions = require('../../../config/ci/hosted-integration-exceptions.json');
const policy = require('../../../config/ci/provider-certification.json');
const quarantine = require('../../../config/ci/test-suite-quarantine.json');
const { select } = require('../../../scripts/ci-hosted/changes.cjs');
const { passedAssertions, sandboxInput } = require('../../../scripts/ci-hosted/provider-certification.cjs');
const { bindProviderFetch } = require('../../integration/helpers/provider-certification-fetch.cjs');

test('certification uses exactly the selected live suites and excludes PR and queue secrets', () => {
  const workflow = parse(fs.readFileSync('.github/workflows/scheduled-security-health.yml', 'utf8'));
  const job = workflow.jobs['provider-certification'];
  // Only a manual run on main reaches the live providers.
  expect(job.if).toBe("needs.admit.outputs.lane == 'provider-certification' && github.event.repository.fork == false");
  expect(workflow.jobs.admit.steps[0].run).not.toMatch(/schedule:.*lane=provider-certification/);
  expect(job.environment.name).toBe('provider-certification');
  expect(job.strategy['fail-fast']).toBe(false);
  expect(job.strategy.matrix.provider.sort()).toEqual(Object.keys(policy).sort());
  for (const { file } of Object.values(policy)) {
    expect(select([file], 'pull_request').unit).toBe(true);
    expect(select([], 'merge_group').unit).toBe(true);
  }
});

test('the live suites are assigned to provider certification outside suite quarantine', () => {
  const workflow = parse(fs.readFileSync('.github/workflows/scheduled-security-health.yml', 'utf8'));
  const files = Object.values(policy).map(({ file }) => file).sort();
  const exceptions = integrationExceptions.filter(({ runner }) => runner === 'Provider certification');
  expect(exceptions.map(({ file }) => file).sort()).toEqual(files);
  expect(workflow.jobs['provider-certification'].steps).toContainEqual(expect.objectContaining({
    run: 'node scripts/ci-hosted/provider-certification.cjs',
    env: expect.objectContaining({ CERTIFICATION_PROVIDER: '${{ matrix.provider }}' }),
  }));

  const quarantineSelectors = quarantine.flatMap(({ match }) => match);
  for (const file of files) {
    expect(quarantineSelectors.filter(glob => path.posix.matchesGlob(file, glob))).toEqual([]);
  }
});

test('missing sandbox credentials fail closed', () => {
  expect(() => sandboxInput('dialog360', {})).toThrow('CERT_360DIALOG_API_KEY, CERT_360DIALOG_RECIPIENT');
  expect(() => sandboxInput('logestechs', {})).toThrow('CERT_LOGESTECHS_ORIGIN, CERT_LOGESTECHS_COMPANY_ID');
});

test.each([
  ['dialog360', 'CERT_360DIALOG', {
    CERT_360DIALOG_API_KEY: randomUUID(),
    CERT_360DIALOG_RECIPIENT: '+12025550123',
  }],
  ['logestechs', 'CERT_LOGESTECHS', {
    CERT_LOGESTECHS_COMPANY_ID: '999999',
    CERT_LOGESTECHS_USERNAME: 'qa@example.invalid',
    CERT_LOGESTECHS_PASSWORD: randomUUID(),
  }],
])('%s requires an approved HTTPS sandbox origin', (provider, prefix, credentials) => {
  const sandbox = 'https://sandbox.example.invalid';
  const originKey = `${prefix}_ORIGIN`;
  const approvalKey = `${prefix}_APPROVED_ORIGIN`;
  const values = {
    ...credentials,
    [originKey]: sandbox,
    [approvalKey]: sandbox,
  };
  expect(sandboxInput(provider, values)).toMatchObject({ origin: sandbox, metadata: { base_url: sandbox } });
  expect(() => sandboxInput(provider, { ...values, [originKey]: '' })).toThrow(originKey);
  expect(() => sandboxInput(provider, { ...values, [approvalKey]: '' })).toThrow(approvalKey);
  expect(() => sandboxInput(provider, { ...values, [originKey]: 'https://production.example.invalid' }))
    .toThrow('must match the approved sandbox HTTPS origin');
  const insecure = 'http://sandbox.example.invalid';
  expect(() => sandboxInput(provider, { ...values, [originKey]: insecure, [approvalKey]: insecure }))
    .toThrow('must match the approved sandbox HTTPS origin');
});

test('the adapter may post to one sandbox endpoint and cannot follow redirects', async () => {
  const target = 'https://provider.example.invalid/messages';
  const fetch = jest.fn().mockResolvedValue({});
  const post = bindProviderFetch(target, fetch);
  await expect(post(target + '?other=1', { method: 'POST' })).rejects.toThrow('outside the certification sandbox');
  await expect(post(target, { method: 'GET' })).rejects.toThrow('outside the certification sandbox');
  expect(fetch).not.toHaveBeenCalled();
  await post(target, { method: 'POST', redirect: 'follow' });
  expect(fetch).toHaveBeenCalledWith(target, expect.objectContaining({ redirect: 'error', signal: expect.anything() }));
});

test('a missing, skipped or unexpected Jest result cannot certify a provider', () => {
  const file = policy.dialog360.file;
  const start = { name: file, status: 'passed' };
  const report = { success: true, wasInterrupted: false, numTotalTests: 1 };
  const result = (suite, status) => ({ ...report, testResults: [{ ...suite, assertionResults: [{ status }] }] });
  expect(passedAssertions(result(start, 'passed'), file)).toBe(1);
  expect(passedAssertions(result(start, 'pending'), file)).toBe(0);
  expect(passedAssertions(result(start, 'todo'), file)).toBe(0);
  expect(passedAssertions(result({ ...start, name: policy.logestechs.file }, 'passed'), file)).toBe(0);
  expect(passedAssertions({ ...report, testResults: [] }, file)).toBe(0);
});
