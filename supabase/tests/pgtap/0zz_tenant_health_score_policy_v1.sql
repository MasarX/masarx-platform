-- pgTAP: Track 2 PR 2B / SYS-10 tenant health policy contract.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
SELECT plan(7);

SELECT ok(
  EXISTS (SELECT 1 FROM public.settings_category_registry WHERE category = 'tenant_health_score_policy' AND requires_schema),
  'tenant health score policy is registered as schema-required'
);
SELECT ok(
  EXISTS (SELECT 1 FROM public.schema_registry WHERE category = 'tenant_health_score_policy' AND version = 1 AND is_active),
  'tenant health score policy has an active schema contract'
);
SELECT is(
  (SELECT cached_value #>> '{thresholds,good_min}' FROM public.settings WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL),
  '80',
  'global policy seeds the good threshold'
);
SELECT is(
  (SELECT cached_value #>> '{dimensions,failed_work,reason_code}' FROM public.settings WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL),
  'failed_work_high',
  'global policy seeds a reason code'
);
SELECT throws_ok(
  $$ INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, approved_at)
     VALUES ('tenant_health_score_policy', 'tenant', gen_random_uuid(), 1,
       '{"dimensions":{"access":{"weight":101,"reason_code":"bad"}}}'::jsonb, 1, now()) $$,
  '23514', NULL,
  'health policy rejects an out-of-range weight'
);
SELECT lives_ok(
  $$ INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, approved_at)
     VALUES ('tenant_health_score_policy', 'tenant', gen_random_uuid(), 1,
       '{"dimensions":{"failed_work":{"weight":40,"reason_code":"tenant_failed_work"}}}'::jsonb, 1, now()) $$,
  'tenant health policy accepts a valid partial override'
);
SELECT ok(
  pg_get_functiondef('public.platform_tenant_rows_v1(uuid,uuid)'::regprocedure) LIKE '%health_dimensions%' AND
  pg_get_functiondef('public.platform_tenant_rows_v1(uuid,uuid)'::regprocedure) NOT LIKE '%attention_failed_work_7d%',
  'tenant projection emits dimensions and no longer uses the fixed health CASE'
);

SELECT * FROM finish();
ROLLBACK;
