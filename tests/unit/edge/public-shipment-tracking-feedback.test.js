const { expectEdgeEnvelope, expectEdgeError } = require('./response-contract-helpers');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { randomUUID, webcrypto } = require('node:crypto');

const edgeRoot = path.resolve(__dirname, '../../../supabase/functions');
const origin = 'https://tracking.example.invalid';
const ip = '203.0.113.9';

// Run the real handler with mocked environment, RPC client and network.
function setup(rpcResult) {
  let handler;
  const rpc = jest.fn().mockResolvedValue({ data: rpcResult, error: null });
  const fetch = jest.fn();
  const log = jest.fn();
  const env = {
    EDGE_SUPABASE_URL: 'https://data.example.invalid',
    EDGE_SUPABASE_SECRET_KEY: 'fixture-service-key',
    PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: origin,
    PUBLIC_TRACKING_TURNSTILE_SECRET_KEY: 'fixture-turnstile-secret',
    PUBLIC_TRACKING_IP_HASH_SALT: 'fixture-tracking-salt',
  };
  const sandbox = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    Error, crypto: webcrypto, fetch,
    console: { log, info: log, warn: log, error: log, debug: log, trace: log, dir: log },
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
  });
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const record = { exports: {} };
    modules.set(filename, record);
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      fileName: filename.replace(/\.mjs$/, '.ts'),
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    vm.runInContext(`(function(require, module, exports) {\n${outputText}\n})`, sandbox, { filename })(
      (specifier) => {
        if (specifier === 'npm:@supabase/supabase-js@2.119.0') return { createClient: () => ({ rpc }) };
        const local = specifier.startsWith('./_shared/') ? edgeRoot : path.dirname(filename);
        return load(path.resolve(local, specifier));
      },
      record,
      record.exports,
    );
    return record.exports;
  }
  load(path.join(edgeRoot, 'public-shipment-tracking/index.ts'));
  return { handler, rpc, fetch, log };
}

const submit = (body) => new Request(`https://edge.example.invalid/functions/v1/public-shipment-tracking/feedback`, {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': ip },
  body: JSON.stringify(body),
});

describe('public shipment tracking feedback route', () => {
  test('forwards only feedback fields to the verified-session RPC without Turnstile', async () => {
    const receipt = { ok: true, feedback_id: randomUUID(), rating: 4, created_at: '2026-12-17T00:00:00Z' };
    const app = setup(receipt);
    const sessionToken = randomUUID();
    const comment = 'Fixture comment ' + randomUUID();

    const response = await app.handler(submit({
      session_token: sessionToken, rating: 4, comment,
      organization_id: randomUUID(), shipment_id: randomUUID(), driver_user_id: randomUUID(),
    }));

    expect(response.status).toBe(200);
    expectEdgeEnvelope(await response.json(), { ...receipt, turnstile_error_codes: null });
    expect(app.fetch).not.toHaveBeenCalled();
    expect(app.rpc).toHaveBeenCalledTimes(1);
    const [name, { p_input: input }] = app.rpc.mock.calls[0];
    expect(name).toBe('public_tracking_submit_feedback_v1');
    expect(Object.keys(input).sort()).toEqual(
      ['comment', 'ip_hash', 'origin', 'rating', 'session_token', 'turnstile_verified'],
    );
    expect(input).toMatchObject({ session_token: sessionToken, rating: 4, comment, origin, turnstile_verified: null });
    expect(input.ip_hash).toMatch(/^[a-f0-9]{64}$/);
    const logged = JSON.stringify(app.log.mock.calls);
    for (const value of [sessionToken, comment, ip]) expect(logged.includes(value)).toBe(false);
  });

  test.each([
    ['invalid_session', 401],
    ['rate_limited', 429],
    ['invalid_request', 400],
    ['not_delivered', 409],
    ['already_submitted', 409],
  ])('maps the %s RPC refusal to HTTP %i', async (code, status) => {
    const app = setup({ ok: false, error: { code } });
    const response = await app.handler(submit({ session_token: randomUUID(), rating: 5 }));

    expect(response.status).toBe(status);
    expectEdgeError(await response.json(), code, { turnstile_error_codes: null });
    expect(app.rpc.mock.calls[0][0]).toBe('public_tracking_submit_feedback_v1');
  });
});
