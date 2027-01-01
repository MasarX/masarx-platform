BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(16);

SELECT ok(bool_and(NOT has_function_privilege(r, f, 'EXECUTE')
                   AND NOT has_table_privilege(r, 'public.system_work_charges', 'SELECT,INSERT,UPDATE,DELETE')),
          'external roles cannot reserve, inspect or manufacture credit')
FROM unnest(ARRAY['anon','authenticated','service_role','edge_api_caller_role','ui_rpc_executor']) r
CROSS JOIN unnest(ARRAY['public.system_work_try_lock_v1(text,uuid)','public.system_work_remaining_v1(text,uuid,integer)',
  'public.system_work_capacity_v1(text,uuid,integer,integer)','public.system_work_charge_v1(text,uuid,integer)']) f;

CREATE TEMP TABLE fixture AS
SELECT gen_random_uuid() AS org, gen_random_uuid()::text AS test_key;
INSERT INTO public.organizations(id, name, slug) SELECT org, 'System work fixture', 'cap-' || org FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 80, 12), 12, 'absent policy imposes no extra limit') FROM fixture;
SELECT public.system_work_charge_v1(test_key, org, 12) FROM fixture;
SELECT is_empty('SELECT 1 FROM public.system_work_charges WHERE queue_key = (SELECT test_key FROM fixture)',
                'no ledger writes without an enabled policy');
INSERT INTO public.system_work_noisy_neighbor_policy(scope_type, scope_id, queue_key, max_inflight, max_per_minute, enabled)
SELECT 'system', NULL::uuid, test_key, 6, 5, true FROM fixture UNION ALL
SELECT 'tenant', org, test_key, 2, 1, false FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 2, 12), 4, 'disabled tenant falls back to system slots') FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 2, 1), 1, 'a request caps available capacity') FROM fixture;
SELECT public.system_work_charge_v1(test_key, org, 3) FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 5), 2, 'only actual leases are charged') FROM fixture;
SELECT public.system_work_charge_v1(test_key, org, 2) FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 5), 0, 'the second batch exhausts the rolling minute') FROM fixture;
UPDATE public.system_work_charges SET charged_at = now() - interval '61 seconds' WHERE NOT latest AND queue_key = (SELECT test_key FROM fixture);
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 5), 3, 'only the expired batch ages out') FROM fixture;
UPDATE public.system_work_noisy_neighbor_policy SET enabled = true WHERE scope_id = (SELECT org FROM fixture);
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 5), 0, 'tenant override preserves recent history') FROM fixture;

SELECT throws_ok('SELECT public.system_work_charge_v1(test_key, org, 1) FROM fixture',
  '55000', 'invalid, exhausted or contended system work debit', 'an extra debit cannot overdraw the minute cap');
UPDATE public.system_work_charges SET charged_at = now() - interval '61 seconds' WHERE queue_key = (SELECT test_key FROM fixture);
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 12), 1, 'expired usage restores only tenant capacity') FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 2, 12), 0, 'an occupied tenant is skipped') FROM fixture;
SELECT public.system_work_charge_v1(test_key, org, 0) FROM fixture;
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 12), 1, 'a failed lease consumes nothing') FROM fixture;
SAVEPOINT before_lease;
SELECT public.system_work_charge_v1(test_key, org, 1) FROM fixture;
ROLLBACK TO before_lease;
SELECT is(public.system_work_capacity_v1(test_key, org, 0, 12), 1, 'rolling back a lease also restores capacity') FROM fixture;
SELECT public.system_work_charge_v1(test_key, org, 1) FROM fixture;
SELECT is((SELECT count(*) FROM public.system_work_charges WHERE queue_key = (SELECT test_key FROM fixture)),
          1::bigint, 'the next debit prunes expired history');
SELECT ok(public.system_work_capacity_v1(NULL, org, 0, 9) = 0
      AND public.system_work_capacity_v1(test_key, NULL, 0, 9) = 0
      AND public.system_work_capacity_v1(test_key, org, NULL, 9) = 0
      AND public.system_work_capacity_v1(test_key, org, -1, 9) = 0
      AND public.system_work_capacity_v1(test_key, org, 0, NULL) = 0,
  'invalid scope, lease counts and requests fail closed') FROM fixture;
SELECT * FROM finish();
ROLLBACK;
