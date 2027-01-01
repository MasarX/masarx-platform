BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(30);

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r(role_name)
  CROSS JOIN unnest(ARRAY['public.tenant_assert_erasure_unheld_v1(uuid)'::regprocedure,
                          'public.tenant_erase_batch_v1(uuid,integer)'::regprocedure,
                          'public.tenant_erase_logs_v1(uuid,integer)'::regprocedure]) f(proc)
  WHERE has_function_privilege(r.role_name, f.proc, 'EXECUTE')), 'erasure and its preflight remain private');
SELECT ok((SELECT NOT prosecdef AND provolatile = 'v' FROM pg_proc
           WHERE oid = 'public.tenant_assert_erasure_unheld_v1(uuid)'::regprocedure),
  'the invoker guard can take a fresh snapshot after locking');

CREATE TEMP TABLE fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org,
  gen_random_uuid() AS source_id, gen_random_uuid() AS log_id, gen_random_uuid() AS unrelated_id,
  gen_random_uuid() AS unknown_id, gen_random_uuid() AS hold_id;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true),
       set_config('request.jwt.claim.role', 'service_role', true),
       set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations(id, name, slug)
  SELECT id, 'Synthetic', 'hold-' || id FROM fx CROSS JOIN LATERAL unnest(ARRAY[org,other_org]) id;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.settings_resolution_log(id, organization_id, category, winning_scope_type, inputs, resolved_at)
  SELECT log_id, org, 'communication_policy', 'tenant', '{"detail":"synthetic"}', now() FROM fx;

-- Capture a real DELETE under the physical leaf name. No live source row
-- remains for a direct relation check to accidentally satisfy the test.
CREATE TABLE public.erasure_source(id uuid, organization_id uuid, created_on date) PARTITION BY HASH(organization_id);
CREATE TABLE public.erasure_bucket PARTITION OF public.erasure_source
  FOR VALUES WITH (MODULUS 1, REMAINDER 0) PARTITION BY RANGE(created_on);
CREATE TABLE public.erasure_month PARTITION OF public.erasure_bucket
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
CREATE TRIGGER capture_erasure_source BEFORE DELETE ON public.erasure_month
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
INSERT INTO public.erasure_source SELECT source_id, org, DATE '2001-01-12' FROM fx;
DELETE FROM public.erasure_source;
CREATE TEMP VIEW captured AS
  SELECT a.* FROM public.audit_table_changes a JOIN fx ON a.organization_id = fx.org AND a.pk->>'id' = fx.source_id::text
  WHERE a.schema_name = 'public' AND a.table_name = 'erasure_month' AND a.op = 'DELETE';
SELECT is((SELECT row_old->>'created_on' FROM captured), '2001-01-12', 'captured the deleted monthly record');
INSERT INTO public.organization_lifecycle(organization_id, status) SELECT org, 'closed' FROM fx
  ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
INSERT INTO public.retention_legal_holds(id, relation_name, record_id, reason)
  SELECT hold_id, 'public.erasure_source', source_id, 'Synthetic original root' FROM fx;

-- An exception alone would roll writes back even for a late check. Fail with
-- a different error if either caller tries to write before checking the hold.
CREATE FUNCTION pg_temp.reject_early_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'write before hold preflight';
END $$;
CREATE TRIGGER reject_cursor BEFORE UPDATE OF erase_step, erase_after, erase_files ON public.organization_lifecycle
  FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.reject_early_write();
CREATE TRIGGER reject_log_delete BEFORE DELETE ON public.settings_resolution_log
  FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.reject_early_write();
SELECT throws_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'shared preflight sees a global original root hold before the move');

ALTER TABLE public.erasure_source DETACH PARTITION public.erasure_bucket;
SELECT is(pg_partition_root('public.erasure_month'), 'public.erasure_bucket'::regclass,
  'the monthly leaf still has a valid root under the detached hash partition');
SELECT throws_ok('SELECT public.tenant_erase_batch_v1(org, 1) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'detached subtree blocks step zero');
SELECT throws_ok('SELECT public.tenant_erase_logs_v1(org, 1) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'detached subtree blocks log deletion');

ALTER TABLE public.erasure_bucket DETACH PARTITION public.erasure_month;
CREATE TABLE public.erasure_destination (LIKE public.erasure_source) PARTITION BY RANGE(created_on);
ALTER TABLE public.erasure_destination ATTACH PARTITION public.erasure_month
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
SELECT is(pg_partition_root('public.erasure_month'), 'public.erasure_destination'::regclass,
  'the same monthly leaf now belongs to another valid root');
SELECT ok(NOT EXISTS (SELECT FROM public.archiving_history WHERE partition_name IN ('erasure_bucket','erasure_month')),
  'neither move recorded archive history');
SELECT throws_ok('SELECT public.tenant_erase_batch_v1(org, 1) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'the original hold survives reattachment for batch erasure');
SELECT throws_ok('SELECT public.tenant_erase_logs_v1(org, 1) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'the original hold survives reattachment for logs');
SELECT ok((SELECT erase_step = 0 AND erase_after = '00000000-0000-0000-0000-000000000000' AND erase_files IS NULL
  FROM public.organization_lifecycle JOIN fx ON organization_id = org)
  AND (SELECT count(*) = 1 FROM public.settings_resolution_log JOIN fx ON id = log_id AND organization_id = org)
  AND (SELECT row_old IS NOT NULL FROM captured), 'held snapshot, log, file list and cursor are unchanged');

UPDATE public.retention_legal_holds SET organization_id = other_org FROM fx WHERE id = hold_id;
SELECT lives_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  'another tenant cannot block a known owner with the same source UUID');
INSERT INTO public.audit_table_changes(organization_id, schema_name, table_name, op, pk, row_old)
  SELECT '00000000-0000-0000-0000-000000000000', 'public', 'outbound_calls', 'DELETE',
    jsonb_build_object('id', unknown_id), jsonb_build_object('context', jsonb_build_object('organization_id', org)) FROM fx;
UPDATE public.retention_legal_holds SET record_id = unknown_id FROM fx WHERE id = hold_id;
SELECT throws_ok('SELECT public.tenant_erase_batch_v1(org, 1) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'nil audit owner cannot exclude a scoped hold on the captured UUID');
UPDATE public.retention_legal_holds SET record_id = unrelated_id FROM fx WHERE id = hold_id;
SELECT lives_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  'a scoped hold on a different UUID does not block an unknown owner');

-- A key lookup alone cannot tell which of these overlapping rows is active.
UPDATE public.retention_legal_holds SET organization_id = NULL FROM fx WHERE id = hold_id;
INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason, starts_at, ends_at, released_at)
  SELECT 'public.erasure_source', unrelated_id, org, reason, starts_at, ends_at, released_at FROM fx
  CROSS JOIN (VALUES
    ('Released', now() - interval '1 day', NULL, now()),
    ('Expired', now() - interval '1 day', now(), NULL),
    ('Scheduled', now() + interval '1 day', NULL, NULL)
  ) h(reason, starts_at, ends_at, released_at);
SELECT ok((SELECT public.retention_is_held_v1('public.erasure_source', unrelated_id, org, clock_timestamp()) FROM fx),
  'the shared key still matches the unrelated global hold');
SELECT lives_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  'the global hold cannot revive released, expired or future tenant holds');
UPDATE public.retention_legal_holds SET released_at = now() + interval '1 day' FROM fx
  WHERE record_id = unrelated_id AND organization_id = org AND reason = 'Released';
SELECT throws_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'a future release still protects the tenant');
UPDATE public.retention_legal_holds SET released_at = now() FROM fx
  WHERE record_id = unrelated_id AND organization_id = org AND reason = 'Released';

UPDATE public.retention_legal_holds SET record_id = (SELECT id FROM captured),
  relation_name = (SELECT 'public.' || c.relname FROM public.audit_table_changes a JOIN pg_class c ON c.oid = a.tableoid
                   WHERE a.id = (SELECT id FROM captured)) FROM fx WHERE id = hold_id;
SET LOCAL quote_all_identifiers TO on;
SELECT throws_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'a physical audit hold survives session identifier quoting');
SET LOCAL quote_all_identifiers TO off;
UPDATE public.retention_legal_holds SET relation_name = 'public.erasure_source' FROM fx WHERE id = hold_id;
SELECT lives_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  'only the source UUID crosses relations, not the audit event UUID');
-- Keep the write and the preflight in one statement to distinguish the two
-- clock samples. Each thrown exception rolls back its fixture change.
SELECT throws_ok($stmt$DO $$
BEGIN
  UPDATE public.retention_legal_holds SET record_id = source_id, starts_at = clock_timestamp() FROM fx WHERE id = hold_id;
  PERFORM public.tenant_assert_erasure_unheld_v1(org) FROM fx;
END $$ $stmt$, '55000', 'tenant_erasure_legal_hold', 'post-lock time catches a start after statement start');
SELECT throws_ok($stmt$DO $$
BEGIN
  UPDATE public.retention_legal_holds SET record_id = source_id,
    starts_at = statement_timestamp() - interval '1 day', released_at = clock_timestamp() FROM fx WHERE id = hold_id;
  PERFORM public.tenant_assert_erasure_unheld_v1(org) FROM fx;
END $$ $stmt$, '55000', 'tenant_erasure_legal_hold', 'a release during the statement cannot bypass its initial hold');
UPDATE public.retention_legal_holds SET record_id = source_id, released_at = now() FROM fx WHERE id = hold_id;
ALTER FUNCTION public.retention_is_held_v1(text,uuid,uuid,timestamptz) RENAME TO missing_retention_helper;
SELECT throws_ok('SELECT public.tenant_assert_erasure_unheld_v1(org) FROM fx',
  '55000', 'tenant_erasure_preflight_unavailable', 'the retention helper is mandatory even after release');
ALTER FUNCTION public.missing_retention_helper(text,uuid,uuid,timestamptz) RENAME TO retention_is_held_v1;

DROP TRIGGER reject_cursor ON public.organization_lifecycle;
DROP TRIGGER reject_log_delete ON public.settings_resolution_log;
UPDATE public.retention_legal_holds SET record_id = unrelated_id, starts_at = now(), released_at = NULL FROM fx WHERE id = hold_id;
INSERT INTO public.audit_table_changes(organization_id, schema_name, table_name, op, pk, row_old)
  SELECT org, 'public', 'erasure_month', 'DELETE', '{"id":"non-uuid"}', '{"detail":"synthetic"}' FROM fx;
SELECT ok((SELECT public.tenant_erase_logs_v1(org, 1) FROM fx), 'unrelated global hold allows log cleanup');
SELECT ok(NOT EXISTS (SELECT FROM public.settings_resolution_log JOIN fx ON id = log_id AND organization_id = org),
  'the unheld log was actually removed');
UPDATE public.organization_lifecycle SET erase_step = array_length(public.tenant_erasure_steps_v1(), 1) - 2
  FROM fx WHERE organization_id = org;
UPDATE public.retention_legal_holds SET record_id = source_id FROM fx WHERE id = hold_id;
SELECT throws_ok('SELECT public.tenant_erase_batch_v1(org) FROM fx',
  '55000', 'tenant_erasure_legal_hold', 'resuming directly at audit redaction still checks the moved source');
UPDATE public.retention_legal_holds SET released_at = now() FROM fx WHERE id = hold_id;
SELECT ok((SELECT public.tenant_erase_batch_v1(org) FROM fx), 'resumed batch can erase after release, including non-UUID keys');
SELECT ok((SELECT row_old IS NULL AND row_new IS NULL FROM captured), 'the unheld snapshot is redacted in place');
SELECT ok((SELECT row_old IS NULL FROM public.audit_table_changes JOIN fx ON pk->>'id' = unknown_id::text),
  'the attributed nil-owner snapshot is redacted after release');
SELECT ok((SELECT erase_step > array_length(public.tenant_erasure_steps_v1(), 1) FROM public.organization_lifecycle
  JOIN fx ON organization_id = org), 'healthy erasure advances the saved cursor');
SELECT * FROM finish();
ROLLBACK;
