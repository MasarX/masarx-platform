-- Rollback-only extension ACL and canonical consumer checks; run as NOSUPERUSER postgres.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();
SELECT ok(NOT rolsuper,'extension consumer verification uses the normal non-superuser identity')
  FROM pg_roles WHERE rolname=current_user;
SELECT is((SELECT count(*) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.oid=ANY(ARRAY['net._http_response'::regclass,'net.http_request_queue'::regclass])
    AND a.grantee=0),0::bigint,'pg_net queues and responses have no PUBLIC ACL');
SELECT ok(NOT has_table_privilege('ui_rpc_executor',relation,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  AND NOT has_any_column_privilege('ui_rpc_executor',relation,'INSERT,UPDATE,REFERENCES'),
  relation::text || ' remains outside executor access')
FROM unnest(ARRAY['net._http_response'::regclass,'net.http_request_queue'::regclass]) relation;
SELECT ok(NOT has_schema_privilege(role,'cron','USAGE')
  AND NOT has_schema_privilege(role,'cron','CREATE'),
  role || ' has no cron schema access')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor']) role;
SELECT ok(NOT has_schema_privilege('public','cron','USAGE') AND NOT EXISTS (
    SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
    WHERE n.nspname='cron' AND a.grantee=0 AND a.privilege_type IN ('USAGE','CREATE')),
  'PUBLIC has no cron schema access');

-- Give postgres SET access to the executor only inside throws_ok's subtransaction.
-- Both the temporary membership and role switch roll back on either error path.
SELECT throws_ok(format($sql$
  DO $probe$
  BEGIN
    IF %L = 'ui_rpc_executor' THEN
      GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;
    END IF;
    SET LOCAL ROLE %I;
    DELETE FROM cron.job_run_details WHERE FALSE;
    RAISE EXCEPTION 'cron history DELETE unexpectedly succeeded';
  END;
  $probe$;
$sql$,role,role), '42501', 'permission denied for schema cron',
  role || ' is denied cron history DELETE')
FROM unnest(ARRAY['ui_rpc_executor','anon','authenticated']) role;
SELECT is(current_user,'postgres'::name,'cron DELETE probes preserve the postgres role');

SELECT ok(NOT has_table_privilege('ui_rpc_executor','cron.job_run_details','INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
  AND NOT has_any_column_privilege('ui_rpc_executor','cron.job_run_details','INSERT,UPDATE,REFERENCES'),
  'cron history grants no executor writes besides the separately checked DELETE');
SELECT ok(NOT EXISTS (
    SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE c.oid='cron.job_run_details'::regclass AND a.privilege_type='DELETE'
      AND a.grantee<>0 AND pg_has_role('ui_rpc_executor',a.grantee,'USAGE')),
  'cron history grants no direct or inherited executor DELETE');
-- Match the executor ACL guard and require removal once postgres can act as the owner.
SELECT ok(NOT has_table_privilege('ui_rpc_executor',c.oid,'DELETE') OR (
    c.relowner='supabase_admin'::regrole AND NOT pg_has_role(current_user,c.relowner,'USAGE')
    AND COALESCE((
      SELECT bool_and(a.grantor=c.relowner AND NOT a.is_grantable)
      FROM aclexplode(c.relacl) a WHERE a.grantee=0 AND a.privilege_type='DELETE'
    ),FALSE)),
  'cron history executor DELETE can only come from the non-revocable provider default')
FROM pg_class c WHERE c.oid='cron.job_run_details'::regclass;
SELECT ok(has_table_privilege('postgres','cron.job_run_details','DELETE'),
  'existing explicit cron maintenance DELETE remains available');
SELECT ok(NOT has_table_privilege(role,relation,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  role || ' does not acquire direct writes to ' || relation::text)
FROM unnest(ARRAY['anon','authenticated','service_role']) role
CROSS JOIN unnest(ARRAY['net._http_response'::regclass,'net.http_request_queue'::regclass]) relation;
SELECT ok(c.relowner=e.extowner,c.oid::regclass::text || ' keeps the existing extension owner')
FROM pg_class c JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=c.oid
  AND d.deptype='e' AND d.refclassid='pg_extension'::regclass
JOIN pg_extension e ON e.oid=d.refobjid
WHERE c.oid=ANY(ARRAY['net._http_response'::regclass,'net.http_request_queue'::regclass,'cron.job_run_details'::regclass]);
SELECT is((SELECT count(*) FROM aclexplode((SELECT relacl FROM pg_class
  WHERE oid=pg_get_serial_sequence('net.http_request_queue','id')::regclass)) a WHERE a.grantee=0),
  0::bigint,'request-id sequence has no PUBLIC ACL');
SELECT ok(NOT has_sequence_privilege('ui_rpc_executor',pg_get_serial_sequence('net.http_request_queue','id'),'USAGE,UPDATE'),
  'executor cannot advance or reset request identities');
SELECT ok(has_sequence_privilege(pg_get_userbyid(proowner),
    pg_get_serial_sequence('net.http_request_queue','id'),'USAGE'),
  'canonical dispatcher owner retains nextval')
FROM pg_proc WHERE oid='public.dispatch_api_request_v1(text,text,jsonb,jsonb,integer)'::regprocedure;
CREATE TEMP TABLE extension_worker_role AS
  SELECT COALESCE(NULLIF(current_setting('pg_net.username',TRUE),''),pg_get_userbyid(extowner)) AS name
  FROM pg_extension WHERE extname='pg_net';
SELECT ok(has_table_privilege(name,'net.http_request_queue','SELECT')
  AND has_table_privilege(name,'net.http_request_queue','DELETE')
  AND has_table_privilege(name,'net._http_response','SELECT')
  AND has_table_privilege(name,'net._http_response','INSERT')
  AND has_table_privilege(name,'net._http_response','DELETE'),
  'configured pg_net worker retains queue and response lifecycle privileges') FROM extension_worker_role;
SELECT lives_ok('DELETE FROM net.http_request_queue WHERE FALSE','worker queue DELETE remains executable');
SELECT lives_ok('DELETE FROM net._http_response WHERE FALSE','worker response DELETE remains executable');
SELECT lives_ok('DELETE FROM cron.job_run_details WHERE FALSE','cron maintenance DELETE remains executable');

-- Exercise the leased consumer against uncommitted fixture requests.
CREATE FUNCTION pg_temp.check_extension_dispatch_consumers() RETURNS SETOF text LANGUAGE plpgsql AS $consumers$
DECLARE
  v_method text; v_id bigint; v_error text;
  v_url text := concat('https', '://', gen_random_uuid(), '.', 'invalid', '/extension-acl-fixture');
  v_headers jsonb := '{"accept":"application/json","x-request-id":"fixture"}';
  v_body jsonb := '{"fixture":true}';
  v_poll jsonb;
BEGIN
  FOREACH v_method IN ARRAY ARRAY['GET','POST','DELETE','PUT','PATCH'] LOOP
    v_id:=NULL; v_error:=NULL;
    SET LOCAL ROLE service_role;
    BEGIN
      v_id:=public.dispatch_api_request_v1(v_url,v_method,
        v_headers,v_body,1);
      v_poll := public.check_async_response(v_id);
    EXCEPTION WHEN OTHERS THEN v_error:=SQLSTATE || ': ' || SQLERRM;
    END;
    RESET ROLE;
    RETURN NEXT ok(v_id IS NOT NULL AND v_error IS NULL,
      'service canonical ' || v_method || ' dispatch and response lookup survive PUBLIC revoke' || COALESCE(': ' || v_error,''));
    RETURN NEXT ok(v_id < 0 AND v_poll = '{"completed":false,"status":null,"headers":{},"body":{}}'::jsonb
      AND EXISTS (SELECT FROM public.outbound_calls
        WHERE sql_request_id = v_id AND url = v_url AND method = v_method AND headers = v_headers AND body = v_body
          AND status = 'pending_edge' AND edge_lease_token IS NULL AND lease_expires_at IS NULL
          AND context#>>'{edge_dispatch,timeout_seconds}' = '1')
      AND NOT EXISTS (SELECT FROM net.http_request_queue WHERE url = v_url),
      v_method || ' queues one leased request with the exact approved spec and no legacy request');
  END LOOP;
END;
$consumers$;
SELECT * FROM pg_temp.check_extension_dispatch_consumers();
CREATE TEMP TABLE extension_dispatch_baseline AS SELECT
  (SELECT count(*) FROM net.http_request_queue) AS net_total,
  (SELECT count(*) FROM public.outbound_calls) AS edge_total;
SELECT throws_ok(format('SELECT public.dispatch_api_request_v1(%L, %L, %L::jsonb, %L::jsonb, 1)',
    concat('https', '://', gen_random_uuid(), '.', 'invalid', '/extension-acl-refusal'), 'POST',
    jsonb_build_object('authorization', gen_random_uuid()::text), '{}'),
  '22023', 'outbound_credential_headers_refused', 'the definer transport refuses credential headers');
SELECT ok((SELECT count(*) FROM net.http_request_queue) = net_total
  AND (SELECT count(*) FROM public.outbound_calls) = edge_total,
  'the rejected credential creates neither a leased nor a legacy request') FROM extension_dispatch_baseline;
SELECT finish();
ROLLBACK;
