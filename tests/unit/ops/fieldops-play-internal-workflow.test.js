const { spawnSync } = require('node:child_process');
const { createHash, generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const { publishInternalDraft, validatePublicDevConfig } = require('../../../scripts/ops/mobile/fieldops-play-internal.cjs');
const android = require('../../../config/ci/fieldops-android.json');

const workflowPath = path.resolve(__dirname, '../../../.github/workflows/fieldops-play-internal.yml');
const workflow = yaml.parse(fs.readFileSync(workflowPath, 'utf8'));
const { 'reject-non-main': rejectNonMain, publish } = workflow.jobs;
const [preflight, checkout] = publish.steps;
const upload = publish.steps.at(-1);
const inputNames = [
  'FIELDOPS_PLAY_DEV_SUPABASE_URL',
  'FIELDOPS_PLAY_DEV_SUPABASE_ANON_KEY',
  'FIELDOPS_PLAY_UPLOAD_KEYSTORE_B64',
  'FIELDOPS_PLAY_UPLOAD_KEYSTORE_PASSWORD',
  'FIELDOPS_PLAY_SERVICE_ACCOUNT_JSON',
];

test('admits only manual main runs and checks out their exact SHA', () => {
  expect(workflow.on).toEqual({ workflow_dispatch: null });
  expect(Object.keys(workflow.jobs)).toEqual(['reject-non-main', 'publish']);
  expect(publish.if).toBe("github.ref == 'refs/heads/main'");
  expect(publish.environment).toBe('play-internal');
  expect(publish.permissions).toEqual({ contents: 'read', actions: 'read', checks: 'read' });
  expect(workflow.permissions).toEqual({});
  expect(checkout.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(android.package_name).toBe('com.masarx.fieldops.ci');
  const build = publish.steps.find(step => step['working-directory'] === 'apps/fieldops');
  expect(build.run).toContain('jq -er .package_name ../../config/ci/fieldops-android.json');
  expect(build.run).toContain(':app:bundleRelease');
  expect(Object.values(build.env).join()).not.toContain('secrets.');
});

test('fails non-main dispatch without opening the publishing environment', () => {
  expect(rejectNonMain.if).toBe("github.ref != 'refs/heads/main'");
  expect(rejectNonMain.environment).toBeUndefined();
  expect(rejectNonMain.permissions).toBeUndefined();
  expect(rejectNonMain.env).toBeUndefined();
  expect(rejectNonMain.steps).toHaveLength(1);
  const [step] = rejectNonMain.steps;
  expect(step.env).toBeUndefined();
  const result = spawnSync('bash', ['-c', step.run], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('::error::Dispatch FieldOps Play internal testing from refs/heads/main.');
});

test('uses semicolon-separated SDK package paths in the shared Android install step', () => {
  const install = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ops/mobile/fieldops-android-ci.sh'), 'utf8');
  const packages = install.match(/^\s*"\$sdkmanager" (.+)$/m)?.[1].match(/"[^"]+"/g);
  expect(packages).toEqual([
    expect.stringMatching(/^"platforms;android-\d+"$/),
    '"build-tools;$ANDROID_BUILD_TOOLS"',
    expect.stringMatching(/^"ndk;[\d.]+"$/),
    expect.stringMatching(/^"cmake;[\d.]+"$/),
  ]);
});

test('fails the first step for each missing input and keeps upload behind that step', () => {
  expect(preflight.id).toBe('config');
  expect(Object.keys(preflight.env)).toEqual(inputNames);
  expect(preflight['continue-on-error']).toBeUndefined();
  expect(upload.if).toBeUndefined();
  const complete = Object.fromEntries(inputNames.map(name => [name, 'synthetic-value']));
  const verify = env => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', preflight.run], {
    env: { ...process.env, ...env }, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  expect(verify(complete).status).toBe(0);
  for (const name of inputNames) {
    const result = verify({ ...complete, [name]: '' });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('environment inputs: ' + name);
    expect(result.stdout).not.toContain('synthetic-value');
  }
});

test('accepts only browser-public Supabase inputs and binds a legacy anon key to the URL', () => {
  const ref = 'abcdefghijklmnopqrst';
  const url = 'https://' + ref + '.supabase.co';
  const jwt = claims => ['header', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'signature'].join('.');
  expect(() => validatePublicDevConfig(url, jwt({ role: 'anon', ref }))).not.toThrow();
  expect(() => validatePublicDevConfig(url, jwt({ role: 'service_role', ref }))).toThrow('browser-public DEV key');
  expect(() => validatePublicDevConfig(url, jwt({ role: 'anon', ref: 'different' }))).toThrow('browser-public DEV key');
  expect(() => validatePublicDevConfig('http://localhost', '')).toThrow('public DEV project URL');
});

const bundle = Buffer.from('synthetic bundle');
const sha256 = createHash('sha256').update(bundle).digest('hex');
const issued = 1_800_000_000;
let credentials;

beforeAll(() => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  credentials = JSON.stringify({
    type: 'service_account',
    client_email: ['test-service', 'example.invalid'].join('@'),
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
});

function playMock(responseSha = sha256) {
  const draft = { track: 'qa', releases: [{ status: 'draft', versionCodes: ['2'] }] };
  return jest.fn()
    .mockResolvedValueOnce(Response.json({ access_token: ['sample', 'token'].join('-') }))
    .mockResolvedValueOnce(Response.json({ id: 'test-edit' }))
    .mockResolvedValueOnce(Response.json({ versionCode: 2, sha256: responseSha }))
    .mockResolvedValueOnce(Response.json(draft))
    .mockResolvedValueOnce(Response.json({ id: 'test-edit' }));
}

test('uploads the signed bytes and commits only a draft on Play internal testing', async () => {
  const send = playMock();
  await expect(publishInternalDraft(bundle, credentials, send, issued)).resolves.toBe(2);
  const requests = send.mock.calls;
  expect(new URL(requests[0][0]).origin).toBe('https://oauth2.googleapis.com');
  expect(requests.slice(1).every(([url]) => new URL(url).origin === 'https://androidpublisher.googleapis.com')).toBe(true);
  expect(requests.every(([, options]) => options.redirect === 'error')).toBe(true);
  const app = '/androidpublisher/v3/applications/com.masarx.fieldops.ci/edits';
  expect(requests.map(([url, options]) => [new URL(url).pathname, options.method])).toEqual([
    ['/token', 'POST'],
    [app, 'POST'],
    ['/upload' + app + '/test-edit/bundles', 'POST'],
    [app + '/test-edit/tracks/qa', 'PUT'],
    [app + '/test-edit:commit', 'POST'],
  ]);
  expect(requests[2][1].body).toBe(bundle);
  expect(JSON.parse(requests[3][1].body)).toEqual({
    track: 'qa', releases: [{ status: 'draft', versionCodes: ['2'] }],
  });
  expect(new URL(requests[4][0]).searchParams.get('changesNotSentForReview')).toBe('true');
});

test('makes no network request without credentials and never commits a hash mismatch', async () => {
  const send = playMock('0'.repeat(64));
  await expect(publishInternalDraft(bundle, '', send, issued)).rejects.toThrow('FIELDOPS_PLAY_SERVICE_ACCOUNT_JSON');
  expect(send).not.toHaveBeenCalled();
  await expect(publishInternalDraft(bundle, credentials, send, issued)).rejects.toThrow('SHA-256 and version code');
  expect(send).toHaveBeenCalledTimes(3);
});

describe('Play request retries', () => {
  beforeEach(() => jest.useFakeTimers({ now: issued * 1000 }));
  afterEach(() => jest.useRealTimers());

  test.each([
    ['HTTP 503', () => new Response(null, { status: 503 }), 1000],
    ['HTTP 429 with Retry-After seconds', () => new Response(null, { status: 429, headers: { 'Retry-After': '3' } }), 3000],
    ['HTTP 503 with a Retry-After date', () => new Response(null, {
      status: 503, headers: { 'Retry-After': new Date(issued * 1000 + 4000).toUTCString() },
    }), 4000],
    ['a connection reset', () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
    }, 1000],
  ])('retries %s and continues the edit after the backoff', async (_label, fail, delayMs) => {
    const send = jest.fn().mockImplementationOnce(async () => fail()).mockImplementation(playMock());
    const result = publishInternalDraft(bundle, credentials, send, issued);

    await jest.advanceTimersByTimeAsync(delayMs - 1);
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(2);
    expect(send).toHaveBeenCalledTimes(6);
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0]);
    expect(send.mock.calls[1][1].signal).not.toBe(send.mock.calls[0][1].signal);
  });

  test('backs off exponentially and makes at most three attempts', async () => {
    const send = jest.fn(async () => new Response(null, { status: 503 }));
    const failure = expect(publishInternalDraft(bundle, credentials, send, issued)).rejects.toThrow('HTTP 503');
    await jest.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1999);
    expect(send).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(3);
    await failure;
  });

  test.each([
    ['HTTP 400', () => new Response(null, { status: 400 }), 'HTTP 400'],
    ['a blocked redirect', () => {
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    }, 'did not return a response'],
  ])('fails immediately on %s', async (_label, fail, message) => {
    const send = jest.fn(async () => fail());
    const failure = expect(publishInternalDraft(bundle, credentials, send, issued)).rejects.toThrow(message);
    await jest.runAllTimersAsync();
    expect(send).toHaveBeenCalledTimes(1);
    await failure;
  });

  test.each([
    ['a missing response', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 503', () => new Response(null, { status: 503 })],
    ['unreadable JSON', () => new Response('invalid JSON')],
  ])('never retries the commit after %s', async (_label, fail) => {
    const edit = playMock();
    const send = jest.fn(async (url, options) => url.includes(':commit?') ? fail() : edit(url, options));
    const failure = expect(publishInternalDraft(bundle, credentials, send, issued)).rejects.toThrow('Check Play before redispatching');
    await jest.runAllTimersAsync();
    expect(send).toHaveBeenCalledTimes(5);
    await failure;
  });
});
