jest.mock('node:child_process', () => ({ spawnSync: jest.fn() }));

const { spawnSync } = require('node:child_process');
const { spawnSync: spawnActual } = jest.requireActual('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { isDevDispatcherWorkflow, journeyAccounts, sweepEmail, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { readServedSha, run, main, runPublishedJourneys } = require('../../../scripts/ci-hosted/dev-journeys.cjs');

test('DEV journeys require both verified publications and use only the protected sweep secret', () => {
  const readWorkflow = name => parse(readFileSync(resolve(__dirname, '../../../.github/workflows', name), 'utf8'));
  const job = readWorkflow('main.yml').jobs['signed-in-journeys'];
  const provision = readWorkflow('scheduled-security-health.yml').jobs['dev-sweep-users'];
  expect(provision.steps.find(step => step.run).env.DEV_SWEEP_JOURNEY_PASSWORDS)
    .toBe('${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}');
  expect(job.needs).toEqual(['admit', 'select-dev-target', 'console', 'portal', 'dev-health', 'api-caller-proof']);
  expect(job.if).toContain("needs.admit.outputs.lane == 'train' && !cancelled() && github.repository == 'MasarX/masarx-platform'");
  expect(job.if).toContain("needs.console.outputs.served_build_marker != '' && needs.portal.outputs.served_build_marker != ''");
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job['continue-on-error']).toBeUndefined();
  expect(isDevDispatcherWorkflow({
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/main.yml@refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: 'a'.repeat(40),
    DEPLOY_ENV: 'dev',
  })).toBe(true);
  const secretSteps = job.steps.filter(step => JSON.stringify(step).includes('secrets.'));
  expect(secretSteps).toHaveLength(1);
  expect(secretSteps[0].env.DEV_SWEEP_JOURNEY_PASSWORDS).toBe('${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}');
  expect(job.steps.at(-2).if).toContain("steps.journeys.outputs.evidence_ready == 'true'");
});

test('DEV journey accounts retain the original identities and bind two populated senders and one empty sender', () => {
  const projectRef = 'a'.repeat(20);
  const keys = ['finance_viewer', 'dispatcher', 'sender_user', 'sender_user_other', 'sender_user_empty'];
  const passwords = Object.fromEntries(keys.map(key => [key, randomBytes(32).toString('base64url')]));
  const accounts = journeyAccounts(projectRef, JSON.stringify(passwords));
  const { suffix, senderKey, shipmentKey } = sweepFixtureKeys(projectRef);
  expect(accounts.dispatcher).toEqual({ email: sweepEmail('dispatcher', suffix), password: passwords.dispatcher });
  expect(accounts.sender_user.scopeId.replaceAll('-', '')).toBe(senderKey);
  expect(accounts.sender_user.shipment.tracking_number).toBe(shipmentKey.toUpperCase());
  const senders = [accounts.sender_user, accounts.sender_user_other, accounts.sender_user_empty];
  expect(new Set(senders.map(account => account.scopeId)).size).toBe(3);
  expect(senders[1].shipment.tracking_number).not.toBe(senders[0].shipment.tracking_number);
  expect(senders[2]).not.toHaveProperty('shipment');
  expect(() => journeyAccounts(projectRef, JSON.stringify({ ...passwords, sender_user_empty: passwords.sender_user })))
    .toThrow('Invalid DEV sweep journey passwords');
  expect(() => journeyAccounts(projectRef, '{}')).toThrow('Invalid DEV sweep journey passwords');
});

function journeyEnv(passwords) {
  const keys = ['finance_viewer', 'dispatcher', 'sender_user', 'sender_user_other', 'sender_user_empty'];
  return {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/main.yml@refs/heads/main',
    GITHUB_SHA: 'a'.repeat(40),
    DEPLOY_ENV: 'dev',
    RUNNER_TEMP: 'unused',
    GITHUB_STEP_SUMMARY: 'unused',
    GITHUB_OUTPUT: 'unused',
    SUPABASE_PROJECT_REF: 'a'.repeat(20),
    DEV_SWEEP_JOURNEY_PASSWORDS: JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, passwords[index]]))),
  };
}

test('DEV journeys register a mask for each password before checking the deployment', async () => {
  const passwords = Array.from({ length: 5 }, () => randomBytes(32).toString('base64url') + '%0A%25');
  const env = journeyEnv(passwords);
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(run(env)).rejects.toThrow('Invalid DEV web alias configuration');
    expect(log.mock.calls.map(([line]) => line).sort()).toEqual(
      passwords.map(password => '::add-mask::' + password.replaceAll('%', '%25')).sort(),
    );
  } finally {
    log.mockRestore();
  }
});

test.each([
  { scenario: 'an invalid account bundle', stage: 'sweep account setup', missingAccounts: true, browserRuns: false },
  { scenario: 'an initial marker failure', stage: 'initial build verification', failingRequest: 1, browserRuns: false },
  { scenario: 'a browser launch error', stage: 'browser launch', launchError: true, browserRuns: true },
  { scenario: 'a final marker failure', stage: 'final build verification', failingRequest: 3, browserRuns: true },
  { scenario: 'a missing report', stage: 'evidence report', browserRuns: true },
  { scenario: 'failed browser tests with a report', reportReady: true, browserRuns: true },
])('DEV journey CLI handles $scenario safely', async ({
  stage, missingAccounts, failingRequest, launchError, reportReady, browserRuns,
}) => {
  const temp = mkdtempSync(join(tmpdir(), 'dev-journey-test-'));
  const passwords = Array.from({ length: 5 }, () => randomBytes(32).toString('base64url'));
  const env = {
    ...journeyEnv(passwords),
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(temp, 'output'),
    GITHUB_RUN_ID: '41',
    DEV_WEB_ORIGINS: 'https://console-dev.example.test,https://portal-dev.example.test',
    CONSOLE_BUILD_MARKER: '_next/static/dev-build-41-1.txt',
    PORTAL_BUILD_MARKER: '_next/static/dev-build-41-1.txt',
  };
  if (missingAccounts) delete env.DEV_SWEEP_JOURNEY_PASSWORDS;
  let requestCount = 0;
  const request = jest.spyOn(global, 'fetch').mockImplementation(async () => {
    requestCount += 1;
    if (requestCount === failingRequest) throw new Error('synthetic upstream detail');
    return new Response(env.GITHUB_SHA + '\n');
  });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const previousExitCode = process.exitCode;
  const report = join(temp, 'dev-journey-report.json');
  spawnSync.mockImplementation((command, _args, options) => {
    if (launchError) return spawnActual(join(temp, 'missing-browser'), [], options);
    if (reportReady) {
      return spawnActual(command, ['-e', `
        const fs = require('node:fs');
        fs.accessSync(process.env.E2E_SWEEP_CREDENTIALS_FILE);
        fs.writeFileSync(process.argv[1], JSON.stringify({ status: 'failed' }));
        process.exitCode = 1;
      `, report], options);
    }
    return { status: 0 };
  });
  try {
    process.exitCode = 0;
    await main(env);
    expect(error.mock.calls).toEqual(stage ? [['DEV signed-in journeys failed during ' + stage + '.']] : []);
    expect(log.mock.calls.map(([line]) => line).sort()).toEqual(
      missingAccounts ? [] : passwords.map(password => '::add-mask::' + password.replaceAll('%', '%25')).sort(),
    );
    expect(process.exitCode).toBe(1);
    expect(spawnSync).toHaveBeenCalledTimes(browserRuns ? 1 : 0);
    if (browserRuns) {
      const options = spawnSync.mock.calls[0][2];
      expect(options.stdio).toBe('ignore');
      expect(options.env).not.toHaveProperty('DEV_SWEEP_JOURNEY_PASSWORDS');
      expect(request).toHaveBeenCalledTimes(launchError ? 2 : 4);
    }
    if (reportReady) {
      expect(JSON.parse(readFileSync(report, 'utf8'))).toEqual({ status: 'failed' });
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('evidence_ready=true\n');
      expect(readdirSync(temp).sort()).toEqual(['dev-journey-report.json', 'output']);
    } else {
      expect(readdirSync(temp)).toEqual([]);
    }
  } finally {
    process.exitCode = previousExitCode;
    spawnSync.mockReset();
    error.mockRestore();
    log.mockRestore();
    request.mockRestore();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('the shared runner uses the staging preview session for markers before and after the browser', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'stg-journey-test-'));
  const origins = ['https://console.example.test', 'https://portal.example.test'];
  const env = {
    DEPLOY_ENV: 'stg',
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(temp, 'output'),
    GITHUB_RUN_ID: '41',
    GITHUB_SHA: 'a'.repeat(40),
    CONSOLE_BUILD_MARKER: '_next/static/dev-build-41-1.txt',
    PORTAL_BUILD_MARKER: '_next/static/dev-build-41-1.txt',
  };
  const previewStorage = join(temp, 'preview-state.json');
  const markerRequest = jest.fn(async () => new Response(env.GITHUB_SHA + '\n'));
  const fallback = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected direct fetch'));
  spawnSync.mockImplementation((_command, _args, options) => {
    expect(markerRequest).toHaveBeenCalledTimes(2);
    expect(options.env).toMatchObject({
      E2E_PREVIEW_COOKIE_FILE: previewStorage,
      E2E_CONSOLE_SERVED_SHA: env.GITHUB_SHA,
      E2E_PORTAL_SERVED_SHA: env.GITHUB_SHA,
    });
    writeFileSync(join(temp, 'dev-journey-report.json'), '{}');
    return { status: 0 };
  });

  try {
    await expect(runPublishedJourneys(env, origins, {}, { markerRequest, previewStorage })).resolves.toBe(true);
    expect(markerRequest.mock.calls.map(([url]) => url.origin)).toEqual([...origins, ...origins]);
    expect(fallback).not.toHaveBeenCalled();
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('evidence_ready=true\n');
  } finally {
    fallback.mockRestore();
    spawnSync.mockReset();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('DEV journey marker checks use the served commit and reject mismatches without following redirects', async () => {
  const origin = 'https://console-dev.example.test';
  const sha = 'a'.repeat(40);
  const marker = '_next/static/dev-build-41-1.txt';
  const request = jest.fn(async () => new Response(sha + '\n'));
  await expect(readServedSha(origin, marker, '41', sha, request)).resolves.toBe(sha);
  expect(request).toHaveBeenCalledWith(new URL('/' + marker, origin), expect.objectContaining({
    redirect: 'error', cache: 'no-store',
  }));
  await expect(readServedSha(origin, marker, '42', sha, request)).rejects.toThrow('Invalid DEV build binding');
  expect(request).toHaveBeenCalledTimes(1);
  await expect(readServedSha(origin, marker, '41', 'b'.repeat(40), request)).rejects.toThrow('DEV build marker mismatch');
});
