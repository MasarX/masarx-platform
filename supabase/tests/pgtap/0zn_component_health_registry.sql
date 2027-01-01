BEGIN; SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp; SELECT plan(86);

SELECT has_table('public', 'component_health_registry', 'component health registry exists'); SELECT has_table('public', 'component_health_observations', 'component health observations exists'); SELECT has_table('public', 'component_health_incidents', 'component health incidents exist'); SELECT has_table('public', 'component_health_maintenance', 'component health maintenance exists');
SELECT col_is_fk('public', 'component_health_observations', 'component_id', 'observations belong to a registered component'); SELECT has_index('public', 'component_health_observations', 'component_health_observations_latest_idx', 'latest observation index exists');
SELECT results_eq($$SELECT conname::text COLLATE "default" FROM pg_constraint WHERE conrelid = 'public.component_health_observations'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%unknown%operational%degraded%down%'$$, $$VALUES ('component_health_observations_status_check')$$, 'observations constrain status to the four health states');
SELECT isnt_empty($$SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.component_health_observations'::regclass AND tgname = 'component_health_observations_append_only'$$, 'observations reject updates and deletes'); SELECT has_function('api', 'public_status_page_v1', ARRAY[]::text[], 'public status API exists'); SELECT has_function('api', 'component_health_observation_append_v1', ARRAY['jsonb']::text[], 'scoped observation writer exists');
CREATE FUNCTION pg_temp.health_access() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  org uuid := gen_random_uuid(); other_org uuid := gen_random_uuid(); client uuid := gen_random_uuid();
  staff uuid := gen_random_uuid(); limited uuid := gen_random_uuid(); tenant uuid := gen_random_uuid(); customer uuid := gen_random_uuid();
  suspended uuid := gen_random_uuid(); who text; actor uuid; target uuid; shared uuid; hidden uuid; foreign_id uuid; own_id uuid; result jsonb; args jsonb;
  component jsonb := '{"component_key":"health-check","name_en":"Health","name_ar":"صحة"}';
BEGIN
  INSERT INTO organizations(id,name,slug) SELECT id,'Health','health-'||id FROM unnest(ARRAY[org,other_org]) id;
  INSERT INTO clients(id,organization_id,name,slug,status) VALUES (client,org,'Health','health-'||client,'active');
  INSERT INTO users(id,organization_id,email,full_name,user_type,status,access_scope_type,access_scope_id)
  SELECT id,org,id||'@example.invalid',scope,kind,CASE WHEN id=suspended THEN 'suspended' ELSE 'active' END,scope,scope_id FROM (VALUES
    (staff,'platform','super_admin',NULL::uuid),(limited,'platform','driver',NULL),(suspended,'tenant','super_admin',NULL),
    (tenant,'tenant','super_admin',NULL),(customer,'client','super_admin',client)) u(id,scope,kind,scope_id);
  INSERT INTO component_health_registry(component_key,name_en,name_ar) VALUES ('hidden-check','Hidden','خاص') RETURNING id INTO hidden;
  INSERT INTO component_health_registry(organization_id,component_key,name_en,name_ar) VALUES (other_org,'foreign-check','Foreign','آخر') RETURNING id INTO foreign_id;
  INSERT INTO component_health_incidents(component_id,title_en,title_ar) SELECT id,'hidden-event','خاص' FROM unnest(ARRAY[hidden,foreign_id]) id;
  INSERT INTO component_health_maintenance(component_id,title_en,title_ar,starts_at,ends_at)
    SELECT id,'hidden-window','خاص',now(),now()+interval '1 hour' FROM unnest(ARRAY[hidden,foreign_id]) id;
  SET LOCAL ROLE authenticated;
  FOR actor,who IN VALUES (staff,'staff'),(tenant,'tenant'),(limited,'unprivileged platform'),(customer,'client'),
    (suspended,'suspended tenant'),(gen_random_uuid(),'missing user'),(NULL::uuid,'missing subject') LOOP
    PERFORM set_config('request.jwt.claim.sub',COALESCE(actor::text,''),true),
      set_config('request.jwt.claims',jsonb_build_object('sub',actor,'role','authenticated')::text,true);
    IF actor = suspended THEN RETURN NEXT ok(current_user_scope_type() IS NULL AND current_user_org_id() IS NULL,'suspended actor has no scope or organization'); END IF;
    IF actor = staff THEN
      shared := (api.component_health_registry_upsert_v1(component || '{"is_public":true}') ->> 'id')::uuid;
      RETURN NEXT ok(api.component_health_registry_list_v1()::text LIKE '%hidden-check%', 'authorized platform reads private globals');
      target := shared;
    ELSIF actor = tenant THEN
      own_id := (api.component_health_registry_upsert_v1(component || '{"component_key":"own-check"}') ->> 'id')::uuid;
      result := api.component_health_registry_list_v1();
      RETURN NEXT ok(result->'components' @> jsonb_build_array(jsonb_build_object('id',own_id,'organization_id',org))
        AND result->'components' @> '[{"component_key":"health-check","status":"down"}]', 'tenant reads own and published components');
      RETURN NEXT ok(result::text !~ ('hidden-|foreign-|internal-note|'||staff||'|'||shared), 'tenant gets no private rows, global IDs or observation details');
      FOR args IN SELECT component || x FROM unnest(ARRAY['{"organization_id":null}'::jsonb,'{"is_public":true}',jsonb_build_object('organization_id',other_org)]) x LOOP
        RETURN NEXT throws_ok(format('SELECT api.component_health_registry_upsert_v1(%L)',args),'42501',NULL,'tenant cannot publish or change scope');
      END LOOP;
      target := own_id;
    ELSE
      RETURN NEXT throws_ok('SELECT api.component_health_registry_list_v1()','42501',NULL,who||' cannot read');
      RETURN NEXT throws_ok(format('SELECT api.component_health_registry_upsert_v1(%L)',component),'42501',NULL,who||' cannot upsert');
    END IF;
    IF actor IN (staff,tenant) THEN
      args := jsonb_build_object('component_id',target,'title_en','Notice','title_ar','تنبيه','starts_at',now(),'ends_at',now()+interval '1 hour');
      RETURN NEXT is(api.component_health_observation_append_v1(args || '{"status":"down","metadata":{"internal-note":1}}')->>'status','down','scoped observation');
      RETURN NEXT is(api.component_health_incident_upsert_v1(args)->>'ok','true','scoped incident');
      RETURN NEXT is(api.component_health_maintenance_upsert_v1(args)->>'ok','true','scoped maintenance');
      IF actor = staff THEN CONTINUE; END IF;
    END IF;
    FOREACH target IN ARRAY ARRAY[shared,foreign_id,own_id] LOOP
      IF actor = tenant AND target = own_id THEN CONTINUE; END IF;
      args := jsonb_build_object('component_id',target,'status','down');
      RETURN NEXT throws_ok(format('SELECT api.component_health_observation_append_v1(%L)',args),'42501',NULL,who||' observation denied');
      RETURN NEXT throws_ok(format('SELECT api.component_health_incident_upsert_v1(%L)',args),'42501',NULL,who||' incident denied');
      RETURN NEXT throws_ok(format('SELECT api.component_health_maintenance_upsert_v1(%L)',args),'42501',NULL,who||' maintenance denied');
    END LOOP;
  END LOOP;
  SET LOCAL ROLE anon;
  result := api.public_status_page_v1();
  RESET ROLE;
  RETURN NEXT ok(result @> '{"components":[{"key":"health-check","status":"down"}],"active_incidents":[{"component_key":"health-check"}],"scheduled_maintenance":[{"component_key":"health-check"}]}', 'anon sees published updates');
  RETURN NEXT ok(result::text !~ ('hidden-|foreign-|own-check|internal-note|'||staff||'|'||shared), 'anonymous response omits private rows and IDs');
END; $$;
SELECT * FROM pg_temp.health_access();
SELECT * FROM finish(); ROLLBACK;
