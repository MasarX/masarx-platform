-- Feature flag scope overrides fail closed when enabled is missing.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(2);

DO $$
DECLARE
  v_org uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status)
  VALUES (v_org, 'Malformed Flag Override Tenant', 'malformed-flag-' || v_org, 'active');

  INSERT INTO public.feature_flags (name, scope_type, scope_id, enabled, rollout_percentage, conditions)
  VALUES (
    'malformed_scope_override_' || v_org,
    'global',
    NULL,
    TRUE,
    100,
    jsonb_build_object(
      'scopes', jsonb_build_array(
        jsonb_build_object('scope_type', 'tenant', 'scope_id', v_org, 'rollout_pct', 100)
      )
    )
  );

  PERFORM set_config('test.feature_flag_scope_override.org', v_org::text, true);
END $$;

SELECT is(
  public.feature_flag_enabled_v1(
    'malformed_scope_override_' || current_setting('test.feature_flag_scope_override.org'),
    current_setting('test.feature_flag_scope_override.org')::uuid
  ),
  false,
  'a matching scope override without enabled stays off instead of inheriting global rollout'
);

SELECT is(
  public.feature_flag_enabled_v1(
    'malformed_scope_override_' || current_setting('test.feature_flag_scope_override.org'),
    gen_random_uuid()
  ),
  true,
  'an unrelated scope still follows the global rollout'
);

SELECT * FROM finish();
ROLLBACK;
