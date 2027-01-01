BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(25);

SELECT has_table('public', 'feature_flag_overrides', 'durable feature-flag override rows exist');
SELECT has_table('public', 'feature_flag_override_audit', 'override audit rows exist');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.feature_flag_overrides'::regclass), 'override rows have RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.feature_flag_override_audit'::regclass), 'override audit has RLS');
SELECT has_function('public', 'feature_flag_matches_v1', ARRAY['public.feature_flags', 'uuid', 'uuid', 'uuid', 'uuid']::name[], 'resolver signature remains stable');
SELECT is((SELECT ladder_rank FROM public.scope_type_registry WHERE scope_type = 'user'), 50, 'user is the highest ladder tier');
SELECT has_function('api', 'set_feature_flag_override_v1', ARRAY['jsonb']::name[], 'browser API wrapper has the exact jsonb contract');

DO $fixture$
DECLARE
  v_flag public.feature_flags%ROWTYPE;
  v_org uuid := '11111111-1111-1111-1111-111111111111';
  v_client uuid := '22222222-2222-2222-2222-222222222222';
  v_sender uuid := '33333333-3333-3333-3333-333333333333';
  v_user uuid := '44444444-4444-4444-4444-444444444444';
BEGIN
  INSERT INTO public.feature_flags(name, scope_type, enabled, rollout_percentage, conditions, stopped_at)
    VALUES ('pgtap.sys04.' || replace(gen_random_uuid()::text, '-', ''), 'global', true, 100, '{}'::jsonb, NULL)
    RETURNING * INTO v_flag;
  INSERT INTO public.feature_flag_overrides(feature_flag_id, scope_type, scope_id, enabled, rollout_percentage, reason)
    VALUES
      (v_flag.id, 'global', NULL, true, 100, 'global baseline'),
      (v_flag.id, 'tenant', v_org, false, 100, 'tenant deny'),
      (v_flag.id, 'client', v_client, true, 100, 'client allow'),
      (v_flag.id, 'sender', v_sender, false, 100, 'sender deny'),
      (v_flag.id, 'user', v_user, true, 100, 'user allow');
  PERFORM set_config('test.sys04.flag', v_flag.id::text, true);
  PERFORM set_config('test.sys04.org', v_org::text, true);
  PERFORM set_config('test.sys04.client', v_client::text, true);
  PERFORM set_config('test.sys04.sender', v_sender::text, true);
  PERFORM set_config('test.sys04.user', v_user::text, true);
END;
$fixture$;

SELECT ok(public.feature_flag_matches_v1(
  (SELECT f FROM public.feature_flags f WHERE f.id = current_setting('test.sys04.flag')::uuid),
  current_setting('test.sys04.org')::uuid, current_setting('test.sys04.client')::uuid,
  current_setting('test.sys04.sender')::uuid, current_setting('test.sys04.user')::uuid),
  'user override wins over sender, client and tenant');

UPDATE public.feature_flag_overrides SET enabled = false, reason = 'user deny'
 WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'user';
SELECT ok(NOT public.feature_flag_matches_v1(
  (SELECT f FROM public.feature_flags f WHERE f.id = current_setting('test.sys04.flag')::uuid),
  current_setting('test.sys04.org')::uuid, current_setting('test.sys04.client')::uuid,
  current_setting('test.sys04.sender')::uuid, current_setting('test.sys04.user')::uuid),
  'user deny remains authoritative');

UPDATE public.feature_flag_overrides SET enabled = true, reason = 'user allow', expires_at = now() - interval '1 minute'
 WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'user';
SELECT ok(NOT public.feature_flag_matches_v1(
  (SELECT f FROM public.feature_flags f WHERE f.id = current_setting('test.sys04.flag')::uuid),
  current_setting('test.sys04.org')::uuid, current_setting('test.sys04.client')::uuid,
  current_setting('test.sys04.sender')::uuid, current_setting('test.sys04.user')::uuid),
  'expired user allow falls through to the active sender deny');

UPDATE public.feature_flag_overrides SET expires_at = NULL
 WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'user';
SELECT ok(public.feature_flag_matches_v1(
  (SELECT f FROM public.feature_flags f WHERE f.id = current_setting('test.sys04.flag')::uuid),
  current_setting('test.sys04.org')::uuid, current_setting('test.sys04.client')::uuid,
  current_setting('test.sys04.sender')::uuid, current_setting('test.sys04.user')::uuid),
  'active user allow matches before the flag is stopped');

UPDATE public.feature_flags SET stopped_at = now() WHERE id = current_setting('test.sys04.flag')::uuid;
SELECT ok(NOT public.feature_flag_matches_v1(
  (SELECT f FROM public.feature_flags f WHERE f.id = current_setting('test.sys04.flag')::uuid),
  current_setting('test.sys04.org')::uuid, current_setting('test.sys04.client')::uuid,
  current_setting('test.sys04.sender')::uuid, current_setting('test.sys04.user')::uuid),
  'kill switch overrides the same active user allow');

SELECT is((SELECT count(*)::int FROM public.feature_flag_overrides WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid), 5, 'all precedence rows remain auditable');
SELECT is((SELECT count(*)::int FROM public.feature_flag_override_audit WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid), 0, 'direct fixture writes do not fabricate RPC audit');

SELECT ok(NOT EXISTS (
  SELECT 1
    FROM public.v_feature_flag_summary summary
    CROSS JOIN LATERAL jsonb_array_elements(summary.targeting->'overrides') override_row
   WHERE summary.id = current_setting('test.sys04.flag')::uuid
     AND override_row->>'scope_type' = 'user'
     AND (override_row->>'scope_id' IS NOT NULL OR override_row->>'reason' IS NOT NULL)
), 'override summaries redact target IDs and reasons without an owning tenant context');

SELECT is(public.feature_flag_override_target_owned_v1(
  'user', current_setting('test.sys04.user')::uuid), FALSE,
  'target ownership helper denies an unauthenticated or cross-tenant target');

-- Both rejected values are active in their catalogs. Membership alone is insufficient.
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
SELECT id, 'restored', 'Restored', 40, 'active'
FROM public.lookup_definitions WHERE category = 'feature_flag_override_action';
SELECT is(count(*), 2::bigint, 'source and restored are active lookup values')
FROM public.lookup_values v JOIN public.lookup_definitions d ON d.id = v.lookup_definition_id
WHERE (d.category, v.value) IN (('scope_type', 'source'), ('feature_flag_override_action', 'restored'))
  AND v.status = 'active' AND v.retired_at IS NULL;

SELECT throws_ok($$
  INSERT INTO public.feature_flag_overrides (feature_flag_id, scope_type, scope_id, enabled, reason)
  VALUES (current_setting('test.sys04.flag')::uuid, 'source', gen_random_uuid(), true, 'unsupported tier')
$$, '23514', 'Invalid lookup value for public.feature_flag_overrides.scope_type: "source" is not an allowed value for category "scope_type"',
  'inserts reject unsupported scope tiers even with a scope ID');
SELECT throws_ok($$
  UPDATE public.feature_flag_overrides SET scope_type = 'source'
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'user'
$$, '23514', 'Invalid lookup value for public.feature_flag_overrides.scope_type: "source" is not an allowed value for category "scope_type"',
  'updates enforce the same scope subset');

SELECT throws_ok($$
  UPDATE public.feature_flag_overrides SET scope_id = gen_random_uuid()
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'global'
$$, '23514', NULL, 'global scope cannot carry a target');
SELECT throws_ok($$
  UPDATE public.feature_flag_overrides SET scope_id = NULL
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'user'
$$, '23514', NULL, 'non-global scope requires a target');
WITH changed AS (
  UPDATE public.feature_flag_overrides SET scope_type = 'user', scope_id = gen_random_uuid()
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND scope_type = 'global'
  RETURNING scope_type
)
SELECT is((SELECT scope_type FROM changed), 'user', 'a valid scope and target change succeeds');

SELECT throws_ok($$
  INSERT INTO public.feature_flag_override_audit (feature_flag_id, action, reason)
  VALUES (current_setting('test.sys04.flag')::uuid, 'restored', 'unsupported action')
$$, '23514', 'Invalid lookup value for public.feature_flag_override_audit.action: "restored" is not an allowed value for category "feature_flag_override_action"',
  'adding an active action cannot expand the audit contract');
INSERT INTO public.feature_flag_override_audit (feature_flag_id, action, reason)
SELECT current_setting('test.sys04.flag')::uuid, action, 'audit contract'
FROM (VALUES ('created'), ('updated'), ('removed')) AS a(action);
SELECT throws_ok($$
  UPDATE public.feature_flag_override_audit SET action = 'restored'
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid AND action = 'created'
$$, '42501', 'feature_flag_override_audit is append-only', 'the statement guard rejects updates before row validation');
SELECT is(ARRAY(
  SELECT action FROM public.feature_flag_override_audit
  WHERE feature_flag_id = current_setting('test.sys04.flag')::uuid ORDER BY action
), ARRAY['created', 'removed', 'updated'], 'all three valid audit actions persist unchanged');

SELECT * FROM finish();
ROLLBACK;
