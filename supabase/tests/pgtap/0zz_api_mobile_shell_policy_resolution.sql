BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(7);

DO $fixture$
DECLARE
  v_org UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Shell policy fixture', 'shell-policy-' || v_org);
  PERFORM public.upsert_settings_value_v1(
    'mobile_shell_policy', 'tenant', v_org,
    '{"version":1,"v2_enabled":true}'::jsonb, 1, 'Fixture tenant rollout opt-in'
  );

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (v_actor, v_org, 'shell-policy-' || v_actor || '@example.test', 'Shell policy fixture', 'driver', 'active');
  PERFORM set_config('test.shell_policy_org', v_org::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_actor, 'role', 'authenticated', 'organization_id', v_org
  )::text, TRUE);
END;
$fixture$;

SET LOCAL ROLE authenticated;

-- PostgREST matches every supplied key and requires all non-defaulted input parameters.
SELECT is(
  (SELECT count(*)
   FROM pg_proc AS p
   WHERE p.pronamespace = 'api'::regnamespace
     AND p.proname = 'resolve_mobile_shell_policy'
     AND p.proargnames[1:p.pronargs] @> ARRAY['p_context']
     AND p.proargnames[1:(p.pronargs - p.pronargdefaults)] <@ ARRAY['p_context']),
  1::bigint,
  'exactly one API overload accepts only p_context'
);

SELECT results_eq(
  $$ SELECT scope_type, scope_id, value->'v2_enabled'
     FROM api.resolve_mobile_shell_policy(p_context =>
       jsonb_build_object('organization_id', current_setting('test.shell_policy_org')::uuid)) $$,
  $$ SELECT 'tenant'::text, current_setting('test.shell_policy_org')::uuid, 'true'::jsonb $$,
  'authenticated context-only calls return exactly one enabled tenant policy row'
);

SELECT ok(
  envelope->>'active_role' = 'driver'
    AND jsonb_typeof(envelope->'v2_enabled') = 'boolean'
    AND jsonb_typeof(envelope->'policies') = 'object',
  'authenticated role and context calls return the shell policy envelope'
)
FROM (
  SELECT api.resolve_mobile_shell_policy(p_active_role => 'driver', p_context => '{}'::jsonb) AS envelope
) AS result;

SELECT is(
  api.resolve_mobile_shell_policy(p_active_role => 'driver'),
  api.resolve_mobile_shell_policy(p_active_role => 'driver', p_context => '{}'::jsonb),
  'role-only calls use the default context'
);
SELECT is(
  api.resolve_mobile_shell_policy(),
  api.resolve_mobile_shell_policy(p_active_role => 'driver', p_context => '{}'::jsonb),
  'zero-argument calls still use the envelope defaults'
);

RESET ROLE;

SELECT ok(
  has_function_privilege('authenticated', signature, 'EXECUTE')
    AND has_function_privilege('service_role', signature, 'EXECUTE')
    AND NOT has_function_privilege('anon', signature, 'EXECUTE'),
  format('%s has the existing envelope role boundary', signature)
)
FROM (VALUES
  ('api.resolve_mobile_shell_policy(text,jsonb)'),
  ('api.resolve_mobile_shell_policy()')
) AS wrappers(signature);

SELECT * FROM finish();
ROLLBACK;
