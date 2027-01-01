BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL timezone TO 'UTC';
SELECT plan(104);

SELECT ok(to_regclass('public.audit_seal_manifests') IS NOT NULL, 'signed manifests exist');
SELECT is((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
  AND table_name = 'audit_table_changes' AND column_name IN ('seq', 'previous_hash', 'hash', 'redaction_signature')),
  4::bigint, 'raw rows carry chain links and row-specific evidence');
SELECT ok((SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
  AND table_name = 'audit_trail_heads' AND column_name LIKE 'table_changes_%') >= 7, 'raw head state exists');
SELECT has_function('api', 'ui_verify_audit_table_changes_v1', ARRAY['uuid'], 'verification API exists');
SELECT has_function('api', 'ui_get_audit_seal_manifest_v1', ARRAY['uuid'], 'signed head export exists');
SELECT has_function('public', 'purge_audit_table_changes_v1', ARRAY['interval', 'integer'], 'prefix purge exists');
SELECT is((SELECT config->>'retention_policy' FROM public.partitioning_config
  WHERE table_name = 'audit_table_changes'), 'retain', 'raw partitions stay attached');
SELECT ok(NOT has_function_privilege('service_role', 'public.audit_seal_key_v1()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.audit_raw_verify_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.ui_get_audit_seal_manifest_v1(uuid)', 'EXECUTE'),
  'the key and unchecked helpers are private and anonymous export is forbidden');

-- A dedicated historical range avoids any dependence on the rolling partition window.
CREATE TABLE public.audit_table_changes_integrity_old PARTITION OF public.audit_table_changes_p0
  FOR VALUES FROM ('1900-01-01') TO ('1900-02-01');
CREATE TEMP TABLE fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other,
  gen_random_uuid() AS admin, gen_random_uuid() AS staff, gen_random_uuid() AS client,
  gen_random_uuid() AS sender, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user,
  gen_random_uuid() AS expired, gen_random_uuid() AS ingress, gen_random_uuid() AS erased;
GRANT SELECT ON fx TO authenticated, service_role;
CREATE FUNCTION pg_temp.add_raw(p_org UUID, p_time TIMESTAMPTZ DEFAULT now()) RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, op, pk, row_new, created_at)
    VALUES (p_org, 'public', 'raw_fixture', 'INSERT', jsonb_build_object('id', gen_random_uuid()),
      '{"status":"created"}', p_time)
$$;
CREATE FUNCTION pg_temp.intact(p_org UUID) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT (public.audit_raw_verify_v1(p_org)->>'intact')::boolean
$$;
CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END $$;

SELECT set_config('app.audit_seal_signing_key', gen_random_uuid()::text, true);
SELECT throws_ok('SELECT public.activate_audit_table_changes_v1()', '22023', NULL,
  'a caller setting cannot activate signing without Vault');
SELECT ok(NOT public.audit_raw_active_v1() AND NOT EXISTS (SELECT 1 FROM cron.job
  WHERE jobname = 'audit_table_changes_seal_minutely'), 'unconfigured installs leave the new job off');
SELECT lives_ok('SELECT public.seal_audit_events_v1()', 'event sealing still works without a raw signing key');
SAVEPOINT paused;
SELECT pg_temp.add_raw(expired, '1900-01-02') FROM fx;
SELECT throws_ok('DELETE FROM public.audit_table_changes_integrity_old', '55000',
  'Raw audit deletion requires active prefix enforcement', 'failed activation leaves the pause on every leaf');
CREATE TEMP TABLE paused_result AS SELECT public.purge_log_retention_v1('[
  {"rel":"public.audit_table_changes","ts":"created_at","keep":"100 years"},
  {"rel":"public.audit_table_changes_integrity_old","ts":"created_at","keep":"100 years"}]') AS result;
SELECT is((SELECT result #>> '{public.audit_table_changes,errors,0,sqlstate}' FROM paused_result),
  '55000', 'the generic purge cannot bypass the pause before activation');
SELECT is((SELECT result #>> '{public.audit_table_changes_integrity_old,errors,0,sqlstate}' FROM paused_result),
  '22023', 'the generic purge refuses raw leaf targets before activation');
SELECT ok((SELECT count(*) = 1 FROM public.audit_table_changes_integrity_old)
  AND NOT EXISTS (SELECT FROM public.retention_erasure_replay JOIN fx ON organization_id = expired),
  'paused attempts retain evidence and record no erasures');
ROLLBACK TO paused;

-- Simulate historical ingress values stored before the sanitizer was installed.
SET LOCAL session_replication_role = replica;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, op, row_new)
  SELECT ingress, 'public', 'webhook_inbox', 'INSERT', '{"headers":{"authorization":"synthetic"}}' FROM fx;
SET LOCAL session_replication_role = origin;
CREATE TEMP TABLE signing AS SELECT encode(gen_random_bytes(32), 'hex') AS material;
SELECT vault.create_secret(material, 'audit_seal_signing_key', 'Rollback-only audit test') FROM signing;
SELECT throws_ok('SELECT public.activate_audit_table_changes_v1()', '55000',
  'Raw audit hold, replay and truncate triggers must be enabled', 'activation rejects a manual leaf without its truncate guard');
SELECT public.enforce_service_only_rls_v1('public.audit_table_changes_integrity_old');
SAVEPOINT missing_replay;
ALTER TABLE public.audit_table_changes DISABLE TRIGGER audit_raw_replay;
SELECT throws_ok('SELECT public.activate_audit_table_changes_v1()', '55000', NULL,
  'activation cannot lift the deletion pause without replay');
ROLLBACK TO missing_replay;
SELECT public.activate_audit_table_changes_v1();
SELECT ok(to_regprocedure('public.audit_raw_delete_paused_v1()') IS NULL,
  'activation retires the temporary pause trigger and function together');
SELECT ok(public.audit_raw_active_v1() AND (SELECT count(*) = 1 FROM cron.job
  WHERE jobname = 'audit_table_changes_seal_minutely'), 'activation installs the guard and one scheduled sealer');
SELECT ok((SELECT row_new #>> '{headers,authorization}' IS NULL AND hash = public.audit_table_change_hash_v1(to_jsonb(a))
  FROM public.audit_table_changes a JOIN fx ON organization_id = ingress AND table_name = 'webhook_inbox'),
  'bootstrap hashes the final sanitized representation');
SELECT ok((SELECT pg_temp.intact(ingress) FROM fx), 'bootstrap seals a verifiable prefix');

-- Simulate a sanitizer policy change on an already chained row.
ALTER TABLE public.audit_table_changes DISABLE TRIGGER a00_ingress_persistence_redaction;
INSERT INTO public.audit_table_changes (organization_id, schema_name, table_name, op, row_new)
  SELECT ingress, 'public', 'webhook_inbox', 'INSERT', '{"headers":{"authorization":"synthetic"}}' FROM fx;
ALTER TABLE public.audit_table_changes ENABLE TRIGGER a00_ingress_persistence_redaction;
SELECT ok((SELECT pg_temp.intact(ingress) FROM fx), 'an append does not invalidate the prior signed prefix');
SET LOCAL ROLE service_role;
SET LOCAL application_name = 'audit.raw.sanitize';
SELECT throws_ok('UPDATE public.audit_table_changes SET row_new = row_new WHERE organization_id = (SELECT ingress FROM fx) AND seq = 2',
  '42501', NULL, 'a forged label cannot authorize the ingress trigger to sanitize a raw row');
RESET ROLE;
SET LOCAL application_name = 'audit.test';
SELECT is(public.backfill_ingress_persisted_redaction_v1(1) #>> '{updated,audit_table_changes}', '1',
  'authorized bounded ingress repair still runs');
SELECT is(current_setting('application_name'), 'audit.test', 'ingress repair restores the caller label');
SELECT ok((SELECT pg_temp.intact(ingress) AND redaction_signature IS NOT NULL
  AND row_new #>> '{headers,authorization}' IS NULL FROM public.audit_table_changes a JOIN fx
  ON a.organization_id = ingress WHERE seq = 2), 'repaired rows verify with signed evidence');

SELECT pg_temp.add_raw(expired, d) FROM fx, generate_series('1900-01-03'::timestamptz, '1900-01-05', '1 day') d;
SELECT ok((SELECT count(*) = 3 AND min(seq) = 1 AND max(seq) = 3 AND count(hash) = 3
  FROM public.audit_table_changes JOIN fx ON organization_id = expired), 'all three expired rows are chained');
SELECT is((SELECT a.previous_hash FROM public.audit_table_changes a JOIN fx ON organization_id = expired WHERE seq = 2),
  (SELECT a.hash FROM public.audit_table_changes a JOIN fx ON organization_id = expired WHERE seq = 1),
  'each new row links to its predecessor');
SELECT public.seal_audit_table_changes_v1(expired) FROM fx;
SAVEPOINT events;
INSERT INTO public.audit_events (organization_id, created_at, category, action, outcome, actor_type, resource_type)
  SELECT expired, '1900-01-01', 'audit', 'audit.created', 'success', 'system', 'fixture' FROM fx;
SELECT public.seal_audit_events_v1();
SELECT ok((SELECT pg_temp.intact(expired) FROM fx), 'a linked event can advance beyond the combined seal');
SELECT public.run_audit_table_changes_sealer_v1();
SELECT is((SELECT head_snapshot->>'audit_events_last_seq' FROM public.audit_seal_manifests m
  JOIN public.audit_trail_heads h ON h.table_changes_manifest_id = m.id JOIN fx ON h.organization_id = expired),
  '1', 'the scheduled seal records event-only advancement');
SAVEPOINT event_tip;
UPDATE public.audit_trail_heads SET last_hash = repeat('a', 64) WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'the same sequence cannot have a different event hash');
SELECT throws_ok('SELECT public.run_audit_table_changes_sealer_v1()', '23514', NULL,
  'the scheduler catches a hash-only change');
SELECT throws_ok('SELECT public.seal_audit_table_changes_v1(expired) FROM fx', '23514', NULL,
  'manual signing refuses the conflicting event head');
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL,
  'raw prefix purge cannot sign the conflict');
ROLLBACK TO event_tip;
SET LOCAL session_replication_role = replica;
DELETE FROM public.audit_events WHERE organization_id = (SELECT expired FROM fx);
SET LOCAL session_replication_role = origin;
UPDATE public.audit_trail_heads SET last_seq = 0, last_hash = '' WHERE organization_id = (SELECT expired FROM fx);
SELECT throws_ok('SELECT public.seal_audit_table_changes_v1(expired) FROM fx', '23514', NULL,
  'a consistent empty event chain cannot roll back a signed event sequence');
ROLLBACK TO event_tip;
UPDATE public.audit_trail_heads SET last_seq = 2 WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'advancement must have a corresponding linked event');
ROLLBACK TO event_tip;
SET LOCAL session_replication_role = replica;
UPDATE public.audit_events SET action = 'audit.rewritten' WHERE organization_id = (SELECT expired FROM fx);
UPDATE public.audit_events e SET hash = public.audit_event_hash_v1(e, seq, '')
  WHERE organization_id = (SELECT expired FROM fx);
UPDATE public.audit_trail_heads h SET last_hash = e.hash FROM public.audit_events e
  WHERE e.organization_id = h.organization_id AND h.organization_id = (SELECT expired FROM fx);
SET LOCAL session_replication_role = origin;
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'a rehashed event chain must still match the signed tip');
ROLLBACK TO event_tip;
INSERT INTO public.audit_events (organization_id, created_at, category, action, outcome, actor_type, resource_type)
  SELECT expired, '1900-01-02', 'audit', 'audit.updated', 'success', 'system', 'fixture' FROM fx;
SELECT public.seal_audit_events_v1();
SELECT public.purge_audit_events_v1();
SELECT ok((SELECT purged_through_seq = 2 AND last_seq = 2 AND purged_hash = last_hash AND pg_temp.intact(expired)
  AND NOT EXISTS (SELECT 1 FROM public.audit_events WHERE organization_id = expired)
  FROM public.audit_trail_heads JOIN fx ON organization_id = expired), 'retention can pass the previous seal');
SAVEPOINT checkpoint;
UPDATE public.audit_trail_heads SET last_hash = repeat('c', 64), purged_hash = repeat('c', 64)
  WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'a substituted retention checkpoint breaks continuity');
ROLLBACK TO checkpoint;
SELECT lives_ok('SELECT public.seal_audit_table_changes_v1(expired) FROM fx', 'full retention allows a new seal');
SELECT ok((SELECT pg_temp.intact(expired) FROM fx), 'the signed head matches the empty retained suffix');
SAVEPOINT retained;
SELECT public.record_audit_event_v1('audit.resumed', 'fixture', NULL, expired) FROM fx;
SELECT public.seal_audit_events_v1();
SELECT ok((SELECT last_seq = 3 AND pg_temp.intact(expired) FROM public.audit_trail_heads JOIN fx
  ON organization_id = expired), 'new events link to the fully retained boundary');
ROLLBACK TO retained;
UPDATE public.audit_trail_heads SET last_hash = repeat('b', 64) WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'full retention still checks the terminal event hash');
UPDATE public.audit_trail_heads SET purged_hash = last_hash WHERE organization_id = (SELECT expired FROM fx);
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL,
  'changing both empty-suffix hashes cannot replace the signed event head');
ROLLBACK TO events;
SET LOCAL timezone TO 'Asia/Riyadh';
SELECT ok((SELECT pg_temp.intact(expired) FROM fx), 'a sealed raw chain verifies across time zones');
SELECT throws_ok('TRUNCATE public.audit_table_changes', '42501', NULL, 'raw history cannot be truncated');
SELECT throws_ok('TRUNCATE public.audit_table_changes_integrity_old', '42501', NULL,
  'an existing partition cannot bypass the truncate guard');
CREATE TABLE public.audit_integrity_future PARTITION OF public.audit_table_changes_p0
  FOR VALUES FROM ('2100-01-01') TO ('2100-02-01');
SELECT public.enforce_service_only_rls_v1('public.audit_integrity_future'::regclass);
SELECT throws_ok('TRUNCATE public.audit_integrity_future', '42501', NULL,
  'new leaves inherit protection through the partition maintenance helper');
SET LOCAL ROLE service_role;
SET LOCAL application_name = 'audit.raw.erase';
SELECT throws_ok('UPDATE public.audit_table_changes SET row_new = NULL WHERE organization_id = (SELECT expired FROM fx)',
  '42501', NULL, 'a spoofed maintenance setting cannot authorize erasure');
SELECT throws_ok('DELETE FROM public.audit_table_changes WHERE organization_id = (SELECT expired FROM fx) AND seq = 2',
  '42501', NULL, 'a service caller cannot delete a middle row');
SELECT throws_ok('DELETE FROM public.audit_table_changes WHERE organization_id = (SELECT expired FROM fx) AND seq = 1',
  '42501', NULL, 'even the first row must go through atomic prefix purge');
RESET ROLE;
SET LOCAL application_name = 'audit.test';
SELECT is((SELECT count(*) FROM public.audit_table_changes JOIN fx ON organization_id = expired),
  3::bigint, 'denied direct writes leave all rows in place');

SAVEPOINT custody;
SET LOCAL session_replication_role = replica;
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '55000', NULL, 'purge requires firing row triggers');
ROLLBACK TO custody;
ALTER TABLE public.audit_table_changes_integrity_old DISABLE TRIGGER audit_raw_replay;
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '55000', NULL,
  'a disabled leaf replay trigger blocks prefix deletion');
ROLLBACK TO custody;
CREATE TEMP TABLE originals AS SELECT a.id, a.organization_id, a.created_at, a.seq
  FROM public.audit_table_changes a JOIN fx ON a.organization_id = expired;
INSERT INTO public.retention_legal_holds(relation_name, organization_id, record_id, reason, released_at)
  SELECT 'public.audit_table_changes', organization_id, id, 'prefix fixture', now() + interval '1 day'
  FROM originals WHERE seq = 1;
SELECT pg_temp.add_raw(other, '1900-01-06') FROM fx;
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 1::bigint,
  'a scheduled release protects the first row but another organization progresses');
SELECT ok((SELECT count(*) = 3 FROM public.audit_table_changes JOIN fx ON organization_id = expired)
  AND (SELECT count(*) = 1 FROM public.retention_erasure_replay JOIN fx ON organization_id = other)
  AND (SELECT pg_temp.intact(other) AND pg_temp.intact(expired) FROM fx), 'only the other chain advanced');
UPDATE public.retention_legal_holds SET relation_name = 'public.audit_table_changes_integrity_old', released_at = NULL
  WHERE record_id = (SELECT id FROM originals WHERE seq = 1);
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 0::bigint, 'a physical hold blocks the entire prefix');
SELECT is(public.purge_log_retention_v1(
  '[{"rel":"public.audit_table_changes_integrity_old","ts":"created_at","keep":"100 years"}]')
  #>> '{public.audit_table_changes_integrity_old,errors,0,sqlstate}', '22023', 'no leaf fallback after activation');
UPDATE public.retention_legal_holds SET record_id = (SELECT id FROM originals WHERE seq = 2)
  WHERE record_id = (SELECT id FROM originals WHERE seq = 1);
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 1::bigint, 'a middle hold permits only its predecessor');
SELECT ok((SELECT table_changes_purged_through_seq = 1 AND pg_temp.intact(expired)
  FROM public.audit_trail_heads JOIN fx ON organization_id = expired)
  AND (SELECT array_agg(seq ORDER BY seq) = ARRAY[2,3]::bigint[] FROM public.audit_table_changes JOIN fx
    ON organization_id = expired), 'the held row and its entire suffix remain intact');
SELECT is((SELECT count(*) FROM public.retention_erasure_replay JOIN fx ON organization_id = expired),
  1::bigint, 'no replay events for held or skipped rows');
UPDATE public.retention_legal_holds SET released_at = now() WHERE record_id = (SELECT id FROM originals WHERE seq = 2);
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 2::bigint, 'release resumes at the held boundary');
SET LOCAL timezone TO 'UTC';
SELECT ok((SELECT count(*) = 3 AND count(DISTINCT o.seq) = 3 AND bool_and(
    e.root_relation_name = 'public.audit_table_changes' AND e.relation_name = 'public.audit_table_changes_integrity_old'
    AND e.record_key = to_jsonb(o) - 'seq')
  FROM originals o JOIN public.retention_erasure_replay e ON e.record_id = o.id AND e.organization_id = o.organization_id)
  AND (SELECT pg_temp.intact(expired) FROM fx), 'each deletion records its exact UTC key once and leaves a valid seal');
ROLLBACK TO custody;
CREATE FUNCTION pg_temp.reject_replay() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE foreign_key_violation USING MESSAGE = 'replay fixture'; END $$;
CREATE TRIGGER reject_replay BEFORE INSERT ON public.retention_erasure_replay
  FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_replay();
SELECT is(public.purge_log_retention_v1('[{"rel":"public.audit_table_changes","ts":"created_at","keep":"100 years"}]')
  #>> '{public.audit_table_changes,errors,0,sqlstate}', '23503', 'replay failure never enters row-wise FK fallback');
SELECT ok((SELECT table_changes_purged_through_seq = 0 AND pg_temp.intact(expired)
  FROM public.audit_trail_heads JOIN fx ON organization_id = expired)
  AND NOT EXISTS (SELECT FROM public.retention_erasure_replay JOIN fx ON organization_id = expired),
  'a replay failure rolls back the entire prefix and seal');
ROLLBACK TO custody;

SAVEPOINT corrupt;
SET LOCAL session_replication_role = replica;
UPDATE public.audit_table_changes SET row_new = NULL WHERE organization_id = (SELECT expired FROM fx) AND seq = 1;
SET LOCAL session_replication_role = origin;
SELECT is((SELECT public.audit_raw_verify_v1(expired)->>'first_problem_seq' FROM fx), '1',
  'nulling a payload without authorization is detected at the edited row');
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL, 'purge rejects an edited row');
ROLLBACK TO corrupt;
SET LOCAL session_replication_role = replica;
DELETE FROM public.audit_table_changes WHERE organization_id = (SELECT expired FROM fx) AND seq = 2;
SET LOCAL session_replication_role = origin;
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'a missing middle row is detected');
SELECT throws_ok('SELECT public.seal_audit_table_changes_v1(expired) FROM fx', '23514', NULL,
  'resealing cannot hide a missing row');
ROLLBACK TO corrupt;
SET LOCAL session_replication_role = replica;
SELECT pg_temp.add_raw(expired) FROM fx;
SET LOCAL session_replication_role = origin;
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'an unchained append is detected');
ROLLBACK TO corrupt;
UPDATE public.audit_seal_manifests SET signature = 'invalid' WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'a modified signature fails verification');
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL, 'a bad signature blocks purge');
ROLLBACK TO corrupt;
DELETE FROM public.audit_seal_manifests WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'a missing signed seal fails verification');
SELECT throws_ok('SELECT public.seal_audit_table_changes_v1(expired) FROM fx', '23514', NULL,
  'the sealer refuses to recreate missing evidence');
ROLLBACK TO corrupt;

SELECT is(public.purge_audit_table_changes_v1('100 years', 1), 1::bigint, 'one batch removes one expired row');
SELECT ok((SELECT table_changes_purged_through_seq = 1 AND pg_temp.intact(expired)
  FROM public.audit_trail_heads JOIN fx ON organization_id = expired), 'a partial purge seals the retained suffix');
SELECT throws_ok('DELETE FROM public.audit_table_changes WHERE organization_id = (SELECT expired FROM fx) AND seq = 3',
  '42501', NULL, 'a suffix deletion cannot skip the remaining first row');
SELECT is((SELECT count(*) FROM public.audit_table_changes JOIN fx ON organization_id = expired),
  2::bigint, 'both retained rows remain');
SELECT is((public.purge_log_retention_v1(
  '[{"rel":"public.audit_table_changes","ts":"created_at","keep":"100 years"}]', 10)
  ->'public.audit_table_changes'->>'deleted')::bigint, 2::bigint, 'the hourly purge removes the remaining prefix');
SELECT ok((SELECT table_changes_purged_through_seq = 3 AND table_changes_purged_hash = table_changes_last_hash
  AND table_changes_merkle_root = '' AND pg_temp.intact(expired)
  FROM public.audit_trail_heads JOIN fx ON organization_id = expired), 'a fully purged suffix retains its signed boundary');
SAVEPOINT empty_suffix;
UPDATE public.audit_trail_heads SET table_changes_last_hash = 'invalid' WHERE organization_id = (SELECT expired FROM fx);
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'an empty suffix still checks the tip hash');
ROLLBACK TO empty_suffix;
DELETE FROM public.audit_seal_manifests WHERE organization_id = (SELECT expired FROM fx) AND purged_through_seq = 3;
SELECT ok((SELECT NOT pg_temp.intact(expired) FROM fx), 'an earlier seal cannot replace missing purge evidence');
ROLLBACK TO empty_suffix;
SELECT pg_temp.add_raw(expired) FROM fx;
SELECT pg_temp.add_raw(expired, '1900-01-06') FROM fx;
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 0::bigint,
  'an expired append cannot skip a fresh row');
SELECT ok((SELECT pg_temp.intact(expired) FROM fx), 'the new suffix continues from the purged hash');

-- Exercise the real eraser, including an old prefix followed by new operational rows.
SELECT pg_temp.add_raw(erased, d) FROM fx, generate_series('1900-01-07'::timestamptz, '1900-01-08', '1 day') d;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Audit fixture', 'raw-' || id FROM fx, unnest(ARRAY[org, other, erased]) id;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.organization_lifecycle (organization_id, status) SELECT erased, 'closed' FROM fx
  ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
SELECT public.seal_audit_table_changes_v1(erased) FROM fx;
DO $erase$
BEGIN
  FOR n IN 1..40 LOOP
    EXIT WHEN public.tenant_erase_batch_v1((SELECT erased FROM fx), 20);
  END LOOP;
END $erase$;
SELECT is(current_setting('application_name'), 'audit.test', 'tenant erasure restores the caller label');
SELECT ok((SELECT count(DISTINCT redaction_signature) = 2 AND bool_and(row_new IS NULL)
  FROM public.audit_table_changes JOIN fx ON organization_id = erased WHERE seq IN (1, 2)),
  'tenant erasure signs each cleared row separately');
SELECT ok((SELECT pg_temp.intact(erased) FROM fx), 'authorized erasure preserves the original chain');
SAVEPOINT evidence;
SET LOCAL session_replication_role = replica;
UPDATE public.audit_table_changes SET redaction_signature = NULL WHERE organization_id = (SELECT erased FROM fx) AND seq = 1;
SET LOCAL session_replication_role = origin;
SELECT ok((SELECT NOT pg_temp.intact(erased) FROM fx), 'erased rows require evidence');
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL, 'missing evidence also blocks purge');
ROLLBACK TO evidence;
SET LOCAL session_replication_role = replica;
UPDATE public.audit_table_changes SET redaction_signature = (SELECT redaction_signature FROM public.audit_table_changes
  WHERE organization_id = (SELECT erased FROM fx) AND seq = 2) WHERE organization_id = (SELECT erased FROM fx) AND seq = 1;
SET LOCAL session_replication_role = origin;
SELECT ok((SELECT NOT pg_temp.intact(erased) FROM fx), 'evidence cannot be copied between erased rows');
SELECT throws_ok('SELECT public.purge_audit_table_changes_v1()', '23514', NULL, 'replayed evidence blocks purge');
ROLLBACK TO evidence;
SELECT is(public.purge_audit_table_changes_v1('100 years', 10), 2::bigint, 'verified erased prefix is purgeable');
SELECT ok((SELECT pg_temp.intact(erased) FROM fx), 'a redacted retained suffix remains verifiable');

INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client, org, 'Audit client', 'audit-' || client, 'active' FROM fx;
INSERT INTO public.senders (id, client_id, name, status) SELECT sender, client, 'Sender', 'active' FROM fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT v.id, org, v.id || '@example.test', 'Audit user', v.kind, 'active', v.scope, v.scope_id
  FROM fx, LATERAL (VALUES (admin, 'ops_admin', 'tenant', NULL::uuid), (staff, 'super_admin', 'platform', NULL),
    (client_user, 'client_admin', 'client', client), (sender_user, 'sender_user', 'sender', sender)) v(id, kind, scope, scope_id);
SELECT pg_temp.add_raw(org) FROM fx;
SELECT public.seal_audit_events_v1();
SELECT public.run_audit_table_changes_sealer_v1();
SELECT pg_temp.act(admin) FROM fx;
SELECT ok((api.ui_verify_audit_table_changes_v1()->>'intact')::boolean, 'tenant admin verifies own chain');
CREATE TEMP TABLE exported AS SELECT api.ui_get_audit_seal_manifest_v1() AS manifest;
SELECT ok((SELECT manifest->>'signature' = encode(hmac(convert_to(manifest->>'signed_payload', 'UTF8'),
  convert_to(material, 'UTF8'), 'sha256'), 'hex') AND (manifest->>'signed_payload')::jsonb = manifest->'head_snapshot'
  AND manifest #>> '{head_snapshot,organization_id}' = org::text
  AND manifest #>> '{head_snapshot,audit_events_last_hash}' = last_hash
  FROM exported, signing, fx JOIN public.audit_trail_heads ON organization_id = org),
  'the external signing input authenticates both tenant heads');
SELECT throws_ok('SELECT api.ui_verify_audit_table_changes_v1(other) FROM fx', '42501', NULL, 'cross-tenant verify denied');
SELECT throws_ok('SELECT api.ui_get_audit_seal_manifest_v1(other) FROM fx', '42501', NULL, 'cross-tenant export denied');
SELECT pg_temp.act(client_user) FROM fx;
SELECT throws_ok('SELECT api.ui_verify_audit_table_changes_v1()','42501', NULL, 'client verification denied');
SELECT throws_ok('SELECT api.ui_get_audit_seal_manifest_v1()','42501', NULL, 'client export denied');
SELECT pg_temp.act(sender_user) FROM fx;
SELECT throws_ok('SELECT api.ui_verify_audit_table_changes_v1()','42501', NULL, 'sender verification denied');
SELECT throws_ok('SELECT api.ui_get_audit_seal_manifest_v1()','42501', NULL, 'sender export denied');
SELECT pg_temp.act(staff) FROM fx;
SELECT throws_ok('SELECT api.ui_get_audit_seal_manifest_v1()','42501', NULL, 'unresolved platform organization denied');
INSERT INTO public.tenant_support_sessions (organization_id, staff_user_id, reason, expires_at)
  SELECT org, staff, 'Synthetic test', now() + INTERVAL '1 hour' FROM fx;
SELECT throws_ok('SELECT api.ui_verify_audit_table_changes_v1(org) FROM fx','42501', NULL, 'support verification denied');
SELECT throws_ok('SELECT api.ui_get_audit_seal_manifest_v1(org) FROM fx','42501', NULL, 'support export denied');
SELECT * FROM finish();
ROLLBACK;
