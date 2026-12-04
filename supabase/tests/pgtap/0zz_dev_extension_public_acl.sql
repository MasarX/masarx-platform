BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(4);

\ir ../../../scripts/deploy/dev-extension-public-acl.sql
SELECT is((
  SELECT array_agg(entry->>'relation_name' ORDER BY (entry->>'relation_name') COLLATE "C")
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
), ARRAY['cron.job_run_details', 'net._http_response', 'net.http_request_queue',
  'net.http_request_queue_id_seq'], 'catalog report names all four target relations');

SELECT ok(NOT EXISTS (
  SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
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
  SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
  WHERE ARRAY(SELECT jsonb_object_keys(entry) ORDER BY 1) <>
    ARRAY['anon_schema_usage', 'authenticated_schema_usage', 'present', 'public_grants', 'relation_name']
    OR EXISTS (
      SELECT FROM jsonb_array_elements(entry->'public_grants') AS grants(grant_row)
      WHERE ARRAY(SELECT jsonb_object_keys(grant_row) ORDER BY 1) <> ARRAY['grantor', 'privilege']
        OR (grant_row->>'grantor' IN ('postgres', 'supabase_admin', 'other')) IS NOT TRUE
    )
), 'catalog report exposes only declared fields and grantor labels');

-- Exercise the report with a synthetic ACL without changing extension privileges.
CREATE TEMP VIEW pg_class AS
SELECT oid, relnamespace, ARRAY[
  makeaclitem(0, 'postgres'::regrole::oid, 'INSERT', false),
  makeaclitem(0, 'service_role'::regrole::oid, 'SELECT', false),
  makeaclitem(0, 'supabase_admin'::regrole::oid, 'UPDATE', false),
  makeaclitem('anon'::regrole::oid, 'service_role'::regrole::oid, 'DELETE', false)
] AS relacl
FROM pg_catalog.pg_class WHERE oid = 'net._http_response'::regclass;

SET LOCAL search_path TO pg_temp, pg_catalog, public, extensions;
\ir ../../../scripts/deploy/dev-extension-public-acl.sql
SELECT is((
  SELECT entry->'public_grants'
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
  WHERE entry->>'relation_name' = 'net._http_response'
), '[
  {"privilege":"INSERT","grantor":"postgres"},
  {"privilege":"SELECT","grantor":"other"},
  {"privilege":"UPDATE","grantor":"supabase_admin"}
]'::jsonb, 'catalog report labels each PUBLIC grantor and excludes named grantees');

SELECT * FROM finish();
ROLLBACK;
