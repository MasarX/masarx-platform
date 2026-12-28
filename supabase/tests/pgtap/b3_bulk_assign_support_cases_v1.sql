-- Plan: frontend-design / Phase B / Subagent B3
-- pgTAP: bulk_assign_support_cases_v1 — capability gate + per-case envelope
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(13);

DO $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user_ops UUID := gen_random_uuid();
  v_user_client UUID := gen_random_uuid();
  v_case_a UUID := gen_random_uuid();
  v_case_b UUID := gen_random_uuid();
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO organizations (id, name, slug)
  VALUES (v_org, 'B3 Bulk Assign Org', 'b3-bulk-asg-' || left(v_org::text, 8));

  INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id)
  VALUES
    (v_user_ops, v_org, 'ops-' || left(v_user_ops::text, 8) || '@example.com', 'Ops', 'ops_admin', 'tenant', NULL),
    (v_user_client, v_org, 'cli-' || left(v_user_client::text, 8) || '@example.com', 'Cli', 'client_admin', 'tenant', NULL);

  INSERT INTO support_cases (id, organization_id, status, priority, subject)
  VALUES
    (v_case_a, v_org, 'open', 'medium', 'Bulk A'),
    (v_case_b, v_org, 'open', 'medium', 'Bulk B');

  PERFORM set_config('test.b3_user_ops', v_user_ops::text, true);
  PERFORM set_config('test.b3_user_client', v_user_client::text, true);
  PERFORM set_config('test.b3_case_a', v_case_a::text, true);
  PERFORM set_config('test.b3_case_b', v_case_b::text, true);

  EXECUTE 'RESET ROLE';
END $$;

-- Test 1: ops_admin can bulk-assign and envelope reports success_count=2
SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_ops'), true);
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.b3_user_ops'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT is(
  (public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', jsonb_build_array(
      current_setting('test.b3_case_a')::uuid,
      current_setting('test.b3_case_b')::uuid
    ),
    'assigned_to', current_setting('test.b3_user_ops')::uuid
  ))->>'success_count')::int,
  2,
  'bulk_assign_support_cases_v1 success_count=2 for two valid cases'
);
RESET ROLE;

-- Test 2: client_admin denied
SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_client'), true);
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.b3_user_client'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$ SELECT public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', jsonb_build_array(current_setting('test.b3_case_a')::uuid),
    'assigned_to', current_setting('test.b3_user_client')::uuid)) $$,
  '42501',
  NULL,
  'client_admin denied for bulk_assign_support_cases_v1'
);
RESET ROLE;

-- Test 3: empty array raises 23514
SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_ops'), true);
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.b3_user_ops'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$ SELECT public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', '[]'::jsonb,
    'assigned_to', current_setting('test.b3_user_ops')::uuid)) $$,
  '23514',
  NULL,
  'bulk_assign_support_cases_v1 rejects empty support_case_ids'
);
RESET ROLE;

-- Test 4: re-bulk-assign same target → already_processed_count = total
SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_ops'), true);
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.b3_user_ops'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT is(
  (public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', jsonb_build_array(
      current_setting('test.b3_case_a')::uuid,
      current_setting('test.b3_case_b')::uuid
    ),
    'assigned_to', current_setting('test.b3_user_ops')::uuid
  ))->>'already_processed_count')::int,
  2,
  'bulk_assign_support_cases_v1 idempotent for already-assigned cohort'
);
RESET ROLE;

-- Tests 5-13: what one call does with good, repeated, foreign and broken ids.
DO $$
DECLARE
  v_org UUID := (SELECT organization_id FROM users WHERE id = current_setting('test.b3_user_ops')::uuid);
  v_other_org UUID := gen_random_uuid();
  v_other_user UUID := gen_random_uuid();
  v_ids UUID[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 5));
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO organizations (id, name, slug)
  VALUES (v_other_org, 'B3 Other Org', 'b3-bulk-oth-' || left(v_other_org::text, 8));
  INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id)
  VALUES (v_other_user, v_other_org, 'oth-' || left(v_other_user::text, 8) || '@example.com', 'Oth', 'ops_admin', 'tenant', NULL);
  INSERT INTO support_cases (id, organization_id, status, priority, subject, version)
  VALUES
    (v_ids[1], v_org, 'open', 'medium', 'Bulk C', 1),
    (v_ids[2], v_org, 'open', 'medium', 'Bulk D', 1),
    (v_ids[3], v_other_org, 'open', 'medium', 'Other tenant', 1),
    -- The next version of this case does not fit the column, so every write to it fails.
    (v_ids[4], v_org, 'open', 'medium', 'Broken', 2147483647),
    (v_ids[5], v_org, 'open', 'medium', 'Bulk E', 1);
  PERFORM set_config('test.b3_ids', array_to_json(v_ids)::text, true);
  PERFORM set_config('test.b3_other_user', v_other_user::text, true);
  EXECUTE 'RESET ROLE';
END $$;

SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_ops'), true);
SELECT set_config('request.jwt.claims', json_build_object('sub', current_setting('test.b3_user_ops'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT set_config('test.b3_mixed', public.bulk_assign_support_cases_v1(jsonb_build_object(
  'support_case_ids', jsonb_build_array(
    current_setting('test.b3_ids')::jsonb->>0,
    'not-a-uuid',
    '00000000-0000-4000-8000-0000000000b3',
    current_setting('test.b3_ids')::jsonb->>2,
    current_setting('test.b3_ids')::jsonb->>0,
    current_setting('test.b3_ids')::jsonb->>1),
  'assigned_to', current_setting('test.b3_user_ops')))::text, true);
RESET ROLE;

SELECT is(
  (SELECT jsonb_agg(item->'status' ORDER BY n)
     FROM jsonb_array_elements(current_setting('test.b3_mixed')::jsonb->'items') WITH ORDINALITY AS i(item, n)),
  '["assigned", "invalid_id", "failed", "failed", "already_processed", "assigned"]'::jsonb,
  'every given id gets its own result, in the given order'
);
SELECT is(
  current_setting('test.b3_mixed')::jsonb - 'items' - 'correlation_id',
  '{"ok": false, "count": 6, "success_count": 2, "failure_count": 3, "already_processed_count": 1}'::jsonb,
  'the totals count every given id once'
);
SELECT is(
  (SELECT jsonb_agg(item->'error'->'sqlstate' ORDER BY n)
     FROM jsonb_array_elements(current_setting('test.b3_mixed')::jsonb->'items') WITH ORDINALITY AS i(item, n)
    WHERE item->>'status' = 'failed' AND NOT item ? 'version'),
  '["23503", "42501"]'::jsonb,
  'an unknown case and a case of another tenant keep the single-case errors'
);
SELECT ok(
  (SELECT assigned_to IS NULL AND version = 1 FROM support_cases
    WHERE id = (current_setting('test.b3_ids')::jsonb->>2)::uuid),
  'the case of another tenant is unchanged'
);
SELECT is(
  (SELECT jsonb_build_array(
     (SELECT count(*) FROM support_case_events e WHERE e.support_case_id = ANY (c.ids) AND e.event_type = 'support_case.assigned' AND e.case_version = 2),
     (SELECT count(*) FROM domain_events d WHERE d.resource_id = ANY (c.ids) AND d.event_type = 'support_case.assigned'),
     (SELECT count(*) FROM decision_log l WHERE l.resource_id = ANY (c.ids) AND l.decision_category = 'support_case.assign'))
     FROM (SELECT ARRAY(SELECT jsonb_array_elements_text(current_setting('test.b3_ids')::jsonb)::uuid) AS ids) c),
  '[2, 2, 2]'::jsonb,
  'each changed case has one case event, one domain event and one decision, also when its id is repeated'
);

-- One case that cannot be written does not stop the others.
SELECT set_config('request.jwt.claim.sub', current_setting('test.b3_user_ops'), true);
SET LOCAL ROLE authenticated;
SELECT is(
  (SELECT jsonb_agg(item->'status' ORDER BY n) FROM jsonb_array_elements(
     public.bulk_assign_support_cases_v1(jsonb_build_object(
       'support_case_ids', jsonb_build_array(current_setting('test.b3_ids')::jsonb->>3, current_setting('test.b3_ids')::jsonb->>4),
       'assigned_to', current_setting('test.b3_user_ops')))->'items') WITH ORDINALITY AS i(item, n)),
  '["failed", "assigned"]'::jsonb,
  'a case that cannot be written fails alone'
);
-- An assignee of another tenant is refused for every case.
SELECT is(
  (public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', jsonb_build_array(current_setting('test.b3_ids')::jsonb->>0, current_setting('test.b3_ids')::jsonb->>1),
    'assigned_to', current_setting('test.b3_other_user')))->>'failure_count')::int,
  2,
  'a person of another tenant cannot get the cases'
);
SELECT is(
  (public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', jsonb_build_array(current_setting('test.b3_ids')::jsonb->>0, current_setting('test.b3_ids')::jsonb->>1),
    'assigned_to', NULL))->>'success_count')::int,
  2,
  'a null assignee unassigns the cases'
);
SELECT throws_ok(
  $$ SELECT public.bulk_assign_support_cases_v1(jsonb_build_object(
    'support_case_ids', (SELECT jsonb_agg(gen_random_uuid()) FROM generate_series(1, 501)),
    'assigned_to', current_setting('test.b3_user_ops'))) $$,
  '23514',
  NULL,
  'more than 500 ids are refused'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
