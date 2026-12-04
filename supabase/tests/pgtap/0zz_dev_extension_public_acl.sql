BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(2);

\ir ../../../scripts/deploy/dev-extension-public-acl.sql
SELECT is((
  SELECT array_agg(entry->>'relation_name' ORDER BY entry->>'relation_name')
  FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
), ARRAY['cron.job_run_details', 'net._http_response', 'net.http_request_queue',
  'net.http_request_queue_id_seq'], 'catalog report names all four target relations');

SELECT ok(NOT EXISTS (
  SELECT FROM jsonb_array_elements(:'extension_public_acl_report'::jsonb) AS report(entry)
  WHERE jsonb_array_length(entry->'public_grants') <> (
    SELECT count(*)
    FROM pg_class AS c
    CROSS JOIN LATERAL aclexplode(c.relacl) AS a
    WHERE c.oid = to_regclass(entry->>'relation_name') AND a.grantee = 0
  )
), 'catalog report includes every PUBLIC privilege and excludes other grantees');

SELECT * FROM finish();
ROLLBACK;
