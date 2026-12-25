-- Row policies check access once per statement. These cases change the caller, role, scope and
-- policy between statements of one transaction: no answer may survive the change.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE TEMP TABLE ids AS SELECT
  gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client, gen_random_uuid() AS other_client,
  gen_random_uuid() AS reader, gen_random_uuid() AS outsider, gen_random_uuid() AS blocked;
GRANT SELECT ON ids TO authenticated;

INSERT INTO public.organizations(id, name, slug, billing_status)
  SELECT org, 'Once own', 'once-' || org, 'active' FROM ids
  UNION ALL SELECT other_org, 'Once other', 'once-' || other_org, 'active' FROM ids;
INSERT INTO public.clients(id, organization_id, name, slug, status)
  SELECT client, org, 'Once client', 'once-' || client, 'active' FROM ids
  UNION ALL SELECT other_client, other_org, 'Once other client', 'once-' || other_client, 'active' FROM ids;
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
  SELECT gen_random_uuid(), org, client, 'Own ' || n, '+96650000000' || n FROM ids, generate_series(1, 3) n
  UNION ALL SELECT gen_random_uuid(), other_org, other_client, 'Other', '+966500000009' FROM ids;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT reader, org, reader || '@example.invalid', 'Reader', 'ops_admin', 'active', 'tenant' FROM ids
  UNION ALL SELECT blocked, org, blocked || '@example.invalid', 'Blocked', 'ops_admin', 'active', 'tenant' FROM ids
  UNION ALL SELECT outsider, other_org, outsider || '@example.invalid', 'Outsider', 'ops_admin', 'active', 'tenant' FROM ids;

-- Give each user one test role, so a case controls its capabilities exactly.
CREATE FUNCTION pg_temp.set_caps(p_scope_id uuid, p_user uuid, p_caps text[], p_denies jsonb DEFAULT '[]',
  p_scope text DEFAULT 'tenant') RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_policy jsonb; v_version int; v_role text := 'qa_once_' || replace(p_user::text, '-', '');
BEGIN
  PERFORM set_config('request.jwt.claims', '{}', TRUE);
  SELECT policy INTO v_policy FROM public.resolve_access_control_policy_v1(p_scope, p_scope_id, FALSE);
  SELECT version INTO v_version FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := v_policy || jsonb_build_object(
    'denies', p_denies,
    'roles', (SELECT jsonb_agg(r) FROM jsonb_array_elements(v_policy->'roles') r WHERE r->>'key' <> v_role)
      || jsonb_build_array(jsonb_build_object('key', v_role, 'capability_keys', to_jsonb(p_caps))),
    'assignments', (v_policy->'assignments') || jsonb_build_object('user_id',
      COALESCE(v_policy#>'{assignments,user_id}', '{}') || jsonb_build_object(p_user::text, jsonb_build_array(v_role))));
  PERFORM public.upsert_settings_value_v1('access_control_policy', p_scope, p_scope_id, v_policy, v_version, 'Rollback-only access case');
END $$;
CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN '{}'
    ELSE jsonb_build_object('sub', p_user, 'role', 'authenticated')::text END, TRUE);
$$;
CREATE FUNCTION pg_temp.listed() RETURNS bigint LANGUAGE sql VOLATILE AS $$
  SELECT count(*) FROM public.recipients WHERE name LIKE 'Own %' OR name = 'Other';
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid), pg_temp.listed() TO authenticated;

SELECT pg_temp.set_caps(org, reader, ARRAY['recipients.read']) FROM ids;
SELECT pg_temp.set_caps(org, blocked, ARRAY['shipments.read']) FROM ids;
SELECT pg_temp.set_caps(other_org, outsider, ARRAY['recipients.read']) FROM ids;

SET LOCAL ROLE authenticated;
PREPARE listing AS SELECT count(*) FROM public.recipients WHERE name LIKE 'Own %' OR name = 'Other';

-- 1. Another user in the same transaction, with a new and with a reused plan.
SELECT pg_temp.act_as(reader) FROM ids;
SELECT is(pg_temp.listed(), 3::bigint, 'reader sees the three rows of the organization');
SELECT results_eq('listing', ARRAY[3::bigint], 'prepared: reader');
SELECT pg_temp.act_as(blocked) FROM ids;
SELECT is(pg_temp.listed(), 0::bigint, 'a user without the capability sees nothing after the reader');
SELECT results_eq('listing', ARRAY[0::bigint], 'prepared: user without the capability');
SELECT pg_temp.act_as(outsider) FROM ids;
SELECT is(pg_temp.listed(), 1::bigint, 'a user of another organization sees only that organization');
SELECT results_eq('listing', ARRAY[1::bigint], 'prepared: user of another organization');
SET LOCAL plan_cache_mode = force_generic_plan;
SELECT results_eq('listing', ARRAY[1::bigint], 'generic plan: user of another organization');
SELECT pg_temp.act_as(NULL);
SELECT is(pg_temp.listed(), 0::bigint, 'no claims, no rows');
SELECT results_eq('listing', ARRAY[0::bigint], 'generic plan: no claims, no rows');
SELECT pg_temp.act_as(reader) FROM ids;
SELECT results_eq('listing', ARRAY[3::bigint], 'generic plan: the reader is admitted again');

-- 2. The policy changes inside the transaction.
RESET ROLE;
SELECT pg_temp.set_caps(org, reader, ARRAY['shipments.read']) FROM ids;
SELECT pg_temp.act_as(reader) FROM ids;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 0::bigint, 'a withdrawn capability closes the next statement');
SELECT results_eq('listing', ARRAY[0::bigint], 'prepared: withdrawn capability');
RESET ROLE;
SELECT pg_temp.set_caps(org, reader, ARRAY['recipients.read']) FROM ids;
SELECT pg_temp.act_as(reader) FROM ids;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 3::bigint, 'a returned capability opens the next statement');
RESET ROLE;
SELECT pg_temp.set_caps(org, reader, ARRAY['*'], '[{"capability_key":"recipients.*"}]') FROM ids;
SELECT pg_temp.act_as(reader) FROM ids;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 0::bigint, 'an explicit deny wins over a wildcard');
SELECT is(public.user_has_capability_v1('shipments.read'), TRUE, 'the wildcard still grants what is not denied');
RESET ROLE;
SELECT pg_temp.set_caps(org, reader, ARRAY['recipients.read']) FROM ids;

-- 3. The user row, scope or organization changes inside the transaction.
UPDATE public.users SET access_scope_type = 'client', access_scope_id = ids.client FROM ids WHERE users.id = ids.reader;
SELECT pg_temp.act_as(reader) FROM ids;
SELECT is(public.current_user_scope_type(), 'client', 'the scope is read again');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 0::bigint, 'the policy of the new scope decides, and it does not grant the role');
RESET ROLE;
SELECT pg_temp.set_caps(client, reader, ARRAY['recipients.read'], '[]', 'client') FROM ids;
SELECT pg_temp.act_as(reader) FROM ids;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 3::bigint, 'client scope reads its own client once that policy grants it');
SELECT is(public.user_has_capability_v1('recipients.read', 'client', other_client), FALSE,
  'client scope cannot evaluate another client') FROM ids;
RESET ROLE;
UPDATE public.users SET access_scope_type = 'tenant', access_scope_id = NULL, status = 'suspended' FROM ids WHERE users.id = ids.reader;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 0::bigint, 'a suspended user sees nothing');
RESET ROLE;
UPDATE public.users SET status = 'active' FROM ids WHERE users.id = ids.reader;
UPDATE public.organizations SET billing_status = 'suspended' FROM ids WHERE organizations.id = ids.org;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), 0::bigint, 'a suspended organization sees nothing');
RESET ROLE;
UPDATE public.organizations SET billing_status = 'active' FROM ids WHERE organizations.id = ids.org;

-- 4. The list function: totals of full and partial pages, and a switch of user.
SET LOCAL ROLE authenticated;
SELECT is(jsonb_build_array(l->'total', jsonb_array_length(l->'items'), l->'total_is_estimate'), '[3, 3, false]',
  'a page that is not full reports its length') FROM api.ui_list_resource_v1('recipients', '{}', 50) l;
SELECT is(jsonb_build_array(l->'total', jsonb_array_length(l->'items')), '[3, 3]',
  'a page that is exactly full still counts') FROM api.ui_list_resource_v1('recipients', '{}', 3) l;
SELECT is(jsonb_build_array(l->'total', jsonb_array_length(l->'items')), '[3, 2]',
  'a full page counts the rest') FROM api.ui_list_resource_v1('recipients', '{}', 2) l;
SELECT is(jsonb_build_array(l->'total', jsonb_array_length(l->'items')), '[3, 0]',
  'a page past the end keeps the total') FROM api.ui_list_resource_v1('recipients', '{}', 50, 10) l;
SELECT pg_temp.act_as(blocked) FROM ids;
SELECT throws_ok($$SELECT api.ui_list_resource_v1('recipients', '{}', 50)$$, '42501', NULL,
  'the list refuses the next user without the capability');

-- 5. The batch helper answers like the single check.
RESET ROLE;
SELECT pg_temp.set_caps(org, reader, ARRAY['tasks.*', 'hold.write'], '[{"capability_key":"tasks.complete"}]') FROM ids;
SELECT pg_temp.act_as(reader) FROM ids;
SELECT is(public.user_granted_capabilities_v1(k, 'tenant', org),
  ARRAY(SELECT c FROM unnest(k) c WHERE public.user_has_capability_v1(c, 'tenant', org)), 'batch and single checks agree')
  FROM ids, (VALUES (ARRAY['tasks.read', 'tasks.complete', 'hold.write', 'returns.write', '', NULL])) keys(k);
SELECT is(public.user_granted_capabilities_v1(ARRAY['tasks.read'], 'tenant', other_org), ARRAY[]::text[],
  'nothing is granted in another organization') FROM ids;
SELECT pg_temp.act_as(NULL);
SELECT is(public.user_granted_capabilities_v1(ARRAY['tasks.read'], 'tenant', org), ARRAY[]::text[],
  'nothing is granted without a user') FROM ids;

-- 6. Merging: the shortcut for an unchanged object must not skip a merge strategy.
SELECT is(public.deep_merge_jsonb(doc, doc), merged, label) FROM (VALUES
  ('{"a":{"b":[1],"c":2}}'::jsonb, '{"a":{"b":[1],"c":2}}'::jsonb, 'an unchanged object stays'),
  ('{"a":{"b":[1],"b__merge_strategy":"append"}}', '{"a":{"b":[1,1],"b__merge_strategy":"append"}}', 'an unchanged object still appends'),
  ('{"b":[1,2],"b__merge_strategy":"prepend"}', '{"b":[1,2,1,2],"b__merge_strategy":"prepend"}', 'an unchanged document still prepends')
) cases(doc, merged, label);

-- 7. Shape and grants.
SELECT is(count(*), 0::bigint, 'hot list policies keep no per-row check that depends only on the session')
  FROM pg_policy p
 WHERE p.polcmd IN ('r', '*')
   AND p.polrelid = ANY (ARRAY['public.shipments', 'public.recipients', 'public.addresses', 'public.clients', 'public.senders',
     'public.lookup_definitions', 'public.lookup_values', 'public.manual_review_tasks', 'public.route_plans', 'public.shipment_actions']::regclass[])
   AND regexp_replace(pg_get_expr(p.polqual, p.polrelid), '\( SELECT \w+\([^()]*\) AS \w+\)', '', 'g')
     ~ '(user_has_(resource_)?capability_v1|is_platform_user|current_user_\w+|user_can_write|ui_rpc_request_is_service_v1)\(';
SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), r || ' cannot execute ' || f)
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'ui_rpc_executor']) r,
       unnest(ARRAY['public.access_decision_policy_v1(text,uuid)', 'public.access_policy_caller_admitted_v1(text,uuid)',
                    'public.user_granted_capabilities_v1(text[],text,uuid)']) f;

SELECT * FROM finish();
ROLLBACK;
