BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(7);

SELECT ok(
  pg_get_expr(proargdefaults, 0) LIKE '%public.outbound_calls%'
    AND pg_get_expr(proargdefaults, 0) LIKE '%90 days%',
  'the shared retention job includes terminal outbound results for 90 days'
)
FROM pg_proc
WHERE oid = 'public.purge_log_retention_v1(jsonb,integer)'::regprocedure;

CREATE TEMP TABLE retention_ids (kind text PRIMARY KEY, id uuid NOT NULL);

SET LOCAL ROLE postgres;
SELECT gen_random_uuid() AS expired_id, gen_random_uuid() AS fresh_id, gen_random_uuid() AS pending_id \gset
INSERT INTO public.outbound_calls (
  id, call_type, target_type, target_id, method, url, body, response_body, status, completed_at
) VALUES
  (:'expired_id', 'provider_api', 'provider', gen_random_uuid(), 'POST',
   'https://example.test/expired', '{"fixture":"expired"}', '{"result":"expired"}', 'completed', now() - interval '91 days'),
  (:'fresh_id', 'provider_api', 'provider', gen_random_uuid(), 'POST',
   'https://example.test/fresh', '{"fixture":"fresh"}', '{"result":"fresh"}', 'completed', now() - interval '89 days'),
  (:'pending_id', 'provider_api', 'provider', gen_random_uuid(), 'POST',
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

SELECT * FROM finish();
ROLLBACK;
