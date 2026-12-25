BEGIN;

SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(7);

SELECT is(
  (SELECT array_agg(to_jsonb(sv)->>'system_actor' ORDER BY sv.version)
     FROM public.settings_versions AS sv
    WHERE sv.category = 'ui_navigation'
      AND sv.scope_type = 'global'
      AND sv.change_reason IN (
        'Add Arabic labels to the FieldOps V2 navigation',
        'Align three FieldOps V2 Arabic navigation labels with the app catalog'
      )),
  ARRAY[
    'migration:20261130190845_fieldops_v2_navigation_arabic_labels_v1.sql',
    'migration:20261201123456_fieldops_v2_navigation_arabic_label_wording_v1.sql'
  ],
  'The replayed FieldOps navigation versions name their source migrations'
);

SELECT is(
  (SELECT array_agg(DISTINCT sv.system_actor)
     FROM public.settings_versions AS sv
    WHERE sv.category = 'access_control_policy'
      AND sv.change_reason = 'Grant money drivers withdrawal requests and self KYC'),
  ARRAY['migration:20261225102500_fieldops_money_kyc_access_v1.sql'],
  'All replayed money-driver policy versions name their source migration'
);

SELECT ok(
  has_function_privilege('service_role',
    'public.upsert_settings_value_v1(text,text,uuid,jsonb,text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon',
    'public.upsert_settings_value_v1(text,text,uuid,jsonb,text,integer,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated',
    'public.upsert_settings_value_v1(text,text,uuid,jsonb,text,integer,text)', 'EXECUTE'),
  'The actor-aware upsert is service-only'
);

SELECT throws_ok(
  $$SELECT public.upsert_settings_value_v1(
    'webhook_ingest_policy', 'global', NULL, '{"allow_provider_mirror":false}',
    NULL, 1, 'Missing system actor fixture'
  )$$,
  '22023', 'upsert_settings_value_v1 requires a system actor',
  'The actor-aware upsert rejects a NULL system actor'
);

SELECT throws_ok(
  $$SELECT public.upsert_settings_value_v1(
    'webhook_ingest_policy', 'global', NULL, '{"allow_provider_mirror":false}',
    E'  \t\n', 1, 'Blank system actor fixture'
  )$$,
  '22023', 'upsert_settings_value_v1 requires a system actor',
  'The actor-aware upsert rejects a whitespace-only system actor'
);

CREATE FUNCTION pg_temp.test_settings_version_actors()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_version UUID;
  v_actor CONSTANT TEXT := 'migration:settings_actor_fixture.sql';
BEGIN
  SET LOCAL ROLE service_role;
  SELECT settings_version_id INTO STRICT v_version
  FROM public.upsert_settings_value_v1(
    'webhook_ingest_policy', 'global', NULL, '{"allow_provider_mirror":false}',
    v_actor, 1, 'Record system actor fixture'
  );
  RESET ROLE;

  RETURN NEXT ok(
    (SELECT system_actor = v_actor AND requested_by IS NULL AND approved_by IS NULL
       FROM public.settings_versions WHERE id = v_version),
    'A migration write records its system actor and leaves person fields empty'
  );

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', TRUE);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Settings actor fixture', 'pgtap-settings-actor-' || v_org::text);
  PERFORM set_config('app.organization_onboarding_source', '', TRUE);

  PERFORM public.bootstrap_tenant_onboarding_v1(v_org, 'pgtap:settings-actor-fixture');
  INSERT INTO public.users (id, organization_id, email, full_name, access_scope_type)
  VALUES (v_user, v_org, v_user || '@example.test', 'Settings requester fixture', 'tenant');

  PERFORM public.upsert_tenant_domain_event_policy(
    v_org,
    jsonb_build_object(
      'settings_change.requested', public.resolve_domain_event_policy(
        '00000000-0000-0000-0000-000000000000'::uuid, 'settings_change.requested'
      )
    )
  );

  PERFORM set_config('request.jwt.claim.sub', v_user::text, TRUE);
  SET LOCAL ROLE authenticated;
  SELECT settings_version_id INTO STRICT v_version
  FROM public.request_settings_change_v1(
    'domain_event_policy', 'tenant', v_org,
    jsonb_build_object('events', jsonb_build_object(
      'integration.settings_actor', jsonb_build_object('workflow_template_id', gen_random_uuid())
    )),
    'Record person actor fixture'
  );
  RESET ROLE;

  RETURN NEXT ok(
    (SELECT requested_by = v_user AND system_actor IS NULL
       FROM public.settings_versions WHERE id = v_version),
    'An authenticated settings request records the person from auth.uid()'
  );
END;
$test$;

SELECT * FROM pg_temp.test_settings_version_actors();
SELECT * FROM finish();

ROLLBACK;
