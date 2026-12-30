BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(12);

SELECT ok(
  pg_get_expr(proargdefaults, 0) LIKE '%public.outbound_calls%'
    AND pg_get_expr(proargdefaults, 0) LIKE '%90 days%',
  'the shared retention job includes terminal outbound results for 90 days'
)
FROM pg_proc
WHERE oid = 'public.purge_log_retention_v1(jsonb,integer)'::regprocedure;

CREATE TEMP TABLE retention_ids (kind text PRIMARY KEY, id uuid NOT NULL);

SET LOCAL ROLE postgres;
SELECT gen_random_uuid() AS fixture_org, gen_random_uuid() AS fixture_provider,
       gen_random_uuid() AS expired_id, gen_random_uuid() AS fresh_id, gen_random_uuid() AS pending_id \gset
INSERT INTO public.organizations (id, name, slug)
VALUES (:'fixture_org', 'Outbound retention fixture', 'outbound-retention-' || :'fixture_org')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.providers (id, organization_id, name, provider_type)
VALUES (:'fixture_provider', :'fixture_org', 'Outbound retention provider', 'http')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.outbound_calls (
  id, call_type, target_type, target_id, method, url, body, response_body, status, completed_at
) VALUES
  (:'expired_id', 'provider_api', 'provider', :'fixture_provider', 'POST',
   'https://example.test/expired', '{"fixture":"expired"}', '{"result":"expired"}', 'completed', now() - interval '91 days'),
  (:'fresh_id', 'provider_api', 'provider', :'fixture_provider', 'POST',
   'https://example.test/fresh', '{"fixture":"fresh"}', '{"result":"fresh"}', 'completed', now() - interval '89 days'),
  (:'pending_id', 'provider_api', 'provider', :'fixture_provider', 'POST',
   'https://example.test/pending', '{"fixture":"pending"}', NULL, 'pending_edge', NULL)
;
INSERT INTO retention_ids VALUES
  ('expired', :'expired_id'), ('fresh', :'fresh_id'), ('pending', :'pending_id');
RESET ROLE;

SELECT lives_ok($$SELECT public.purge_log_retention_v1()$$,
  'the service retention job runs against the outbound result target');

SELECT is((SELECT count(*) FROM public.outbound_calls o JOIN retention_ids i ON i.id = o.id
  WHERE i.kind = 'expired'), 0::bigint, 'expired terminal result is purged');
SELECT is((SELECT count(*) FROM public.outbound_calls o JOIN retention_ids i ON i.id = o.id
  WHERE i.kind = 'fresh'), 1::bigint, 'fresh terminal result is retained');
SELECT is((SELECT count(*) FROM public.outbound_calls o JOIN retention_ids i ON i.id = o.id
  WHERE i.kind = 'pending'), 1::bigint, 'active leased-worker job is retained');
SELECT is((SELECT response_body FROM public.outbound_calls o JOIN retention_ids i ON i.id = o.id
  WHERE i.kind = 'fresh'), '{"result":"fresh"}'::jsonb,
  'fresh worker response remains readable');
SELECT is((SELECT body FROM public.outbound_calls o JOIN retention_ids i ON i.id = o.id
  WHERE i.kind = 'pending'), '{"fixture":"pending"}'::jsonb,
  'pending worker payload remains intact');

-- The purge finds expired rows through an index that holds finished calls only.
SELECT is(
  (SELECT regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING ', '')
     FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.outbound_calls_perf_idx_completed_at')
      AND i.indrelid = 'public.outbound_calls'::regclass
      AND i.indisvalid AND i.indisready AND NOT i.indisunique),
  'btree (completed_at) WHERE (completed_at IS NOT NULL)',
  'the retention index covers finished calls by completion time'
);

CREATE FUNCTION pg_temp.retention_scan_plan() RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_line text;
  v_plan text := '';
BEGIN
  FOR v_line IN EXECUTE
    'EXPLAIN (COSTS OFF) SELECT tableoid, ctid FROM public.outbound_calls WHERE completed_at < now() - $1::interval LIMIT $2'
    USING '90 days', 50000
  LOOP
    v_plan := v_plan || v_line || E'\n';
  END LOOP;
  RETURN v_plan;
END;
$$;
-- The test table is tiny, so rule out the full read that is cheaper only at this size.
SET LOCAL enable_seqscan = off;
SELECT matches(pg_temp.retention_scan_plan(),
  'outbound_calls_perf_idx_completed_at[^\n]*\n(.*\n)*.*Index Cond: \(completed_at <',
  'the retention job condition is answered by the index');
RESET enable_seqscan;

SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.outbound_calls'::regclass),
  'row security stays on for outbound calls');
SELECT ok(NOT has_table_privilege('anon', 'public.outbound_calls', 'SELECT,INSERT,UPDATE,DELETE'),
  'anonymous callers still have no access to outbound calls');
SELECT ok(NOT has_table_privilege('authenticated', 'public.outbound_calls', 'SELECT,INSERT,UPDATE,DELETE'),
  'signed-in callers still have no direct access to outbound calls');

SELECT * FROM finish();
ROLLBACK;
