const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { resolveDockerDatabaseUrl } = require('../../../scripts/ops/workspace/docker-runtime-proof');

const hostedUrl = 'https://abcdefghijklmnopqrst.supabase.co';
const loopbackRequests = [
  'http://localhost:9999/functions/v1/x',
  'http://127.0.0.1:54321/functions/v1/x',
];
const dockerHost = new URL(resolveDockerDatabaseUrl({
  DATABASE_URL: 'postgresql://127.0.0.1:5432/postgres',
  MASARX_DOCKER_RUNTIME: '1',
})).hostname;
const dockerUrl = 'http://' + dockerHost + ':54321';
const runId = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';

const unusedImports = new Set([
  './_vendor/exceljs.mjs',
  './studio-mapping-preview.mjs',
  './studio-test-submit.mjs',
  '../api-caller/egress.mjs',
]);

let shared;
let cors;
beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
  cors = await import('../../../supabase/functions/_shared/cors.mjs');
});

function loadStudio(studio, env, rpcResult = { data: { id: runId }, error: null }) {
  const filename = path.resolve(__dirname, '../../../supabase/functions', studio, 'index.ts');
  const javascript = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const environment = new Map(Object.entries({
    EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
    EDGE_SUPABASE_SECRET_KEY: 'synthetic-service',
    ...env,
  }));
  const readEnv = (primary, fallbacks = []) =>
    [primary, ...fallbacks].map((name) => environment.get(name)).find(Boolean) ?? '';
  const createClient = jest.fn(() => ({ rpc: async () => rpcResult }));
  const logStructured = jest.fn();
  let handler;

  vm.runInNewContext(javascript, {
    exports: {}, URL, Request, Response, Headers, Error,
    Deno: { env: environment, serve: (callback) => { handler = callback; } },
    require: (name) => {
      switch (name) {
        case './_shared/mod.mjs': return {
          ...shared, readEnv, logStructured,
          resolveCorrelationId: () => 'synthetic-correlation',
          resolveTraceContext: () => ({ trace_id: 'synthetic-trace' }),
        };
        case './_shared/cors.mjs': return cors;
        case './upload-limits.ts': return { assertRequestSize: () => {}, ImportLimitError: class extends Error {} };
        case './preparation.ts': return { ImportPreparationError: class extends Error {} };
        case './studio-test-readback.mjs': return { readStudioTest: async () => ({}) };
        case './studio-response.mjs': return { projectStudioPayload: async (_client, payload) => payload };
        default:
          if (name.startsWith('npm:@supabase/')) return { createClient };
          if (name.startsWith('npm:') || unusedImports.has(name)) return {};
          throw new Error('Unexpected edge import: ' + name);
      }
    },
  }, { filename });
  const importStudio = studio === 'resource-import-studio';
  const endpoint = importStudio ? '/resource-import-studio' : '/integration-plugin-studio/test_status';
  const body = importStudio ? { action: 'get_run', run_id: runId } : {};
  return {
    createClient, logStructured,
    invoke: (origin) => handler(new Request(new URL(endpoint, origin), {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-user', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })),
  };
}

test.each([
  ['resource-import-studio', 2],
  ['integration-plugin-studio', 1],
])('%s sends every client to the configured Supabase origin', async (studio, clientCount) => {
  for (const env of [
    { EDGE_SUPABASE_URL: hostedUrl },
    { SUPABASE_URL: hostedUrl },
    { EDGE_SUPABASE_URL: dockerUrl },
    { EDGE_SUPABASE_URL: 'http://kong:8000' },
  ]) {
    const configuredOrigin = new URL(Object.values(env)[0]).origin;
    const { createClient, invoke } = loadStudio(studio, env);
    for (const requestUrl of [...loopbackRequests, 'https://edge.example.test/x']) {
      createClient.mockClear();
      expect((await invoke(requestUrl)).status).toBe(200);
      expect(createClient.mock.calls.map(([url]) => url)).toEqual(Array(clientCount).fill(configuredOrigin));
      for (const [, , options] of createClient.mock.calls) {
        expect(options.global.fetch).toBe(shared.fetchSupabase);
      }
    }
  }
});

test.each([
  ['PGRST202', 'PGRST202'],
  ['synthetic-private-code', 'unclassified'],
])('resource-import-studio logs only a recognized upstream code (%s)', async (code, expectedCode) => {
  const { invoke, logStructured } = loadStudio('resource-import-studio', { EDGE_SUPABASE_URL: hostedUrl },
    { data: null, error: { code, message: 'synthetic private detail' } });
  expect((await invoke('https://edge.example.test')).status).toBe(400);
  expect(logStructured).toHaveBeenCalledWith('warn', 'edge.resource_import_studio.failed', {
    service: 'resource-import-studio', correlation_id: 'synthetic-correlation', trace_id: 'synthetic-trace',
    action: 'get_run', rpc_error_code: expectedCode,
  });
});
