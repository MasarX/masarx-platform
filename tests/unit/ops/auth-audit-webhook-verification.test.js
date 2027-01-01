'use strict';

const {
  assertWebhookRow,
  buildVerificationQuery,
  loadWebhookConfig,
  verifyAuthAuditWebhook,
} = require('../../../scripts/deploy/verify-auth-audit-webhook.cjs');

const config = loadWebhookConfig();
const registry = require('../../../config/edge/functions.json');
const definition = `CREATE TRIGGER "${config.trigger_name}" AFTER INSERT ON "auth"."audit_log_entries"
FOR EACH ROW EXECUTE FUNCTION "supabase_functions"."http_request"(
  'https://abcdefghijklmnopqrst.supabase.co/functions/v1/auth-audit-ingest', 'POST',
  '{"Content-Type":"application/json","Authorization":"Bearer configured"}', '{}', '1000');`;

test('the auth audit webhook contract requires the managed INSERT source and target', () => {
  expect(assertWebhookRow({
    trigger_name: config.trigger_name,
    enabled: true,
    relation_schema: 'auth',
    relation_table: 'audit_log_entries',
    function_schema: 'supabase_functions',
    function_name: 'http_request',
    trigger_definition: definition,
  }, config)).toBe(true);
  expect(buildVerificationQuery(config)).toContain("source_ns.nspname = 'auth'");
});

test('the managed GoTrue webhook targets a single internal POST route', () => {
  const { target } = config;
  const entry = registry.functions.find(({ name }) => name === target.function);
  expect(target.method).toBe('POST');
  expect(entry).toMatchObject({ enabled: true, surface: 'internal', auth_mode: 'public_no_jwt' });
  expect(entry.route).toEqual({
    path: target.path,
    methods: [target.method],
    version: 'v1',
    auth: entry.auth_mode,
    deprecated: false,
    sunset: null,
    description: expect.stringMatching(/\S/),
  });
  expect(entry.routes ?? []).toEqual([]);
  expect(registry.public_api_catalog ?? []).not.toContainEqual(expect.objectContaining({ name: target.function }));
});

test('the release verifier fails closed when the managed source is absent', async () => {
  await expect(verifyAuthAuditWebhook({
    env: { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'synthetic-token' },
    request: async () => ({ ok: true, json: async () => [] }),
    config,
  })).rejects.toThrow('missing or ambiguous');
});

test('the release verifier checks the live Management API result', async () => {
  const calls = [];
  const result = await verifyAuthAuditWebhook({
    env: { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'synthetic-token' },
    request: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => [{
        trigger_name: config.trigger_name,
        enabled: true,
        relation_schema: 'auth',
        relation_table: 'audit_log_entries',
        function_schema: 'supabase_functions',
        function_name: 'http_request',
        trigger_definition: definition,
      }] };
    },
    config,
  });
  expect(result.trigger_name).toBe(config.trigger_name);
  expect(calls[0].url).toBe('https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/query');
  expect(JSON.parse(calls[0].options.body).read_only).toBe(true);
});
