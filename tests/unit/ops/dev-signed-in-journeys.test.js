const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { journeyAccounts, sweepEmail, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { readServedSha, run } = require('../../../scripts/ci-hosted/dev-journeys.cjs');

test('DEV journeys require both verified publications and use only the protected sweep secret', () => {
  const readWorkflow = name => parse(readFileSync(resolve(__dirname, '../../../.github/workflows', name), 'utf8'));
  const job = readWorkflow('deploy.yml').jobs['signed-in-journeys'];
  const provision = readWorkflow('dev-sweep-users.yml').jobs.provision;
  expect(provision.steps.find(step => step.run).env.DEV_SWEEP_JOURNEY_PASSWORDS)
    .toBe('${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}');
  expect(job.needs).toEqual(['console', 'portal', 'dev-health', 'api-caller-proof']);
  expect(job.if).toContain("github.repository == 'MasarX/masarx-platform' && github.ref == 'refs/heads/main'");
  expect(job.if).toContain("needs.console.outputs.served_build_marker != '' && needs.portal.outputs.served_build_marker != ''");
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job['continue-on-error']).toBe(true);
  const secretSteps = job.steps.filter(step => JSON.stringify(step).includes('secrets.'));
  expect(secretSteps).toHaveLength(1);
  expect(secretSteps[0].env.DEV_SWEEP_JOURNEY_PASSWORDS).toBe('${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}');
  expect(job.steps.at(-1).if).toContain("steps.journeys.outputs.evidence_ready == 'true'");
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

test('DEV journeys register a mask for each password before checking the deployment', async () => {
  const keys = ['finance_viewer', 'dispatcher', 'sender_user', 'sender_user_other', 'sender_user_empty'];
  const passwords = keys.map(() => randomBytes(32).toString('base64url') + '%0A%25');
  const env = {
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_REPOSITORY: 'MasarX/masarx-platform',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    DEPLOY_ENV: 'dev',
    RUNNER_TEMP: 'unused',
    GITHUB_STEP_SUMMARY: 'unused',
    GITHUB_OUTPUT: 'unused',
    SUPABASE_PROJECT_REF: 'a'.repeat(20),
    DEV_SWEEP_JOURNEY_PASSWORDS: JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, passwords[index]]))),
  };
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
