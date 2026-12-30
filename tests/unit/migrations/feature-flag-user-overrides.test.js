const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (name) => readFileSync(join(__dirname, '../../..', name), 'utf8');

test('SYS-04 migrations keep durable override precedence, expiry and kill-switch guards together', () => {
  const foundation = read('supabase/migrations/20261229140002_feature_flag_user_overrides_v1.sql');
  const resolver = read('supabase/migrations/20261229140012_feature_flag_user_overrides_v1.sql');
  expect(foundation).toContain('CREATE TABLE public.feature_flag_overrides');
  expect(foundation).toContain('CREATE TABLE public.feature_flag_override_audit');
  expect(resolver).toContain("WHEN 'user' THEN 50");
  expect(resolver).toContain("o.expires_at IS NULL OR o.expires_at > now()");
  expect(resolver).toContain('p_flag.stopped_at IS NULL');
  expect(resolver).toContain('set_feature_flag_override_v1');
  expect(resolver.indexOf("WHEN 'user' THEN 50")).toBeLessThan(resolver.indexOf("WHEN 'sender' THEN 40"));
});
