const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (name) => readFileSync(join(__dirname, '../../..', name), 'utf8');

test('SYS-04 migrations keep durable override precedence, expiry and kill-switch guards together', () => {
  const foundation = read('supabase/migrations/20261229140002_feature_flag_user_overrides_v1.sql');
  const resolver = read('supabase/migrations/20261229140012_feature_flag_user_overrides_v1.sql');
  const followUp = read('supabase/migrations/20261230140002_feature_flag_override_api_tenant_guard_v1.sql');
  const api = read('apps/console-v2/src/lib/api.ts');
  const dataSource = read('apps/console-v2/src/lib/data-source.ts');
  expect(foundation).toContain('CREATE TABLE public.feature_flag_overrides');
  expect(foundation).toContain('CREATE TABLE public.feature_flag_override_audit');
  expect(resolver).toContain("WHEN 'user' THEN 50");
  expect(resolver).toContain("o.expires_at IS NULL OR o.expires_at > now()");
  expect(resolver).toContain('p_flag.stopped_at IS NULL');
  expect(resolver).toContain('set_feature_flag_override_v1');
  expect(resolver.indexOf("WHEN 'user' THEN 50")).toBeLessThan(resolver.indexOf("WHEN 'sender' THEN 40"));
  expect(followUp).toContain('CREATE OR REPLACE FUNCTION api.set_feature_flag_override_v1(p_args JSONB)');
  expect(followUp).toContain('SELECT public.set_feature_flag_override_v1(p_args)');
  expect(followUp).toContain('feature_flag_override_target_owned_v1');
  expect(followUp).toContain("'scope_id', NULL");
  expect(followUp).toContain("'reason', NULL");
  expect(api).toContain('export const set_feature_flag_override_v1');
  expect(dataSource).toContain("phaseC6Rpc('set_feature_flag_override_v1', args, 'feature_flag')");
});
