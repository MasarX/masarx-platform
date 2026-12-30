BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(27);

SELECT ok(to_regclass('public.audit_seal_manifests') IS NOT NULL, 'raw audit seal manifests table exists');
SELECT ok((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
  AND table_name = 'audit_table_changes' AND column_name IN ('seq', 'previous_hash', 'hash')) = 3,
  'raw audit rows carry chain sequence and hashes');
SELECT ok((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
  AND table_name = 'audit_trail_heads' AND column_name LIKE 'table_changes_%') >= 5,
  'audit trail heads retain raw-chain seal state');
SELECT has_function('public', 'ui_verify_audit_table_changes_v1', ARRAY['uuid'],
  'tamper and gap verification RPC exists');
SELECT has_function('public', 'ui_export_audit_table_changes_v1', ARRAY['jsonb', 'uuid'],
  'signed raw audit export RPC exists');
SELECT has_function('api', 'ui_list_audit_table_changes_v1', ARRAY['jsonb', 'integer', 'integer', 'jsonb', 'uuid'],
  'API list wrapper exists');
SELECT has_function('public', 'purge_audit_table_changes_v1', ARRAY['interval', 'integer'],
  'prefix-aware audit retention helper exists');
SELECT is((SELECT config->>'retention_policy' FROM public.partitioning_config
  WHERE table_name = 'audit_table_changes'), 'retain',
  'partition archiver leaves audit partitions attached');

CREATE TEMP TABLE audit_fixture (org UUID PRIMARY KEY);
INSERT INTO audit_fixture VALUES (gen_random_uuid());
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, row_new, changed_by, created_at)
SELECT org, 'public', 'audit_integrity_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()),
  jsonb_build_object('status', 'created'), 'pgtap', now() FROM audit_fixture;
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, row_old, row_new, changed_by, created_at)
SELECT org, 'public', 'audit_integrity_fixture', 'UPDATE', jsonb_build_object('id', gen_random_uuid()),
  jsonb_build_object('status', 'created'), jsonb_build_object('status', 'updated'), 'pgtap', now() FROM audit_fixture;

SELECT ok((SELECT count(*) = 2 AND bool_and(seq IS NOT NULL AND hash IS NOT NULL)
  FROM public.audit_table_changes a JOIN audit_fixture f ON f.org = a.organization_id
  WHERE a.table_name = 'audit_integrity_fixture'), 'new raw audit rows are chained');
SELECT set_config('app.audit_seal_signing_key', 'synthetic-pgtap-key', true);
SELECT public.seal_audit_table_changes_v1((SELECT org FROM audit_fixture));
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT ok((public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_fixture))->>'intact')::boolean,
  'a sealed raw audit chain verifies intact');

SAVEPOINT unsealed;
CREATE TEMP TABLE audit_unsealed_fixture (org UUID PRIMARY KEY);
INSERT INTO audit_unsealed_fixture VALUES (gen_random_uuid());
INSERT INTO public.audit_trail_heads (organization_id)
SELECT org FROM audit_unsealed_fixture;
ALTER TABLE public.audit_table_changes DISABLE TRIGGER USER;
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, created_at)
SELECT org, 'public', 'audit_unsealed_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()), now()
  FROM audit_unsealed_fixture;
SELECT ok(NOT (public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_unsealed_fixture))->>'intact')::boolean,
  'unsealed raw rows are reported as integrity failures');
ROLLBACK TO unsealed;

SAVEPOINT tamper;
ALTER TABLE public.audit_table_changes DISABLE TRIGGER USER;
UPDATE public.audit_table_changes SET row_new = jsonb_build_object('status', 'tampered')
 WHERE organization_id = (SELECT org FROM audit_fixture) AND table_name = 'audit_integrity_fixture'
   AND op = 'INSERT';
SELECT is((public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_fixture))->>'first_problem_seq')::bigint,
  (SELECT min(seq) FROM public.audit_table_changes WHERE organization_id = (SELECT org FROM audit_fixture)
    AND table_name = 'audit_integrity_fixture'), 'edited row is reported by the verifier');
ROLLBACK TO tamper;

-- A second fixture proves a missing row is reported as a gap against the sealed head.

CREATE TEMP TABLE audit_gap_fixture (org UUID PRIMARY KEY);
INSERT INTO audit_gap_fixture VALUES (gen_random_uuid());
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, op, pk, created_at)
SELECT org, 'public', 'audit_gap_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()), now() FROM audit_gap_fixture;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, op, pk, created_at)
SELECT org, 'public', 'audit_gap_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()), now() FROM audit_gap_fixture;
SELECT public.seal_audit_table_changes_v1((SELECT org FROM audit_gap_fixture));
ALTER TABLE public.audit_table_changes DISABLE TRIGGER USER;
DELETE FROM public.audit_table_changes WHERE organization_id = (SELECT org FROM audit_gap_fixture)
  AND table_name = 'audit_gap_fixture' AND seq = (SELECT min(seq) FROM public.audit_table_changes
    WHERE organization_id = (SELECT org FROM audit_gap_fixture) AND table_name = 'audit_gap_fixture');
SELECT ok(NOT (public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_gap_fixture))->>'intact')::boolean,
  'missing raw audit rows are reported as gaps');
ALTER TABLE public.audit_table_changes ENABLE TRIGGER USER;

CREATE TEMP TABLE audit_direct_purge_fixture (org UUID PRIMARY KEY);
INSERT INTO audit_direct_purge_fixture VALUES (gen_random_uuid());
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, row_new, changed_by, created_at)
SELECT org, 'public', 'audit_direct_purge_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()),
  jsonb_build_object('status', 'created'), 'pgtap', now() - INTERVAL '31 days'
  FROM audit_direct_purge_fixture;
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, row_new, changed_by, created_at)
SELECT org, 'public', 'audit_direct_purge_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()),
  jsonb_build_object('status', 'created'), 'pgtap', now() - INTERVAL '31 days'
  FROM audit_direct_purge_fixture;
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, row_new, changed_by, created_at)
SELECT org, 'public', 'audit_direct_purge_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()),
  jsonb_build_object('status', 'created'), 'pgtap', now() - INTERVAL '31 days'
  FROM audit_direct_purge_fixture;
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT throws_ok(
  format('DELETE FROM public.audit_table_changes WHERE organization_id = %L::uuid AND seq = %s',
    (SELECT org FROM audit_direct_purge_fixture),
    (SELECT min(seq) + 1 FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
      WHERE a.table_name = 'audit_direct_purge_fixture')),
  '42501', NULL, 'direct service-role deletion cannot skip the next purge sequence');
SELECT is((SELECT count(*) FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
  WHERE a.table_name = 'audit_direct_purge_fixture'), 3::bigint,
  'a rejected middle deletion leaves the raw audit chain unchanged');
DELETE FROM public.audit_table_changes
 WHERE organization_id = (SELECT org FROM audit_direct_purge_fixture)
   AND seq = (SELECT min(seq) FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
     WHERE a.table_name = 'audit_direct_purge_fixture');
SELECT is((SELECT table_changes_purged_through_seq FROM public.audit_trail_heads h
  JOIN audit_direct_purge_fixture f ON f.org = h.organization_id),
  (SELECT min(seq) FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
    WHERE a.table_name = 'audit_direct_purge_fixture') - 1,
  'a contiguous direct purge advances the purge head by one');
SELECT throws_ok(
  format('DELETE FROM public.audit_table_changes WHERE organization_id = %L::uuid AND seq = %s',
    (SELECT org FROM audit_direct_purge_fixture),
    (SELECT max(seq) FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
      WHERE a.table_name = 'audit_direct_purge_fixture')),
  '42501', NULL, 'direct service-role deletion cannot skip a retained middle row');
SELECT is((SELECT count(*) FROM public.audit_table_changes a JOIN audit_direct_purge_fixture f ON f.org = a.organization_id
  WHERE a.table_name = 'audit_direct_purge_fixture'), 2::bigint,
  'a rejected suffix deletion leaves the retained chain intact');
SELECT is(public.purge_audit_table_changes_v1(INTERVAL '30 days', 10), 2::bigint,
  'prefix purge removes only the remaining contiguous rows');
SELECT ok((public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_direct_purge_fixture))->>'intact')::boolean,
  'a fully purged compliant chain verifies intact');

CREATE TEMP TABLE audit_purge_fixture (org UUID PRIMARY KEY);
INSERT INTO audit_purge_fixture VALUES (gen_random_uuid());
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, created_at)
SELECT org, 'public', 'audit_purge_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()), now() - INTERVAL '31 days'
  FROM audit_purge_fixture;
INSERT INTO public.audit_table_changes
  (organization_id, schema_name, table_name, op, pk, created_at)
SELECT org, 'public', 'audit_purge_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()), now() - INTERVAL '31 days'
  FROM audit_purge_fixture;
SELECT is((SELECT count(*) FROM public.audit_table_changes a JOIN audit_purge_fixture f ON f.org = a.organization_id
  WHERE a.table_name = 'audit_purge_fixture'), 2::bigint,
  'purge fixture contains both old rows');
SELECT ok((SELECT count(*) = 2 AND count(seq) = 2 AND count(hash) = 2 AND max(seq) - min(seq) = 1
  FROM public.audit_table_changes a JOIN audit_purge_fixture f ON f.org = a.organization_id
  WHERE a.table_name = 'audit_purge_fixture'), 'purge fixture rows are chained by the insert trigger');
SELECT is((SELECT second.previous_hash FROM public.audit_table_changes second JOIN audit_purge_fixture f ON f.org = second.organization_id
  WHERE second.table_name = 'audit_purge_fixture' AND second.seq = (SELECT min(first.seq) + 1 FROM public.audit_table_changes first
    JOIN audit_purge_fixture f2 ON f2.org = first.organization_id WHERE first.table_name = 'audit_purge_fixture')),
  (SELECT first.hash FROM public.audit_table_changes first JOIN audit_purge_fixture f ON f.org = first.organization_id
   WHERE first.table_name = 'audit_purge_fixture' ORDER BY first.seq LIMIT 1),
  'purge fixture preserves the hash link between adjacent rows');
SELECT public.seal_audit_table_changes_v1((SELECT org FROM audit_purge_fixture));
SELECT is((public.purge_log_retention_v1(
  jsonb_build_array(jsonb_build_object('rel', 'public.audit_table_changes', 'ts', 'created_at', 'keep', '30 days')), 10
)->'public.audit_table_changes'->>'deleted')::bigint, 2::bigint,
  'audit retention deletes only a contiguous sealed prefix');
SELECT is((SELECT table_changes_purged_through_seq FROM public.audit_trail_heads h
  JOIN audit_purge_fixture f ON f.org = h.organization_id), 2::bigint,
  'audit retention advances the purged chain head');
SELECT ok((public.ui_verify_audit_table_changes_v1((SELECT org FROM audit_purge_fixture))->>'intact')::boolean,
  'an empty retained suffix verifies intact when the purge head reaches the last sequence');
SELECT is((public.ui_export_audit_table_changes_v1('{}', (SELECT org FROM audit_gap_fixture))->'seal_manifest'->>'trail_name'),
  'audit_table_changes', 'raw exports include a signed seal manifest');
SELECT * FROM finish();
ROLLBACK;
