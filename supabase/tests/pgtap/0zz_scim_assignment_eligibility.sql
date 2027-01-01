BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(110);

SELECT ok(NOT has_function_privilege(r,
  'public.enterprise_scim_sync_group_role_v1(uuid,uuid,uuid,text,text)', 'EXECUTE'),
  r || ' cannot bypass the atomic mutation boundary')
FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) r;

CREATE TEMP TABLE fixture AS
SELECT gen_random_uuid() org, gen_random_uuid() role_id, gen_random_uuid() node_id;
CREATE TEMP TABLE cohorts AS
SELECT action, NULL::uuid group_id FROM unnest(ARRAY['remove','deactivate','delete']) action;
CREATE TEMP TABLE members AS
SELECT action, kind, gen_random_uuid() user_id, gen_random_uuid() mapping,
       kind IN ('future','end','expired','node') AS blocked
FROM cohorts CROSS JOIN unnest(ARRAY['future','end','expired','node','manual','owned','history','absent']) kind;

INSERT INTO public.organizations (id, name, slug)
SELECT org, 'SCIM eligibility', 'scim-' || org FROM fixture;
INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar)
SELECT node_id, org, 'region', 'scim-region', 'Region', 'منطقة' FROM fixture;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT user_id, org, user_id || '@example.test', kind, 'ops_admin', 'active', 'tenant'
FROM fixture CROSS JOIN members;
INSERT INTO public.rbac_roles (id, organization_id, key, name)
SELECT role_id, org, 'scim_eligibility', 'SCIM eligibility' FROM fixture;
INSERT INTO public.enterprise_scim_users (id, organization_id, user_id, external_id)
SELECT mapping, org, user_id, action || '-' || kind FROM fixture CROSS JOIN members;

-- PostgreSQL now() is fixed for the transaction. Distinguish inclusive start
-- from exclusive end without sleeps or relying on the expiry sweep.
INSERT INTO public.rbac_user_role_assignments
  (organization_id, user_id, role_id, scope_node_id, assigned_at, effective_from, effective_to, revoked_at, metadata)
SELECT org, user_id, role_id, CASE WHEN kind = 'node' THEN node_id END, now() - interval '2 days',
  CASE WHEN kind = 'future' THEN now() + interval '1 microsecond'
       WHEN kind IN ('manual','owned') THEN now() ELSE now() - interval '1 day' END,
  CASE WHEN kind = 'end' THEN now() WHEN kind = 'expired' THEN now() - interval '1 microsecond'
       WHEN kind IN ('owned','manual') THEN now() + interval '1 microsecond' END,
  CASE WHEN kind = 'history' THEN now() - interval '1 hour' END,
  jsonb_build_object('source', CASE WHEN kind = 'manual' THEN 'manual' ELSE 'scim' END, 'fixture', kind)
FROM fixture CROSS JOIN members WHERE kind <> 'absent';

CREATE TEMP VIEW grants_now AS
SELECT m.action, m.kind, m.blocked, a.id, a.revoked_at, a.metadata, to_jsonb(a) AS snapshot
FROM public.rbac_user_role_assignments a JOIN members m USING (user_id)
JOIN fixture f ON f.org = a.organization_id AND f.role_id = a.role_id;
CREATE TEMP TABLE originals AS SELECT * FROM grants_now;
CREATE TEMP VIEW memberships AS
SELECT m.action, m.kind, gm.group_id FROM public.enterprise_scim_group_members gm
JOIN members m USING (user_id) JOIN fixture f ON f.org = gm.organization_id;
CREATE TEMP VIEW claims AS SELECT i.* FROM public.enterprise_scim_idempotency i JOIN fixture f ON i.organization_id = f.org;
CREATE TEMP VIEW audits AS SELECT a.* FROM public.enterprise_scim_audit a JOIN fixture f ON a.organization_id = f.org;

CREATE FUNCTION pg_temp.mutate(key text, operation text, resource uuid, payload jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.enterprise_scim_mutate_v1(org, NULL, key, encode(extensions.digest(
    jsonb_build_array(operation, resource, payload)::text, 'sha256'), 'hex'), operation, resource, payload)
  FROM fixture
$$;
CREATE FUNCTION pg_temp.create_payload(external_id text, entries jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('external_id', external_id, 'display_name', external_id,
    'role_key', 'scim_eligibility', 'members', entries)
$$;
CREATE FUNCTION pg_temp.patch_payload(op text, entries jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('operations', jsonb_build_array(
    jsonb_build_object('op', op, 'path', 'members', 'value', entries)))
$$;

UPDATE cohorts SET group_id = (pg_temp.mutate('empty-group', 'group.create', NULL,
  pg_temp.create_payload('deactivate', '[]'))->'body'->>'id')::uuid WHERE action = 'deactivate';

-- A good first member exercises rollback of a new grant as well as the
-- membership. The occupied second tuple must raise the Edge conflict code.
CREATE TEMP VIEW conflicts AS
SELECT b.kind, c.group_id, jsonb_build_array(
  jsonb_build_object('value', a.user_id), jsonb_build_object('value', b.user_id)) entries
FROM members b JOIN members a USING (action) JOIN cohorts c USING (action)
WHERE b.action = 'deactivate' AND b.blocked AND a.kind = 'absent';
SELECT throws_ok(format('SELECT pg_temp.mutate(%L, ''group.create'', NULL, %L::jsonb)',
    'conflict-create-' || kind, pg_temp.create_payload('conflict-' || kind, entries)),
  '23505', 'SCIM group role conflicts with an existing assignment', 'create rejects ' || kind) FROM conflicts;
SELECT throws_ok(format('SELECT pg_temp.mutate(%L, ''group.update'', %L, %L::jsonb)',
    'conflict-add-' || kind, group_id, pg_temp.patch_payload('add', entries)),
  '23505', 'SCIM group role conflicts with an existing assignment', 'add rejects ' || kind) FROM conflicts;
SELECT is((SELECT count(*) FROM claims WHERE idempotency_key LIKE 'conflict-%'), 0::bigint, 'no failed claims');
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key LIKE 'conflict-%'), 0::bigint, 'no failed audits');
SELECT is((SELECT count(*) FROM public.enterprise_scim_groups g JOIN fixture f ON f.org = g.organization_id),
  1::bigint, 'only the original group exists');
SELECT is((SELECT count(*) FROM memberships), 0::bigint, 'both membership batches rolled back');
SELECT is((SELECT count(*) FROM grants_now), 21::bigint, 'no partial grant survived');
SELECT is((SELECT count(*) FROM originals o JOIN grants_now a USING (id) WHERE a.snapshot = o.snapshot),
  21::bigint, 'all original assignments are unchanged');

CREATE TEMP TABLE requests AS
SELECT c.action, 'success-' || c.action AS key, c.group_id,
  CASE WHEN c.group_id IS NULL THEN 'group.create' ELSE 'group.update' END AS operation,
  CASE WHEN c.group_id IS NULL THEN pg_temp.create_payload(c.action, batch.entries)
       ELSE pg_temp.patch_payload('add', batch.entries) END AS payload
FROM cohorts c JOIN (
  SELECT action, jsonb_agg(jsonb_build_object('value', user_id) ORDER BY kind) entries
  FROM members WHERE NOT blocked GROUP BY action
) batch USING (action);
CREATE TEMP TABLE results AS SELECT action, pg_temp.mutate(key, operation, group_id, payload) result FROM requests;
UPDATE cohorts c SET group_id = (r.result->'body'->>'id')::uuid FROM results r WHERE r.action = c.action;
SELECT is((SELECT count(*) FROM results WHERE result->>'status' =
  CASE WHEN action = 'deactivate' THEN '200' ELSE '201' END), 3::bigint, 'successful create and PATCH');
SELECT is((SELECT count(*) FROM memberships), 12::bigint, 'each group has all eligible members');
SELECT is((SELECT count(*) FROM originals o JOIN grants_now a USING (id) WHERE a.snapshot = o.snapshot),
  21::bigint, 'inclusive-start grants reused without taking ownership, history unchanged');
SELECT is((SELECT count(*) FROM grants_now a JOIN requests r USING (action)
  WHERE a.kind IN ('history','absent') AND a.revoked_at IS NULL AND a.metadata->>'source' = 'scim'
    AND a.metadata->>'idempotency_key' = r.key AND a.snapshot->>'scope_node_id' IS NULL
    AND (a.snapshot->>'effective_from')::timestamptz = now() AND a.snapshot->>'effective_to' IS NULL),
  6::bigint, 'both paths insert a current global role for missing or revoked-only history');

-- Model memberships left over after an administrator changes scope/window.
INSERT INTO public.enterprise_scim_group_members (organization_id, group_id, user_id)
SELECT org, group_id, user_id FROM members JOIN cohorts USING (action) CROSS JOIN fixture WHERE blocked;
SELECT is(pg_temp.mutate('remove-members', 'group.update', group_id,
  pg_temp.patch_payload('remove', (SELECT jsonb_agg(jsonb_build_object('value', user_id))
    FROM members WHERE action = 'remove')))->>'status', '200', 'member removal succeeds')
FROM cohorts WHERE action = 'remove';
SELECT is(pg_temp.mutate('disable-group', 'group.update', group_id,
  '{"operations":[{"op":"replace","path":"active","value":false}]}')->>'status',
  '200', 'group deactivation succeeds') FROM cohorts WHERE action = 'deactivate';
SELECT is(pg_temp.mutate('delete-group', 'group.delete', group_id, '{}')->>'status',
  '204', 'group deletion succeeds') FROM cohorts WHERE action = 'delete';
SELECT is((SELECT count(*) FROM grants_now a JOIN originals o USING (id)
  WHERE a.snapshot = o.snapshot AND (o.blocked OR o.kind IN ('manual','history'))),
  18::bigint, 'all three exits preserve scoped, out-of-window, manual and historical assignments exactly');
SELECT is((SELECT count(*) FROM grants_now WHERE revoked_at = now() AND kind IN ('owned','history','absent')
  AND metadata->>'reason' = CASE action WHEN 'remove' THEN 'group_member_removed'
    WHEN 'deactivate' THEN 'group_deactivated' ELSE 'group_deleted' END),
  9::bigint, 'each exit revokes exactly the three eligible SCIM grants');
SELECT is((SELECT count(*) FROM memberships WHERE action <> 'deactivate'), 0::bigint, 'removed and deleted memberships are gone');

-- Replay after removal must return the stored response without revalidating
-- grants, recreating memberships or writing another audit.
SELECT is(pg_temp.mutate(q.key, q.operation, q.group_id, q.payload), r.result, q.action || ' exact replay')
FROM requests q JOIN results r USING (action);
SELECT is((SELECT count(*) FROM audits WHERE idempotency_key LIKE 'success-%'), 3::bigint, 'one audit per success');
SELECT is((SELECT count(*) FROM grants_now WHERE revoked_at IS NULL), 15::bigint, 'replay restores no grants');
SELECT is((SELECT count(*) FROM memberships), 8::bigint, 'only deactivated group memberships remain');

-- Exercise the same three exits while the effective view hides the grants.
-- The second group keeps one SCIM grant live across each interruption.
CREATE TEMP VIEW effective AS
SELECT m.action, m.kind FROM public.rbac_effective_assignments_v1 e
JOIN members m USING (user_id) JOIN fixture f ON f.org = e.organization_id AND f.role_id = e.role_id;
INSERT INTO public.organization_memberships (organization_id, user_id)
SELECT org, user_id FROM fixture CROSS JOIN members
ON CONFLICT (organization_id, user_id) DO UPDATE SET is_active = TRUE, valid_from = now(), valid_to = NULL;

CREATE FUNCTION pg_temp.interrupted_exit(interruption text, exit_action text) RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  tag text := interruption || '-' || exit_action;
  entries jsonb;
  target uuid;
  retained uuid;
  operation text := CASE WHEN exit_action = 'delete' THEN 'group.delete' ELSE 'group.update' END;
  payload jsonb;
  response jsonb;
BEGIN
  SELECT jsonb_agg(jsonb_build_object('value', user_id)) INTO entries
    FROM members WHERE action = exit_action AND kind IN ('owned','absent','manual');
  target := (pg_temp.mutate(tag || '-create', 'group.create', NULL,
    pg_temp.create_payload(tag, entries))->'body'->>'id')::uuid;
  retained := (pg_temp.mutate(tag || '-keep', 'group.create', NULL, pg_temp.create_payload(tag || '-keep',
    (SELECT jsonb_build_array(jsonb_build_object('value', user_id))
       FROM members WHERE action = exit_action AND kind = 'absent')))->'body'->>'id')::uuid;
  INSERT INTO public.enterprise_scim_group_members (organization_id, group_id, user_id)
    SELECT org, target, user_id FROM members CROSS JOIN fixture WHERE action = exit_action AND blocked;
  RETURN NEXT is((SELECT array_agg(kind ORDER BY kind) FROM effective WHERE action = exit_action),
    ARRAY['absent','manual','owned'], tag || ' starts with two SCIM grants and one manual grant');

  IF interruption = 'suspension' THEN
    UPDATE public.organizations SET billing_status = 'suspended' WHERE id = (SELECT org FROM fixture);
  ELSE
    UPDATE public.organization_memberships SET is_active = FALSE WHERE organization_id = (SELECT org FROM fixture);
  END IF;
  RETURN NEXT is((SELECT count(*) FROM effective WHERE action = exit_action), 0::bigint, tag || ' hides all access');
  RETURN NEXT throws_ok(format('SELECT pg_temp.mutate(%L, ''group.create'', NULL, %L::jsonb)',
    tag || '-retry', pg_temp.create_payload(tag || '-retry', entries)),
    '23505', 'SCIM group role conflicts with an existing assignment', tag || ' cannot reuse a hidden grant');
  payload := CASE exit_action
    WHEN 'remove' THEN pg_temp.patch_payload('remove', (SELECT jsonb_agg(jsonb_build_object('value', user_id))
      FROM members WHERE action = exit_action AND kind <> 'history'))
    WHEN 'deactivate' THEN '{"operations":[{"op":"replace","path":"active","value":false}]}'::jsonb
    ELSE '{}'::jsonb END;
  response := pg_temp.mutate(tag || '-exit', operation, target, payload);
  RETURN NEXT is(response->>'status', CASE WHEN exit_action = 'delete' THEN '204' ELSE '200' END, tag || ' succeeds');
  RETURN NEXT is((SELECT count(*) FROM grants_now WHERE action = exit_action AND kind = 'owned'
    AND revoked_at = now() AND metadata->>'idempotency_key' = tag || '-exit'
    AND metadata->>'reason' = CASE exit_action WHEN 'remove' THEN 'group_member_removed'
      WHEN 'deactivate' THEN 'group_deactivated' ELSE 'group_deleted' END),
    1::bigint, tag || ' revokes the final owned grant with the exit reason');
  RETURN NEXT is((SELECT count(*) FROM grants_now a JOIN originals o USING (id)
    WHERE a.action = exit_action AND (a.blocked OR a.kind = 'manual') AND a.snapshot = o.snapshot),
    5::bigint, tag || ' preserves manual, scoped and out-of-window grants');

  IF interruption = 'suspension' THEN
    UPDATE public.organizations SET billing_status = 'active' WHERE id = (SELECT org FROM fixture);
  ELSE
    UPDATE public.organization_memberships SET is_active = TRUE WHERE organization_id = (SELECT org FROM fixture);
  END IF;
  RETURN NEXT is((SELECT array_agg(kind ORDER BY kind) FROM effective WHERE action = exit_action),
    ARRAY['absent','manual'], tag || ' restores only the other group and manual grant');
  RETURN NEXT is(pg_temp.mutate(tag || '-exit', operation, target, payload), response, tag || ' replays after restoration');
  RETURN NEXT is((SELECT count(*) FROM audits WHERE idempotency_key = tag || '-exit'), 1::bigint, tag || ' one audit');
  RETURN NEXT is((SELECT count(*) FROM claims WHERE idempotency_key = tag || '-exit'), 1::bigint, tag || ' one claim');
  RETURN NEXT is(pg_temp.mutate(tag || '-cleanup', 'group.delete', retained, '{}')->>'status',
    '204', tag || ' removes the remaining group');
  RETURN NEXT is((SELECT array_agg(kind ORDER BY kind) FROM effective WHERE action = exit_action),
    ARRAY['manual'], tag || ' leaves only the manual grant');
END;
$$;
SELECT result FROM cohorts CROSS JOIN unnest(ARRAY['suspension','inactive']) interruption
CROSS JOIN LATERAL pg_temp.interrupted_exit(interruption, action) result;

-- Unlike group changes, user deprovisioning crosses scope and ownership.
CREATE TEMP TABLE deprovisioned AS
SELECT action, pg_temp.mutate('user-' || action || '-' || kind,
  CASE WHEN action = 'delete' THEN 'user.delete' ELSE 'user.update' END,
  mapping, '{"active":false}') AS result
FROM members WHERE action IN ('deactivate','delete') AND (blocked OR kind = 'manual');
SELECT is((SELECT count(*) FROM deprovisioned WHERE action = 'deactivate' AND result->>'status' = '200'),
  5::bigint, 'full user deactivation succeeds for all protected group cases');
SELECT is((SELECT count(*) FROM deprovisioned WHERE action = 'delete' AND result->>'status' = '204'),
  5::bigint, 'full user deletion succeeds for all protected group cases');
SELECT is((SELECT count(*) FROM grants_now WHERE action IN ('deactivate','delete') AND revoked_at IS NULL),
  0::bigint, 'user deprovisioning revokes even node-only, future, expired and manual grants');
SELECT is((SELECT count(*) FROM grants_now WHERE action = 'remove' AND revoked_at IS NULL),
  5::bigint, 'other users holding the same role are unaffected');
SELECT * FROM finish();
ROLLBACK;
