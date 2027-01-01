const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');
const { createEdgeDbJwt } = require('../../scripts/ops/workspace/edge-db-jwt');

const source = readFileSync(resolve(__dirname, '../../supabase/functions/api-caller/index.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const sdk = ts.preProcessFile(source, true).importedFiles.find(file => file.fileName.startsWith('npm:'));
const origin = 'https://edge.example.test';
const proxy = 'https://proxy.example.test';

// Load the real JWT batch handler, policy, DNS checks and proxy adapter.
// Only Deno's network boundary and the SDK's RPC transport are synthetic.
async function auditWorker({ rpc, send, dns = { A: [[8, 8, 8, 8].join('.')] }, proxyUrl = proxy }) {
  const shared = await import('../../supabase/functions/_shared/mod.mjs');
  const dbJwt = createEdgeDbJwt({ secret: randomBytes(32), role: 'edge_api_caller_role' });
  const config = {
    EDGE_ENVIRONMENT: 'dev', EDGE_SUPABASE_URL: origin, API_CALLER_DB_JWT: dbJwt,
    EDGE_SUPABASE_ANON_KEY: randomBytes(32).toString('hex'), API_CALLER_GUARDED_EGRESS_PROXY_URL: proxyUrl,
  };
  const client = {
    rpc(name, args) {
      if (name === 'claim_pending_edge_job_ids_v1') return { data: [] };
      return { abortSignal: async signal => {
        signal.throwIfAborted();
        return { data: await rpc(name, args) };
      } };
    },
  };
  const modules = {
    [sdk.fileName]: { createClient: () => client },
    './_shared/mod.mjs': { ...shared, readEnv: key => config[key] ?? '' },
    './_shared/inline-outbound-wake.mjs': await import('../../supabase/functions/_shared/inline-outbound-wake.mjs'),
    './auth.mjs': await import('../../supabase/functions/api-caller/auth.mjs'),
    './invocation.mjs': await import('../../supabase/functions/api-caller/invocation.mjs'),
    './audit-delivery.mjs': await import('../../supabase/functions/api-caller/audit-delivery.mjs'),
    './egress.mjs': await import('../../supabase/functions/api-caller/egress.mjs'),
    './proxy.mjs': await import('../../supabase/functions/api-caller/proxy.mjs'),
  };
  let handler;
  runInNewContext(outputText, {
    require: name => modules[name], exports: {}, fetch: send, URL, Headers, Response, TextEncoder, Error,
    Deno: {
      serve: fn => { handler = fn; }, env: { get: key => config[key] },
      createHttpClient: options => options,
      resolveDns: async (_, type) => {
        if (!(type in dns)) throw Object.assign(new Error('No record'), { name: 'NotFound' });
        if (dns[type] instanceof Error) throw dns[type];
        return dns[type];
      },
    },
  });
  async function invoke(body = { batch: 1 }, token = dbJwt, sweep = '1') {
    const previous = process.env.EDGE_INTERNAL_CALLER_ROLES;
    process.env.EDGE_INTERNAL_CALLER_ROLES = 'edge_api_caller_role,edge_webhook_role';
    try {
      return await handler(new Request(origin + '/functions/v1/api-caller', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-masarx-audit-sweep': sweep },
      }));
    } finally {
      if (previous === undefined) delete process.env.EDGE_INTERNAL_CALLER_ROLES;
      else process.env.EDGE_INTERNAL_CALLER_ROLES = previous;
    }
  }
  return { invoke, dbJwt, origin, anonKey: config.EDGE_SUPABASE_ANON_KEY };
}

module.exports = { auditWorker, proxy };
