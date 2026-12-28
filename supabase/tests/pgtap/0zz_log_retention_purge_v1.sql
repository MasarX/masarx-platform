-- Test file: 0zz_log_retention_purge_v1.sql
-- Purpose: verify the production log-retention purge contract and audit suppression.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(34);

SELECT has_function(
  'public',
  'purge_log_retention_v1',
  ARRAY['jsonb', 'integer'],
  'purge_log_retention_v1(jsonb, integer) exists'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.purge_log_retention_v1(jsonb,integer)', 'EXECUTE'),
  'anon cannot execute purge_log_retention_v1'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.purge_log_retention_v1(jsonb,integer)', 'EXECUTE'),
  'authenticated cannot execute purge_log_retention_v1'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE n.nspname = 'public'
      AND p.proname = 'purge_log_retention_v1'
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  ),
  'PUBLIC cannot execute purge_log_retention_v1'
);
SELECT ok(
  has_function_privilege('service_role', 'public.purge_log_retention_v1(jsonb,integer)', 'EXECUTE'),
  'service_role can execute purge_log_retention_v1'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM cron.job
    WHERE jobname = 'log_retention_purge_hourly'
      AND schedule = '17 * * * *'
      AND command = 'SELECT public.purge_log_retention_v1()'
  ),
  'hourly log-retention cron job is scheduled at minute 17'
);

SELECT ok(
  (SELECT audit_enabled IS FALSE FROM public.table_contracts
   WHERE table_schema = 'public' AND table_name = 'cron_config'),
  'cron_config auditing is disabled'
);
SELECT ok(
  (SELECT audit_enabled IS FALSE FROM public.table_contracts
   WHERE table_schema = 'public' AND table_name = 'request_contexts'),
  'request_contexts auditing is disabled'
);
SELECT ok(
  (SELECT audit_enabled IS FALSE FROM public.table_contracts
   WHERE table_schema = 'public' AND table_name = 'worker_registry'),
  'worker_registry auditing is disabled'
);

SELECT is(
  (SELECT proconfig
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'purge_log_retention_v1'),
  ARRAY['search_path=pg_catalog, pg_temp', 'lock_timeout=5s']::text[],
  'purge function proconfig is exact'
);

CREATE FUNCTION pg_temp.purge_default_arguments() RETURNS TABLE(targets jsonb, batch integer)
LANGUAGE plpgsql AS $$
DECLARE defaults text;
BEGIN
  SELECT pg_get_expr(proargdefaults, 0) INTO STRICT defaults
  FROM pg_proc WHERE oid='public.purge_log_retention_v1(jsonb,integer)'::regprocedure;
  RETURN QUERY EXECUTE 'SELECT ' || defaults;
END;
$$;
SELECT diag('purge catalog defaults: ' || pg_get_expr(proargdefaults, 0))
FROM pg_proc WHERE oid='public.purge_log_retention_v1(jsonb,integer)'::regprocedure;
SELECT is(
  (SELECT jsonb_build_object('targets',targets,'batch',batch) FROM pg_temp.purge_default_arguments()),
  jsonb_build_object('targets','[{"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"}, {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"}, {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"}, {"rel":"public.outbound_calls","ts":"completed_at","keep":"90 days"}, {"rel":"public.intake_auth_rejections","ts":"occurred_at","keep":"90 days"}, {"rel":"public.api_call_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.webhook_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.ops_alerts","ts":"created_at","keep":"90 days"}, {"rel":"public.provider_health_logs","ts":"created_at","keep":"90 days"}]'::jsonb,'batch',50000),
  'purge function defaults are semantically exact'
);

CREATE TEMP TABLE purge_behavior (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
INSERT INTO purge_behavior VALUES
  (1, now() - interval '8 days'),
  (2, now() - interval '1 day');
CREATE TEMP TABLE purge_behavior_result AS
SELECT public.purge_log_retention_v1(
  '[{"rel":"pg_temp.purge_behavior","ts":"ts","keep":"7 days"}]'::jsonb
) AS value;
SELECT is((SELECT value->'pg_temp.purge_behavior'->>'deleted' FROM purge_behavior_result), '1', 'purge deletes one expired row');
SELECT is((SELECT count(*)::integer FROM purge_behavior WHERE ts < now() - interval '7 days'), 0, 'purge removes the old row');
SELECT is((SELECT count(*)::integer FROM purge_behavior WHERE ts >= now() - interval '7 days'), 1, 'purge keeps the recent row');

SELECT throws_ok(
  $$SELECT public.purge_log_retention_v1('[]'::jsonb, 0)$$,
  'P0001',
  'p_batch must be >= 1',
  'p_batch < 1 is rejected'
);

-- Refused intake requests: append-only, and the purge is the only way out after 90 days.
CREATE TEMP TABLE purge_rejections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), age interval NOT NULL);
INSERT INTO purge_rejections(age) VALUES ('91 days'), ('90 days'), ('1 day');
INSERT INTO public.intake_auth_rejections(id, service, surface, credential_kind, failure_code, http_status, occurred_at)
SELECT id, 'api_gateway', 'api_gateway', 'source_token', 'unauthorized', 401, now() - age FROM purge_rejections;
SELECT throws_ok($$DELETE FROM public.intake_auth_rejections WHERE id IN (SELECT id FROM purge_rejections WHERE age <= interval '90 days')$$,
  '2F003', NULL, 'a refused request cannot be deleted within 90 days');
SELECT throws_ok($$UPDATE public.intake_auth_rejections SET failure_message = 'changed' WHERE id IN (SELECT id FROM purge_rejections WHERE age > interval '90 days')$$,
  '2F003', NULL, 'and cannot be changed at any age');
CREATE TEMP TABLE purge_rejections_result AS SELECT public.purge_log_retention_v1() -> 'public.intake_auth_rejections' AS value;
SELECT is((SELECT value->'errors' FROM purge_rejections_result), '[]'::jsonb, 'the hourly purge may delete older ones');
SELECT is((SELECT array_agg(p.age::text ORDER BY p.age) FROM purge_rejections p JOIN public.intake_auth_rejections r ON r.id = p.id), ARRAY['1 day', '90 days'],
  'only the one older than 90 days is gone');
SET LOCAL session_replication_role = replica;
INSERT INTO public.webhook_source_token_history(source_id, organization_id, retired_auth_token_hash, retired_reason, retired_at, created_at)
SELECT id, id, 'synthetic', 'rotated', now() - interval '1 year', now() - interval '1 year' FROM purge_rejections WHERE age = interval '91 days';
SET LOCAL session_replication_role = origin;
SELECT throws_ok($$DELETE FROM public.webhook_source_token_history WHERE source_id IN (SELECT id FROM purge_rejections)$$,
  '2F003', NULL, 'the history of webhook tokens cannot be deleted at any age');

CREATE TEMP TABLE purge_batch (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
INSERT INTO purge_batch VALUES
  (1, now() - interval '8 days'),
  (2, now() - interval '8 days');
CREATE TEMP TABLE purge_batch_result AS
SELECT public.purge_log_retention_v1(
  '[{"rel":"pg_temp.purge_batch","ts":"ts","keep":"7 days"}]'::jsonb,
  1
) AS value;
SELECT is((SELECT value->'pg_temp.purge_batch'->>'deleted' FROM purge_batch_result), '1', 'p_batch limits one target run');
SELECT is((SELECT count(*)::integer FROM purge_batch), 1, 'p_batch leaves one expired row for the next run');

CREATE TEMP TABLE purge_parent (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
CREATE TEMP TABLE purge_child (
  parent_id integer NOT NULL REFERENCES purge_parent(id)
);
CREATE TEMP TABLE purge_other (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
INSERT INTO purge_parent VALUES
  (1, now() - interval '8 days'),
  (2, now() - interval '8 days');
INSERT INTO purge_child VALUES (1);
INSERT INTO purge_other VALUES (1, now() - interval '8 days');
CREATE TEMP TABLE purge_isolation_result AS
SELECT public.purge_log_retention_v1(
  '[{"rel":"pg_temp.purge_parent","ts":"ts","keep":"7 days"}, {"rel":"pg_temp.purge_other","ts":"ts","keep":"7 days"}]'::jsonb
) AS value;
SELECT is((SELECT value->'pg_temp.purge_parent'->>'skipped_fk' FROM purge_isolation_result), '1', 'foreign-key target records one skipped row and does not abort the run');
SELECT is((SELECT value->'pg_temp.purge_parent'->>'deleted' FROM purge_isolation_result), '1', 'foreign-key target still deletes unreferenced expired rows');
SELECT is((SELECT value->'pg_temp.purge_other'->>'deleted' FROM purge_isolation_result), '1', 'other targets still purge after a foreign-key failure');
SELECT is((SELECT count(*)::integer FROM purge_parent), 1, 'foreign-key protected row remains');
SELECT is((SELECT count(*)::integer FROM purge_other), 0, 'independent target row is deleted');

CREATE TEMP TABLE purge_bounded_parent (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
CREATE TEMP TABLE purge_bounded_child (
  parent_id integer NOT NULL REFERENCES purge_bounded_parent(id)
);
INSERT INTO purge_bounded_parent VALUES
  (1, now() - interval '8 days'),
  (2, now() - interval '8 days'),
  (3, now() - interval '8 days');
INSERT INTO purge_bounded_child VALUES (1), (2), (3);
CREATE TEMP TABLE purge_bounded_result AS
SELECT public.purge_log_retention_v1(
  '[{"rel":"pg_temp.purge_bounded_parent","ts":"ts","keep":"7 days"}]'::jsonb,
  2
) AS value;
SELECT is((SELECT value->'pg_temp.purge_bounded_parent'->>'skipped_fk' FROM purge_bounded_result), '2', 'foreign-key fallback visits at most p_batch protected rows');
SELECT is((SELECT value->'pg_temp.purge_bounded_parent'->>'deleted' FROM purge_bounded_result), '0', 'fully referenced batch makes no deletion progress');
SELECT is((SELECT value->'pg_temp.purge_bounded_parent'->'errors' FROM purge_bounded_result), '[]'::jsonb, 'typed fallback row identifiers produce no diagnostic errors');
SELECT is((SELECT count(*)::integer FROM purge_bounded_parent), 3, 'bounded fallback preserves every protected row');
SELECT is(
  public.purge_log_retention_v1('[{"rel":"pg_temp.purge_other","ts":"ts","keep":"7 days"}]'::jsonb, 2)
    ->'pg_temp.purge_other',
  '{"deleted":0,"skipped_fk":0,"errors":[]}'::jsonb,
  'empty target returns zero progress without accessing an unassigned row'
);

CREATE TEMP TABLE purge_after_missing (
  id integer PRIMARY KEY,
  ts timestamptz NOT NULL
);
INSERT INTO purge_after_missing VALUES (1, now() - interval '8 days');
CREATE TEMP TABLE purge_missing_result AS
SELECT public.purge_log_retention_v1(
  '[{"rel":"pg_temp.no_such_retention_table","ts":"ts","keep":"7 days"}, {"rel":"pg_temp.purge_after_missing","ts":"ts","keep":"7 days"}]'::jsonb
) AS value;
SELECT is((SELECT value->'pg_temp.no_such_retention_table'->'errors'->0->>'sqlstate' FROM purge_missing_result), '42P01', 'missing target is recorded as undefined_table');
SELECT is((SELECT value->'pg_temp.purge_after_missing'->>'deleted' FROM purge_missing_result), '1', 'target after missing relation still purges');

SELECT finish();

ROLLBACK;
