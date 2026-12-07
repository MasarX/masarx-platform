BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT rolsuper, 'retirement checks use the normal non-superuser identity')
FROM pg_roles WHERE rolname=current_user;
SELECT ok(NOT EXISTS (SELECT FROM pg_extension WHERE extname='pg_net'), 'pg_net extension is not installed');
SELECT is(to_regnamespace('net'), NULL::regnamespace, 'net schema is absent');

-- The Supabase image installs these provider-owned routines even when the extension is absent.
-- A trigger that calls the provider webhook routine would still depend on the transport.
WITH provider_routines(signature, owner_name) AS (VALUES
  ('extensions.grant_pg_net_access()', 'supabase_admin'),
  ('supabase_functions.http_request()', 'supabase_functions_admin')
), routines AS MATERIALIZED (
  SELECT p.oid FROM pg_proc p
  WHERE p.prokind IN ('f','p','w')
    AND NOT EXISTS (
      SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid
        AND d.refclassid='pg_extension'::regclass AND d.deptype='e'
    )
    AND NOT EXISTS (
      SELECT FROM provider_routines f
      WHERE p.oid=to_regprocedure(f.signature) AND pg_get_userbyid(p.proowner)=f.owner_name
    )
), definitions(kind, name, definition) AS (
  SELECT 'routine', oid::regprocedure::text, pg_get_functiondef(oid) FROM routines
  UNION ALL
  SELECT 'view', oid::regclass::text, pg_get_viewdef(oid) FROM pg_class WHERE relkind IN ('v','m')
  UNION ALL
  SELECT 'default', format('%s.%I', d.adrelid::regclass, a.attname), pg_get_expr(d.adbin,d.adrelid)
  FROM pg_attrdef d JOIN pg_attribute a ON (a.attrelid,a.attnum)=(d.adrelid,d.adnum)
  UNION ALL
  SELECT 'policy', format('%s.%I', polrelid::regclass,polname),
    concat_ws(' ',pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))
  FROM pg_policy
  UNION ALL
  SELECT 'trigger', format('%s.%I',tgrelid::regclass,tgname),pg_get_triggerdef(oid)
  FROM pg_trigger
  UNION ALL
  SELECT 'cron job', jobname, command FROM cron.job
), offenders AS (
  SELECT kind, name FROM definitions WHERE definition ~* '\m"?net"?\s*\.'
  UNION
  SELECT 'trigger', format('%s.%I',tgrelid::regclass,tgname)
  FROM pg_trigger WHERE tgfoid=to_regprocedure('supabase_functions.http_request()')
)
SELECT is(COALESCE(array_agg(kind || ': ' || name ORDER BY kind, name), ARRAY[]::text[]), ARRAY[]::text[],
  'catalog definitions and cron jobs have no references to the retired schema')
FROM offenders;

SELECT ok(NOT EXISTS (
  SELECT FROM aclexplode(c.relacl) a
  WHERE a.grantee NOT IN (c.relowner, 'service_role'::regrole)
), 'only the owner and service role have direct ACLs on ' || c.oid::regclass)
FROM pg_class c WHERE c.oid IN ('public.outbound_calls'::regclass, 'public.outbound_request_id_seq'::regclass);
SELECT ok(NOT EXISTS (
  SELECT FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
  WHERE att.attrelid='public.outbound_calls'::regclass AND a.grantee NOT IN (
    'service_role'::regrole, (SELECT relowner FROM pg_class WHERE oid=att.attrelid)
  )
), 'worker queue has no column grants outside the owner and service role');

SELECT ok(NOT has_table_privilege(role, 'public.outbound_calls',
    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
  AND NOT has_any_column_privilege(role, 'public.outbound_calls', 'SELECT,INSERT,UPDATE,REFERENCES')
  AND NOT has_sequence_privilege(role, 'public.outbound_request_id_seq', 'SELECT,USAGE,UPDATE'),
  role || ' cannot read or mutate the queue, results or request IDs')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor']) role;

SELECT is(to_regclass('public.outbound_call_status_read_v1'), NULL::regclass,
  'Console status projection has no definer-rights view');
SELECT is(
  (SELECT pg_get_function_result(oid) FROM pg_proc WHERE oid='public.outbound_call_status_read_v1()'::regprocedure),
  'TABLE(id uuid, shipment_id uuid, target_id uuid, call_type text, template_id text, status text, response_status_code integer, error_message text)',
  'Console projection exposes only the previously used status fields');
SELECT ok(p.prosecdef AND p.provolatile='s' AND p.proowner='postgres'::regrole
  AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'],
  'Console status function is stable and uses a postgres definer with a fixed search path')
FROM pg_proc p WHERE p.oid='public.outbound_call_status_read_v1()'::regprocedure;
SELECT ok(NOT has_function_privilege(role, 'public.outbound_call_status_read_v1()', 'EXECUTE'),
  role || ' cannot execute the Console status function')
FROM unnest(ARRAY['anon','authenticated']) role;

SELECT ok((
  SELECT value ?& ARRAY['predecessor_seal','plan_before','plan_after']
    AND value->'removed' = jsonb_build_object('object_kind','relation','object_id','public.outbound_calls'::regclass::oid,
      'privilege','SELECT','column_name',NULL)
    AND value->'added' = jsonb_build_object('object_kind','function','object_id','public.outbound_call_status_read_v1()'::regprocedure::oid,
      'privilege','EXECUTE','column_name',NULL)
  FROM public.webhook_followup_readback_state_v1 WHERE key='outbound_status_readback_v1'
), 'webhook follow-up receipt records the exact outbound privilege replacement');
SELECT is(
  obj_description('public.webhook_followup_readback_state_v1'::regclass, 'pg_class'),
  (SELECT 'webhook_followup_readback_state_v1:sha256:' ||
      encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    FROM public.webhook_followup_readback_state_v1),
  'webhook follow-up receipt has a valid successor seal'
);
SELECT ok(
  (SELECT jsonb_agg(to_jsonb(p)) FROM public.ui_rpc_executor_privilege_plan_v1() p) @>
    (SELECT value FROM public.webhook_followup_readback_state_v1 WHERE key='plan_after'),
  'live executor plan contains the updated webhook follow-up plan'
);

SELECT ok(has_sequence_privilege(proowner, 'public.outbound_request_id_seq', 'USAGE'),
  'dispatcher owner retains nextval on the project request ID sequence')
FROM pg_proc WHERE oid='public.dispatch_api_request_v1(text,text,jsonb,jsonb,integer)'::regprocedure;

WITH routines(signature, allowed_roles) AS (VALUES
  ('public.dispatch_api_request_v1(text,text,jsonb,jsonb,integer)', ARRAY['service_role','edge_label_renderer_role']),
  ('public.call_api(text,text,jsonb,jsonb,integer)', ARRAY['service_role']),
  ('public.call_api_wait(text,text,jsonb,jsonb,integer,integer)', ARRAY['service_role','edge_label_renderer_role']),
  ('public.check_async_response(bigint)', ARRAY['service_role']),
  ('public.purge_log_retention_v1(jsonb,integer)', ARRAY['service_role']),
  ('public.outbound_call_status_read_v1()', ARRAY['ui_rpc_executor','service_role']),
  ('public.dispatch_outbound_call_inline(uuid,jsonb)', ARRAY['service_role']),
  ('public.claim_pending_edge_job_ids_v1(integer)', ARRAY['service_role','edge_api_caller_role']),
  ('public.claim_edge_job_by_id_v1(uuid)', ARRAY['service_role','edge_api_caller_role']),
  ('public.get_claimed_edge_job_call_spec_v1(uuid,uuid)', ARRAY['service_role','edge_api_caller_role']),
  ('public.mark_claimed_edge_job_success_v1(uuid,uuid,integer,jsonb,jsonb,integer)', ARRAY['service_role','edge_api_caller_role']),
  ('public.mark_claimed_edge_job_failure_v1(uuid,uuid,integer,jsonb,jsonb,text,integer)', ARRAY['service_role','edge_api_caller_role']),
  ('api.claim_pending_edge_job_ids_v1(integer)', ARRAY['service_role','edge_api_caller_role']),
  ('api.claim_edge_job_by_id_v1(uuid)', ARRAY['service_role','edge_api_caller_role']),
  ('api.get_claimed_edge_job_call_spec_v1(uuid,uuid)', ARRAY['service_role','edge_api_caller_role']),
  ('api.mark_claimed_edge_job_success_v1(uuid,uuid,integer,jsonb,jsonb,integer)', ARRAY['service_role','edge_api_caller_role']),
  ('api.mark_claimed_edge_job_failure_v1(uuid,uuid,integer,jsonb,jsonb,text,integer)', ARRAY['service_role','edge_api_caller_role']),
  ('public.post_outbound_wake_v1(text,boolean)', ARRAY[]::text[]),
  ('public.try_post_inline_outbound_wake_v1()', ARRAY[]::text[]),
  ('public.run_outbound_wake_sweep_v1()', ARRAY[]::text[])
)
SELECT ok(p.oid IS NOT NULL
  AND NOT EXISTS (
    SELECT FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
    WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner
      AND (a.grantee=0 OR NOT (pg_get_userbyid(a.grantee)=ANY(allowed_roles)))
  )
  AND NOT EXISTS (
    SELECT FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor']) role
    WHERE NOT role=ANY(allowed_roles) AND has_function_privilege(role,p.oid,'EXECUTE')
  )
  AND NOT EXISTS (
    SELECT FROM unnest(allowed_roles) role WHERE NOT has_function_privilege(role,p.oid,'EXECUTE')
  ), signature || ' is executable only by its expected owner and worker roles')
FROM routines LEFT JOIN pg_proc p ON p.oid=to_regprocedure(signature);

GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;
SELECT throws_ok(format('SET LOCAL ROLE %I; %s', role, statement), '42501', NULL,
  role || ' cannot ' || action)
FROM unnest(ARRAY['authenticated','ui_rpc_executor']) role
CROSS JOIN (VALUES
  ('enqueue a request', $$SELECT public.dispatch_api_request_v1('https://example.test/fixture')$$),
  ('read a result', $$SELECT public.check_async_response(-1)$$),
  ('read the base queue', $$SELECT response_body FROM public.outbound_calls LIMIT 0$$)
) AS command(action,statement);

SELECT * FROM finish();
ROLLBACK;
