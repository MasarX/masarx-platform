BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(14);

SELECT ok(NOT has_function_privilege('anon','api.developer_onboarding_v1(uuid,uuid,integer)','execute')
  AND NOT has_function_privilege('anon','api.developer_subscribe_v1(uuid,uuid,uuid,text,text,text,integer)','execute'),
  'no anonymous onboarding or destination creation');

CREATE FUNCTION pg_temp.check_onboarding() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  org uuid := gen_random_uuid(); client uuid := gen_random_uuid(); admin uuid := gen_random_uuid();
  operator_id uuid := gen_random_uuid(); denied uuid := gen_random_uuid(); plugin uuid := gen_random_uuid();
  result jsonb; endpoint text := 'https://example.test/events'; event text := 'shipment.status_changed';
BEGIN
  INSERT INTO public.organizations(id,name,slug) VALUES(org,'Setup','setup-'||org);
  INSERT INTO public.clients(id,organization_id,name,slug,status) VALUES(client,org,'Setup','setup-'||client,'active');
  INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type,access_scope_id) VALUES
    (operator_id,org,operator_id||'@example.test','Operator','ops_admin','active','tenant',NULL),
    (denied,org,denied||'@example.test','Restricted','sender_user','active','tenant',NULL),
    (admin,org,admin||'@example.test','Admin','client_admin','active','client',client);
  PERFORM public.provision_rbac_roles_from_templates_v1(org,ARRAY['ops_admin'],operator_id);
  INSERT INTO public.rbac_user_role_assignments(organization_id,user_id,role_id,assigned_by_user_id)
    SELECT org,operator_id,r.id,operator_id FROM public.rbac_roles r WHERE r.organization_id=org AND r.key='ops_admin'
    ON CONFLICT DO NOTHING;
  INSERT INTO public.integration_plugins(id,organization_id,plugin_key,name,plugin_kind,status,rollout_tier)
    VALUES(plugin,org,'setup-'||plugin,'Demo','webhook','draft','standard');

  INSERT INTO public.webhook_event_schema_catalog(event_key,version,title_en,title_ar,schema,sample_payload,is_active)
    SELECT event,v,'Test only','للاختبار','{}','{}',true FROM generate_series(2,26) v;
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub',denied::text,true);
  RETURN NEXT throws_ok(format('SELECT api.developer_onboarding_v1(%L,NULL)',org),'42501',
    'Capability denied: integrations.read','scope alone grants no read');
  PERFORM set_config('request.jwt.claim.sub',admin::text,true);
  RETURN NEXT throws_ok(format('SELECT api.developer_onboarding_v1(%L,NULL)',org),'42501',
    'developer_scope_denied','client cannot list tenant plugins');
  RETURN NEXT throws_ok(format('SELECT api.developer_onboarding_v1(%L,%L)',org,gen_random_uuid()),'42501',
    'developer_scope_denied','client cannot select a sibling');
  result := api.developer_onboarding_v1(org,client);
  RETURN NEXT ok(result->'plugins'='null'::jsonb AND result->'more'='false'::jsonb,'client data excludes plugins and has a valid page boundary');
  RETURN NEXT throws_ok(format('SELECT api.developer_subscribe_v1(%L,%L,%L,%L,%L,%L,1)',org,client,gen_random_uuid(),'Hook',endpoint,event),
    '42501','developer_target_denied','client cannot subscribe on behalf of a sibling');
  PERFORM set_config('request.jwt.claim.sub',operator_id::text,true);
  RETURN NEXT throws_ok(format('SELECT api.developer_onboarding_v1(%L,NULL)',gen_random_uuid()),'42501',
    'developer_scope_denied','operator cannot switch tenants');
  result := api.developer_onboarding_v1(org,NULL);
  RETURN NEXT ok(result->'plugins' @> jsonb_build_array(jsonb_build_object('id',plugin,'name','Demo')),
    'scoped plugin list accepts the signed-in organization');
  RETURN NEXT ok(EXISTS(SELECT FROM api.webhook_event_schema_catalog WHERE event_key=event AND version=2)
    AND result->'events' @> jsonb_build_array(jsonb_build_object('event_key',event,'version',1))
    AND NOT result->'events' @> jsonb_build_array(jsonb_build_object('event_key',event,'version',2)),
    'active test versions remain in the catalog but cannot displace live v1 from page one');
  RETURN NEXT throws_ok(format('SELECT api.developer_subscribe_v1(%L,NULL,%L,%L,%L,%L,0)',org,client,'Hook',endpoint,event),
    '22023','webhook_event_schema_not_found','unknown version rejected');
  RETURN NEXT throws_ok(format('SELECT api.developer_subscribe_v1(%L,NULL,%L,%L,%L,%L,2)',org,client,'Hook',endpoint,event),
    '22023','webhook_event_schema_not_found','active test-only version rejected at submit');
  RESET ROLE;
  UPDATE public.webhook_event_schema_catalog SET is_active=false WHERE event_key=event AND version=1;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.developer_subscribe_v1(%L,NULL,%L,%L,%L,%L,1)',org,client,'Hook',endpoint,event),
    '22023','webhook_event_schema_not_found','v1 retired since the read cannot be submitted');
  RESET ROLE;
  UPDATE public.webhook_event_schema_catalog SET is_active=true WHERE event_key=event AND version=1;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.webhook_destinations WHERE client_id=client),0::bigint,
    'unsupported choices leave no destination that could take over legacy routing');
  result := api.developer_subscribe_v1(org,NULL,client,'Hook',endpoint,event,1);
  RETURN NEXT ok(EXISTS(SELECT FROM public.webhook_destinations d JOIN public.webhook_subscriptions s ON s.destination_id=d.id
    WHERE d.client_id=client AND d.organization_id=org AND d.id=(result->>'destination')::uuid AND d.endpoint_url=endpoint
      AND s.id=(result->>'subscription')::uuid AND s.event_key=event AND s.schema_version=1),
    'rejected version leaves no orphan and retry creates the outbound pair');
  EXECUTE 'RESET ROLE';
END;
$$;
SELECT * FROM pg_temp.check_onboarding();
SELECT * FROM finish();
ROLLBACK;
