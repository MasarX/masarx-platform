BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(17);

\ir ../../../scripts/deploy/dev-extension-public-acl.sql
SELECT is((
  SELECT array_agg(entry->>'relation_name' ORDER BY (entry->>'relation_name') COLLATE "C")
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'relations') AS report(entry)
), ARRAY['cron.job_run_details', 'net._http_response', 'net.http_request_queue',
  'net.http_request_queue_id_seq'], 'catalog report names all four target relations');

SELECT ok(NOT EXISTS (
  SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'relations') AS report(entry)
  WHERE ARRAY(
    SELECT grant_row->>'privilege'
    FROM jsonb_array_elements(entry->'public_grants') AS grants(grant_row)
    ORDER BY 1
  ) IS DISTINCT FROM ARRAY(
    SELECT a.privilege_type
    FROM pg_class AS c
    CROSS JOIN LATERAL aclexplode(c.relacl) AS a
    WHERE c.oid = to_regclass(entry->>'relation_name') AND a.grantee = 0
    ORDER BY 1
  )
), 'catalog report includes every PUBLIC privilege and excludes other grantees');

SELECT ok(NOT EXISTS (
  SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'relations') AS report(entry)
  WHERE ARRAY(SELECT jsonb_object_keys(entry) ORDER BY 1) <>
    ARRAY['anon_schema_usage', 'authenticated_schema_usage', 'present', 'public_grants', 'relation_name']
    OR EXISTS (
      SELECT FROM jsonb_array_elements(entry->'public_grants') AS grants(grant_row)
      WHERE ARRAY(SELECT jsonb_object_keys(grant_row) ORDER BY 1) <> ARRAY['grantor', 'privilege']
        OR (grant_row->>'grantor' IN ('postgres', 'supabase_admin', 'other')) IS NOT TRUE
    )
), 'catalog report exposes only declared fields and grantor labels');

SELECT is((
  SELECT array_agg(entry->>'schema_name' ORDER BY entry->>'schema_name')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
), ARRAY['cron', 'net'], 'catalog report names both target schemas');

SELECT ok(NOT EXISTS (
  SELECT FROM jsonb_to_recordset(:'extension_public_acl_report'::jsonb->'schemas') AS s(
    schema_name text, owner text, migration_role_is_owner boolean,
    migration_role_is_owner_member boolean, migration_role_usage_grant_option boolean,
    usage_grants jsonb
  )
  LEFT JOIN pg_namespace AS n ON n.nspname = s.schema_name
  LEFT JOIN pg_roles AS r ON r.oid = n.nspowner
  WHERE s.owner IS DISTINCT FROM CASE
    WHEN n.oid IS NULL THEN NULL
    WHEN r.rolname IN ('postgres', 'supabase_admin', 'anon', 'authenticated', 'service_role') THEN r.rolname::text
    ELSE 'other'
  END
    OR s.migration_role_is_owner IS DISTINCT FROM (r.rolname = current_user)
    OR s.migration_role_is_owner_member IS DISTINCT FROM pg_has_role(current_user, n.nspowner, 'MEMBER')
    OR s.migration_role_usage_grant_option IS DISTINCT FROM has_schema_privilege(current_user, n.oid, 'USAGE WITH GRANT OPTION')
    OR jsonb_array_length(s.usage_grants) IS DISTINCT FROM (
      SELECT count(*) FROM aclexplode(n.nspacl) AS a WHERE a.privilege_type = 'USAGE'
    )
), 'catalog report matches schema owners, migration role flags and USAGE grant counts');

SELECT is(:'extension_public_acl_report'::jsonb->'extensions', (
  SELECT jsonb_agg(jsonb_build_object('extension_name', target, 'version', extversion) ORDER BY target)
  FROM (VALUES ('pg_cron'), ('pg_net')) AS targets(target)
  LEFT JOIN pg_extension ON extname = target
), 'catalog report matches both installed extension versions or their absence');

SELECT bag_eq(
  format($query$
    SELECT routine_name, prosecdef, anon_execute, authenticated_execute
    FROM jsonb_to_recordset(%L::jsonb) AS routines(
      routine_name name, prosecdef boolean, anon_execute boolean, authenticated_execute boolean
    )
  $query$, :'extension_public_acl_report'::jsonb->'net_routines'),
  $query$
    SELECT proname AS routine_name, prosecdef, has_function_privilege('anon', oid, 'EXECUTE') AS anon_execute,
      has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated_execute
    FROM pg_proc WHERE pronamespace = to_regnamespace('net')
  $query$,
  'catalog report matches every net routine and its execution flags'
);

SELECT ok(NOT EXISTS (SELECT FROM pg_extension WHERE extname='pg_net')
  AND :'extension_public_acl_report'::jsonb->'extensions' @> '[{"extension_name":"pg_net","version":null}]',
  'catalog report confirms the extension is absent');
SELECT ok(to_regnamespace('net') IS NULL
  AND :'extension_public_acl_report'::jsonb->'schemas' @> '[{"schema_name":"net","owner":null}]'
  AND :'extension_public_acl_report'::jsonb->'net_routines' = '[]'
  AND NOT EXISTS (
    SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'relations') AS r(entry)
    WHERE starts_with(entry->>'relation_name', 'net.') AND (entry->>'present')::boolean
  ), 'catalog report confirms the schema, relations and routines are absent');

-- Keep fixture role changes inside this transaction.
SET LOCAL ROLE postgres;
CREATE ROLE acl_report_reader NOLOGIN;
CREATE ROLE acl_report_unrelated NOLOGIN;
CREATE ROLE acl_report_member_only NOLOGIN;
CREATE ROLE acl_report_set_only NOLOGIN;
GRANT acl_report_reader, acl_report_member_only, acl_report_set_only, acl_report_unrelated
  TO postgres WITH INHERIT FALSE, SET TRUE;
GRANT acl_report_member_only TO acl_report_reader WITH INHERIT FALSE, SET FALSE;
GRANT acl_report_set_only TO acl_report_reader WITH INHERIT FALSE, SET TRUE;
GRANT acl_report_member_only TO acl_report_unrelated WITH INHERIT TRUE, SET TRUE;

-- Schema flags by role and schema:
--                 reader net  reader cron  set-only net  set-only cron  unrelated net  unrelated cron
-- Owner              T            F             F             F              F               F
-- Owner member       T            T             F             F              F               T
-- USAGE grant option T            F             T             F              F               T
CREATE SCHEMA acl_report_net AUTHORIZATION acl_report_reader;
CREATE SCHEMA acl_report_cron AUTHORIZATION acl_report_member_only;
SET LOCAL ROLE acl_report_member_only;
GRANT USAGE ON SCHEMA acl_report_cron TO acl_report_reader;
SET LOCAL ROLE acl_report_reader;
GRANT USAGE ON SCHEMA acl_report_net TO acl_report_set_only WITH GRANT OPTION;

-- Routine flags (prosecdef, anon EXECUTE, authenticated EXECUTE):
-- Definer TTF, definer without client grants TFF, invoker FFT.
CREATE FUNCTION acl_report_net.fixture_definer() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS 'SELECT 1';
CREATE FUNCTION acl_report_net.fixture_definer_no_client() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS 'SELECT 1';
CREATE FUNCTION acl_report_net.fixture_invoker() RETURNS integer
LANGUAGE sql SECURITY INVOKER AS 'SELECT 1';
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA acl_report_net FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acl_report_net.fixture_definer() TO anon;
GRANT EXECUTE ON FUNCTION acl_report_net.fixture_invoker() TO authenticated;
RESET ROLE;

CREATE SCHEMA acl_report_catalog;
-- Resolve fixture relation names through the catalog without extension schema USAGE.
-- The installed-catalog assertions above use PostgreSQL's native resolver.
CREATE FUNCTION acl_report_catalog.to_regclass(relation_name text) RETURNS regclass
LANGUAGE sql STABLE AS $$
  SELECT c.oid::regclass
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname || '.' || c.relname = relation_name
$$;

CREATE VIEW acl_report_catalog.pg_class AS
SELECT oid, relnamespace, ARRAY[
  '=a/postgres'::aclitem,
  '=r/service_role'::aclitem,
  '=w/supabase_admin'::aclitem,
  'anon=d/service_role'::aclitem
] AS relacl
FROM pg_catalog.pg_class WHERE oid = 'cron.job_run_details'::regclass;

-- Grant flags (grantable, grantor member, grantor SET) as the reader:
-- In ACL array order: FFF, FFF, FTF, FTT, TFF, FFF, FFF, FFF. Ignore the CREATE privilege.
CREATE VIEW acl_report_catalog.pg_namespace AS
SELECT oid, 'net'::name AS nspname, nspowner, ARRAY[
  '=U/acl_report_unrelated'::aclitem,
  '=U/postgres'::aclitem,
  'anon=U/acl_report_member_only'::aclitem,
  'authenticated=U/acl_report_set_only'::aclitem,
  'anon=U*/supabase_admin'::aclitem,
  'authenticated=U/service_role'::aclitem,
  'service_role=U/postgres'::aclitem,
  'postgres=CU/postgres'::aclitem
] AS nspacl
FROM pg_catalog.pg_namespace WHERE nspname = 'acl_report_net'
UNION ALL
SELECT oid, 'cron'::name, nspowner, NULL::aclitem[]
FROM pg_catalog.pg_namespace WHERE nspname = 'acl_report_cron';

GRANT USAGE ON SCHEMA acl_report_catalog TO acl_report_reader, acl_report_set_only, acl_report_unrelated;
GRANT SELECT ON acl_report_catalog.pg_class, acl_report_catalog.pg_namespace
  TO acl_report_reader, acl_report_set_only, acl_report_unrelated;
GRANT EXECUTE ON FUNCTION acl_report_catalog.to_regclass(text)
  TO acl_report_reader, acl_report_set_only, acl_report_unrelated;

SET LOCAL search_path TO acl_report_catalog, pg_catalog, public, extensions;
\ir ../../../scripts/deploy/dev-extension-public-acl.sql
SELECT is((
  SELECT entry->'public_grants'
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'relations') AS report(entry)
  WHERE entry->>'relation_name' = 'cron.job_run_details'
), '[
  {"privilege":"INSERT","grantor":"postgres"},
  {"privilege":"SELECT","grantor":"other"},
  {"privilege":"UPDATE","grantor":"supabase_admin"}
]'::jsonb, 'catalog report labels each PUBLIC grantor and excludes named grantees');

SELECT is((
  SELECT jsonb_agg(grant_row - 'migration_role_is_grantor_member' - 'migration_role_can_set_grantor'
    ORDER BY (grant_row->>'grantee') COLLATE "C", (grant_row->>'grantor') COLLATE "C")
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
  CROSS JOIN LATERAL jsonb_array_elements(entry->'usage_grants') AS grants(grant_row)
  WHERE entry->>'schema_name' = 'net'
), '[
  {"grantee":"PUBLIC","grantor":"other","is_grantable":false},
  {"grantee":"PUBLIC","grantor":"postgres","is_grantable":false},
  {"grantee":"anon","grantor":"other","is_grantable":false},
  {"grantee":"anon","grantor":"supabase_admin","is_grantable":true},
  {"grantee":"authenticated","grantor":"other","is_grantable":false},
  {"grantee":"authenticated","grantor":"service_role","is_grantable":false},
  {"grantee":"other","grantor":"postgres","is_grantable":false},
  {"grantee":"service_role","grantor":"postgres","is_grantable":false}
]'::jsonb, 'catalog report labels each schema USAGE entry and its grant option');

SELECT is((
  SELECT jsonb_build_array(grant_row->'migration_role_is_grantor_member',
    grant_row->'migration_role_can_set_grantor')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
  CROSS JOIN LATERAL jsonb_array_elements(entry->'usage_grants') AS grants(grant_row)
  WHERE entry->>'schema_name' = 'net'
    AND grant_row->>'grantee' = 'other' AND grant_row->>'grantor' = 'postgres'
), '[true,true]'::jsonb, 'catalog report identifies the fixture session role as its own grantor');

SET LOCAL ROLE acl_report_reader;
\ir ../../../scripts/deploy/dev-extension-public-acl.sql
RESET ROLE;

SELECT is((
  SELECT jsonb_agg(jsonb_build_array(grant_row->'grantee', grant_row->'grantor',
    grant_row->'is_grantable',
    grant_row->'migration_role_is_grantor_member', grant_row->'migration_role_can_set_grantor')
    ORDER BY (grant_row->>'grantee') COLLATE "C", (grant_row->>'grantor') COLLATE "C")
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
  CROSS JOIN LATERAL jsonb_array_elements(entry->'usage_grants') AS grants(grant_row)
  WHERE entry->>'schema_name' = 'net'
), '[
  ["PUBLIC","other",false,false,false],
  ["PUBLIC","postgres",false,false,false],
  ["anon","other",false,true,false],
  ["anon","supabase_admin",true,false,false],
  ["authenticated","other",false,true,true],
  ["authenticated","service_role",false,false,false],
  ["other","postgres",false,false,false],
  ["service_role","postgres",false,false,false]
]'::jsonb, 'catalog report distinguishes all three flags on fixture USAGE grants');

SELECT is((
  SELECT jsonb_agg(jsonb_build_array(entry->'schema_name', entry->'migration_role_is_owner',
    entry->'migration_role_is_owner_member', entry->'migration_role_usage_grant_option')
    ORDER BY entry->>'schema_name')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
), '[["cron",false,true,false],["net",true,true,true]]'::jsonb,
  'catalog report distinguishes schema ownership from membership without inheritance or SET');

SELECT is(:'extension_public_acl_report'::jsonb->'net_routines', '[
  {"routine_name":"fixture_definer","prosecdef":true,"anon_execute":true,"authenticated_execute":false},
  {"routine_name":"fixture_definer_no_client","prosecdef":true,"anon_execute":false,"authenticated_execute":false},
  {"routine_name":"fixture_invoker","prosecdef":false,"anon_execute":false,"authenticated_execute":true}
]'::jsonb, 'catalog report distinguishes security mode and execution flags for all three fixture routines');

SET LOCAL ROLE acl_report_set_only;
\ir ../../../scripts/deploy/dev-extension-public-acl.sql
RESET ROLE;

SELECT is((
  SELECT jsonb_agg(jsonb_build_array(entry->'schema_name', entry->'migration_role_is_owner',
    entry->'migration_role_is_owner_member', entry->'migration_role_usage_grant_option')
    ORDER BY entry->>'schema_name')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
), '[["cron",false,false,false],["net",false,false,true]]'::jsonb,
  'catalog report distinguishes an independent USAGE grant option from schema ownership and membership');

SET LOCAL ROLE acl_report_unrelated;
\ir ../../../scripts/deploy/dev-extension-public-acl.sql
RESET ROLE;

SELECT is((
  SELECT jsonb_agg(jsonb_build_array(entry->'schema_name', entry->'migration_role_is_owner',
    entry->'migration_role_is_owner_member', entry->'migration_role_usage_grant_option')
    ORDER BY entry->>'schema_name')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb->'schemas') AS report(entry)
), '[["cron",false,true,true],["net",false,false,false]]'::jsonb,
  'catalog report distinguishes schema ownership from inherited privileges and SET');

SELECT * FROM finish();
ROLLBACK;
