const { generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const ts = require('typescript');

const edge = path.resolve(__dirname, '../../../supabase/functions');
const load = (relativePath) => import(pathToFileURL(path.join(edge, relativePath)).href);
let decodeGoogleIntegrityToken;
let verifyAndroidIntegrity;
let handleAndroidIntegrityIngress;
let matchesIntegrityServiceKey;
let integrityRequest;

beforeAll(async () => {
  ({ decodeGoogleIntegrityToken, verifyAndroidIntegrity } = await load('fieldops-android-integrity-verify/verify.mjs'));
  integrityRequest = await load('_shared/android-integrity-request.mjs');
  ({ handleAndroidIntegrityIngress, matchesIntegrityServiceKey } = integrityRequest);
});

function scenario() {
  const body = {
    user_id: randomUUID(), challenge_id: randomUUID(),
    challenge: randomBytes(32).toString('hex'), integrity_token: randomBytes(32).toString('base64url'),
  };
  const verdict = {
    requestDetails: {
      requestPackageName: 'example.fieldops.test',
      requestHash: randomBytes(32).toString('hex'),
      timestampMillis: String(Date.now()),
    },
    appIntegrity: { packageName: 'example.fieldops.test', appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    accountDetails: { appLicensingVerdict: 'LICENSED' },
  };
  const verify = { status: 'verify', package_name: 'example.fieldops.test' };
  return { body, verdict, verify };
}

const request = (body, authorization) => new Request('https://example.invalid', {
  method: 'POST', headers: authorization ? { authorization } : {}, body: JSON.stringify(body),
});

test('ingress requires a session and forwards only the session owner identity', async () => {
  const { body } = scenario();
  const user = randomUUID();
  const getUserId = jest.fn().mockResolvedValue(user);
  const verify = jest.fn().mockResolvedValue(Response.json({ verified: true }));
  expect((await handleAndroidIntegrityIngress(request(body), getUserId, verify)).status).toBe(401);
  expect(getUserId).not.toHaveBeenCalled();
  expect((await handleAndroidIntegrityIngress(request(body, 'Bearer invalid'), async () => null, verify)).status).toBe(401);
  expect((await handleAndroidIntegrityIngress(request({ ...body, challenge: {} }, 'Bearer session'), getUserId, verify)).status).toBe(400);
  expect(verify).not.toHaveBeenCalled();
  expect((await handleAndroidIntegrityIngress(request(body, 'Bearer session'), getUserId, verify)).status).toBe(200);
  expect(verify).toHaveBeenCalledWith({ ...body, user_id: user });
});

// Runs the deployed handler. `answers` replaces the status that a backend path returns.
async function submit(answers = {}) {
  let serve;
  const user = randomUUID();
  const keys = {
    EDGE_SUPABASE_URL: 'https://project.invalid',
    EDGE_SUPABASE_ANON_KEY: randomUUID(),
    EDGE_SUPABASE_SECRET_KEY: randomUUID(),
  };
  const send = jest.fn(async (url) => {
    const { pathname } = new URL(url);
    return Response.json(
      { '/auth/v1/user': { id: user }, '/functions/v1/fieldops-android-integrity-verify': { verified: true } }[pathname] ?? {},
      { status: answers[pathname] ?? 200 },
    );
  });
  const source = fs.readFileSync(path.join(edge, 'fieldops-android-integrity-submit/index.ts'), 'utf8');
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
      .outputText,
    {
      exports: {},
      Error,
      Promise,
      Deno: {
        serve: (handler) => {
          serve = handler;
        },
      },
      require: (name) =>
        name.endsWith('/mod.mjs') ? { readEnv: (key) => keys[key] } : { ...integrityRequest, integrityFetch: send },
    },
  );
  const { body } = scenario();
  const response = await serve(request(body, 'Bearer session'));
  const calls = send.mock.calls.map(([url, options]) => ({ path: new URL(url).pathname, ...options }));
  return {
    response,
    body,
    user,
    keys,
    calls,
    verified: calls.filter(({ headers }) => headers.apikey === keys.EDGE_SUPABASE_SECRET_KEY),
  };
}

const SESSION_CHECK = '/rest/v1/rpc/auth_get_active_role_v1';

test('the database accepts the session of a field user before the service key is used', async () => {
  const { response, body, user, calls, verified } = await submit();
  expect(response.status).toBe(200);
  expect(calls.find(({ path: called }) => called === SESSION_CHECK)).toMatchObject({
    method: 'POST',
    headers: { Authorization: 'Bearer session', 'Content-Profile': 'api' },
  });
  expect(verified).toHaveLength(1);
  expect(JSON.parse(verified[0].body)).toEqual({ ...body, user_id: user });
  expect(calls.at(-1)).toBe(verified[0]);
});

test.each([
  ['ended session', SESSION_CHECK, 401, 401],
  ['missing second factor or view-only support', SESSION_CHECK, 403, 401],
  ['unavailable session check', SESSION_CHECK, 500, 503],
  ['token that Auth refuses', '/auth/v1/user', 401, 401],
])('the service key is not used after: %s', async (_name, called, status, expected) => {
  const { response, verified } = await submit({ [called]: status });
  expect(response.status).toBe(expected);
  expect(verified).toHaveLength(0);
});

test('the verifier requires its configured service credential', () => {
  const key = randomBytes(32).toString('base64url');
  expect(matchesIntegrityServiceKey(new Request('https://example.invalid'), key)).toBe(false);
  expect(matchesIntegrityServiceKey(new Request('https://example.invalid', { headers: { apikey: key } }), key)).toBe(true);
});

test.each([['refused', 403], ['rate_limited', 429], ['verified', 200]])(
  'a reservation marked %s avoids another Google request', async (status, expected) => {
    const { body } = scenario();
    const decode = jest.fn();
    const rpc = jest.fn().mockResolvedValue({ status });
    expect(await verifyAndroidIntegrity(body, rpc, decode)).toBe(expected);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(decode).not.toHaveBeenCalled();
  },
);

test.each([true, false])('the service only grants success when recording the decoded result returns %s', async (stored) => {
  const { body, verdict, verify } = scenario();
  const rpc = jest.fn().mockResolvedValueOnce(verify).mockResolvedValueOnce(stored);
  const decode = jest.fn().mockResolvedValue(verdict);
  expect(await verifyAndroidIntegrity(body, rpc, decode)).toBe(stored ? 200 : 403);
  expect(decode).toHaveBeenCalledWith(verify.package_name, body.integrity_token);
  const first = rpc.mock.calls[0][1];
  const next = rpc.mock.calls[1][1];
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(body.integrity_token);
  expect(next.p_token_sha256).toBe(first.p_token_sha256);
  expect(next.p_result).toMatchObject({
    request_hash: verdict.requestDetails.requestHash,
    device_verdicts: verdict.deviceIntegrity.deviceRecognitionVerdict,
  });
});

test.each(['TimeoutError', 'Error'])('Google %s leaves the reservation unverified', async (name) => {
  const { body, verify } = scenario();
  const rpc = jest.fn().mockResolvedValue(verify);
  const decode = jest.fn().mockRejectedValue(new DOMException('provider request failed', name));
  expect(await verifyAndroidIntegrity(body, rpc, decode)).toBe(503);
  expect(rpc).toHaveBeenCalledTimes(1);
});

test('Google decode sends the configured package and limits transient retries', async () => {
  const { body, verdict, verify } = scenario();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentials = JSON.stringify({
    client_email: `${randomUUID()}@example.invalid`,
    private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  const accessToken = randomBytes(24).toString('base64url');
  const send = jest.fn()
    .mockResolvedValueOnce(Response.json({ access_token: accessToken }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ tokenPayloadExternal: verdict }));
  const wait = jest.fn().mockResolvedValue(undefined);
  await expect(decodeGoogleIntegrityToken(verify.package_name, body.integrity_token, credentials, send, wait))
    .resolves.toEqual(verdict);
  expect(send).toHaveBeenCalledTimes(3);
  expect(wait).toHaveBeenCalledTimes(1);
  expect(new URL(send.mock.calls[2][0]).pathname)
    .toBe(`/v1/${verify.package_name}:decodeIntegrityToken`);
  expect(JSON.parse(send.mock.calls[2][1].body)).toEqual({ integrity_token: body.integrity_token });
});
