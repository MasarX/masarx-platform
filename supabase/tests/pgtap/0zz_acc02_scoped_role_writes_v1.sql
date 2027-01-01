-- ACC-02: exercise the exposed RPCs as real callers, including the slot shared
-- by the role-ID and role-key contracts. No fixture inserts an assignment.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(r, 'public.rbac_mutate_assignment_v1(text,jsonb,uuid)', 'EXECUTE'),
          r || ' cannot bypass either RPC capability gate')
  FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) r;

CREATE FUNCTION pg_temp.act(p_actor uuid) RETURNS void LANGUAGE plpgsql AS $test$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_actor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role','authenticated','sub',p_actor)::text, true);
END;
$test$;

CREATE FUNCTION pg_temp.receipt(p_result jsonb, p_id uuid, p_node uuid, p_action text, p_point text,
                                p_category text, p_event text, p_reason text)
RETURNS text LANGUAGE plpgsql AS $test$
BEGIN
  RETURN ok(p_id IS NOT NULL AND p_result @> jsonb_build_object(
    'ok', true, 'action', p_action, 'idempotent_no_op', p_action = 'noop',
    'rbac_user_role_assignment_id', p_id, 'scope_node_id', p_node)
    AND EXISTS (
      SELECT FROM public.rbac_user_role_assignments a
      JOIN public.decision_log d ON d.resource_id = a.id AND d.organization_id = a.organization_id
      JOIN public.domain_events e ON e.resource_id = a.id AND e.organization_id = a.organization_id
        AND e.correlation_id = d.correlation_id
      WHERE a.id = p_id AND a.scope_node_id IS NOT DISTINCT FROM p_node
        AND d.id = (p_result->>'settings_resolution_id')::uuid
        AND d.correlation_id = (p_result->>'correlation_id')::uuid
        AND d.decision_point = p_point AND d.decision_category = p_category AND d.decision_outcome = p_action
        AND e.event_type = p_event AND e.payload = d.decision_inputs
        AND d.decision_inputs @> jsonb_build_object('scope_node_id', p_node, 'role_id', a.role_id,
          'reason', p_reason, 'idempotent_no_op', p_action = 'noop')
    ), p_point || ' ' || p_action || ' returns the exact assignment, scope and correlated audit');
END;
$test$;

CREATE FUNCTION pg_temp.scoped_writes() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid(); away uuid := gen_random_uuid();
  admin_id uuid := gen_random_uuid(); target uuid := gen_random_uuid(); peer uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  admin_node uuid := gen_random_uuid(); target_node uuid := gen_random_uuid();
  first_node uuid := gen_random_uuid(); sibling uuid := gen_random_uuid(); hidden uuid := gen_random_uuid();
  foreign_node uuid := gen_random_uuid(); platform_node uuid;
  role_id_1 uuid := gen_random_uuid(); role_id_2 uuid := gen_random_uuid(); foreign_role uuid := gen_random_uuid();
  by_id jsonb := jsonb_build_object('user_id', target, 'role_id', role_id_1);
  by_key jsonb := jsonb_build_object('target_user_id', target, 'role_key', 'acc02_dispatch');
  at_first jsonb := jsonb_build_object('scope_node_id', first_node);
  at_sibling jsonb := jsonb_build_object('scope_node_id', sibling);
  window_end timestamptz := now() + interval '2 hours';
  original uuid; renewed uuid; moved uuid; tenant_id uuid; exact jsonb;
  result jsonb; replay jsonb; item record; bad jsonb; bad_node uuid;
  probe_id uuid; probe jsonb; expected jsonb;
  before_decisions bigint; before_events bigint;
BEGIN
  INSERT INTO public.organizations (id,name,slug)
    VALUES (home,'Role writes','writes-' || home),(away,'Other organization','writes-' || away);
  INSERT INTO public.users (id,organization_id,email,full_name,user_type,status,access_scope_type)
    SELECT id,org,id || '@example.test','Role test',kind,'active','tenant' FROM (VALUES
      (admin_id,home,'ops_admin'),(target,home,'sender_user'),(peer,away,'ops_admin')) u(id,org,kind);
  INSERT INTO public.users (id,organization_id,email,full_name,user_type,status,access_scope_type)
    VALUES (staff,home,staff || '@example.test','Staff','super_admin','active','platform');
  INSERT INTO public.organization_memberships (organization_id,user_id,role_key) VALUES
    (home,admin_id,'org_admin'),(home,target,'member'),(away,peer,'org_admin'),(away,admin_id,'org_admin');
  INSERT INTO public.hierarchy_nodes (id,organization_id,node_type,node_key,label_en,label_ar,source_table,source_id)
  VALUES (first_node,home,'branch','first','First','أول',NULL,NULL),
         (sibling,home,'branch','sibling','Second','ثان',NULL,NULL),
         (hidden,home,'branch','hidden','Hidden','مخفي',NULL,NULL),
         (foreign_node,away,'branch','other','Other','آخر',NULL,NULL),
         (admin_node,home,'user',admin_id::text,'Admin','مدير','users',admin_id),
         (target_node,home,'user',target::text,'Target','مستخدم','users',target);
  INSERT INTO public.hierarchy_edges (parent_node_id,child_node_id) VALUES
    (first_node,admin_node),(sibling,admin_node),(first_node,target_node),(sibling,target_node),(hidden,target_node);
  SELECT id INTO STRICT platform_node FROM public.hierarchy_nodes WHERE node_type = 'platform';
  INSERT INTO public.rbac_roles (id,organization_id,key,name) VALUES
    (role_id_1,home,'acc02_dispatch','Dispatch'),(role_id_2,home,'acc02_other','Other'),
    (foreign_role,away,'acc02_dispatch','Dispatch');
  INSERT INTO public.rbac_role_permissions (organization_id,role_id,permission_id)
    SELECT home,role_id_1,lv.id FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'rbac_permission' AND lv.value = 'shipments.read';

  PERFORM pg_temp.act(target);
  SET LOCAL ROLE authenticated;
  FOR item IN SELECT * FROM (VALUES
    ('rbac_grant_role_v1',by_id),('rbac_revoke_role_v1',by_id),
    ('grant_user_role_v1',by_key),('revoke_user_role_v1',by_key)) calls(rpc,args)
  LOOP
    RETURN NEXT throws_ok(format('SELECT api.%I(p_args => %L::jsonb, p_scope_node_id => %L::uuid)',
      item.rpc, item.args || at_first, first_node), '42501',NULL,item.rpc || ' overload keeps the capability gate');
    RETURN NEXT throws_ok(format('SELECT api.%I(%L::jsonb)',item.rpc,item.args || at_first),
      '42501',NULL,item.rpc || ' denies a reachable member without administration authority');
  END LOOP;
  RESET ROLE;

  PERFORM pg_temp.act(admin_id);
  SET LOCAL ROLE authenticated;
  FOR item IN SELECT * FROM (VALUES
    ('rbac_grant_role_v1',by_id),('rbac_revoke_role_v1',by_id),
    ('grant_user_role_v1',by_key),('revoke_user_role_v1',by_key)) calls(rpc,args)
  LOOP
    RETURN NEXT ok(NOT has_function_privilege('anon',format('api.%I(jsonb,uuid)',item.rpc),'EXECUTE')
      AND NOT has_function_privilege('ui_rpc_executor',format('api.%I(jsonb,uuid)',item.rpc),'EXECUTE')
      AND has_function_privilege('service_role',format('api.%I(jsonb,uuid)',item.rpc),'EXECUTE'),
      item.rpc || ' overload preserves the API caller boundary');
    RETURN NEXT throws_ok(format('SELECT api.%I(p_args => %L::jsonb, p_scope_node_id => %L::uuid)',
      item.rpc, item.args || at_first, sibling), '22023', 'scope_node_id must match p_scope_node_id',
      item.rpc || ' rejects conflicting selectors before dispatch');
    RETURN NEXT throws_ok(format('SELECT api.%I(%L::jsonb, NULL::uuid)',item.rpc,item.args || at_first),
      '22023',NULL,item.rpc || ' rejects a null handshake');
    RETURN NEXT throws_ok(format('SELECT api.%I(%L::jsonb, %L::uuid)',item.rpc,item.args,first_node),
      '22023',NULL,item.rpc || ' requires the same scope inside p_args');
  END LOOP;
  FOREACH bad IN ARRAY ARRAY[
    '{"scope_node_id":""}'::jsonb,'{"scope_node_id":"invalid"}','{"scope_node_id":{}}',
    '{"scope_node_id":[]}','{"scope_node_id":false}','{"scopeId":null}','{"scope_type":"branch"}',
    jsonb_build_object('scope_id',first_node),jsonb_build_object('scope_node_ids',jsonb_build_array(first_node))
  ] LOOP
    RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || bad),
      '22023',NULL,'unsupported grant scope never becomes tenant-wide: ' || bad::text);
    RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',by_key || bad),
      '22023',NULL,'invalid scope cannot trigger a successful empty revoke: ' || bad::text);
  END LOOP;
  FOREACH bad_node IN ARRAY ARRAY[hidden,foreign_node,platform_node,gen_random_uuid()]::uuid[] LOOP
    RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || jsonb_build_object('scope_node_id',bad_node)),
      '42501',NULL,'hidden, foreign, platform and missing nodes are unavailable');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first ||
    jsonb_build_object('role_id',foreign_role)), '23503',NULL,'role id is tenant bound');
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first ||
    jsonb_build_object('target_user_id',peer)), '23503',NULL,'role key cannot cross tenants');
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || jsonb_build_object('target_user_id',staff)),
    '23503',NULL,'a tenant administrator cannot assign roles to platform staff in their tenant');
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',jsonb_build_object('organization_id',away,
    'user_id',peer,'role_id',foreign_role,'scope_node_id',foreign_node)), '23503',NULL,
    'a second membership does not move the caller’s write authority');
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first ||
    jsonb_build_object('effective_to',now())), '22023',NULL,'a new window must extend beyond now');
  RESET ROLE;

  UPDATE public.hierarchy_nodes SET is_active = FALSE WHERE id = first_node;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first),
    '42501',NULL,'inactive node rejects a grant even with a hierarchy path');
  RESET ROLE;
  UPDATE public.hierarchy_nodes SET is_active = TRUE WHERE id = first_node;
  UPDATE public.rbac_roles SET is_active = FALSE WHERE id = role_id_1;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first),
    '23503',NULL,'inactive role cannot create dormant access');
  RESET ROLE;
  UPDATE public.rbac_roles SET is_active = TRUE WHERE id = role_id_1;
  UPDATE public.users SET status = 'suspended' WHERE id = target;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first),
    '23503',NULL,'suspended user cannot receive a role');
  RESET ROLE;
  UPDATE public.users SET status = 'active' WHERE id = target;
  UPDATE public.organization_memberships SET valid_from = now()-interval '1 hour',valid_to = now()
    WHERE organization_id = home AND user_id = target;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first),
    '42501',NULL,'expired membership denies a scoped grant');
  RESET ROLE;
  UPDATE public.organization_memberships SET valid_to = NULL WHERE organization_id = home AND user_id = target;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.rbac_user_role_assignments WHERE role_id IN (role_id_1,foreign_role))
    AND NOT EXISTS (SELECT FROM public.decision_log WHERE organization_id IN (home,away)
      AND decision_point IN ('rbac_grant_role_v1','rbac_revoke_role_v1','grant_user_role_v1','revoke_user_role_v1'))
    AND NOT EXISTS (SELECT FROM public.domain_events WHERE organization_id IN (home,away)
      AND (event_type LIKE 'rbac_user_role_assignment.%' OR event_type LIKE 'users.role_%')),
    'refused calls leave no assignments, role decisions or role events');

  SET LOCAL ROLE authenticated;
  result := api.rbac_grant_role_v1(p_args => by_id || at_first || jsonb_build_object('reason','initial','effective_to',window_end),
    p_scope_node_id => first_node);
  original := (result->>'rbac_user_role_assignment_id')::uuid;
  exact := at_first || jsonb_build_object('assignment_id',original);
  replay := api.grant_user_role_v1(by_key || at_first || '{"reason":"retry"}');
  RETURN NEXT ok(api.rbac_grant_role_v1(by_id || at_first || jsonb_build_object('effective_to',window_end))
    @> jsonb_build_object('action','noop','rbac_user_role_assignment_id',original,'scope_node_id',first_node),
    'an identical bounded grant by ID is stable');
  RESET ROLE;
  RETURN NEXT pg_temp.receipt(result,original,first_node,'granted','rbac_grant_role_v1',
    'access_policy.rbac_grant_role','rbac_user_role_assignment.granted','initial');
  RETURN NEXT pg_temp.receipt(replay,original,first_node,'noop','grant_user_role_v1',
    'users.grant_role','users.role_noop','retry');
  RETURN NEXT ok((SELECT assigned_by_user_id = admin_id AND effective_from = now() AND effective_to = window_end
      AND user_id = target AND role_id = role_id_1 AND metadata->>'grant_reason' = 'initial'
    FROM public.rbac_user_role_assignments WHERE id = original), 'replay preserves the original end and attribution');

  PERFORM pg_temp.act(target);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_permission_v1('shipments.read',home,first_node)
    AND public.user_has_scoped_role_v1('acc02_dispatch',first_node)
    AND public.is_in_scope_v1(sibling) AND NOT public.user_has_permission_v1('shipments.read',home,sibling)
    AND NOT public.user_has_permission_v1('shipments.read',home), 'API grant is useful only at the requested node');
  RESET ROLE;
  PERFORM pg_temp.act(admin_id);
  SELECT count(*) INTO before_decisions FROM public.decision_log WHERE resource_id = original;
  SELECT count(*) INTO before_events FROM public.domain_events WHERE resource_id = original;
  SET LOCAL ROLE authenticated;
  FOR item IN SELECT * FROM (VALUES
    ('rbac_grant_role_v1',by_id),('rbac_revoke_role_v1',by_id),
    ('grant_user_role_v1',by_key),('revoke_user_role_v1',by_key)) calls(rpc,args)
  LOOP
    FOREACH bad IN ARRAY ARRAY[at_sibling,'{}'::jsonb,'{"scope_node_id":null}'::jsonb] LOOP
      RETURN NEXT throws_ok(format('SELECT api.%I(%L::jsonb)',item.rpc,item.args || bad),
        '42501',CASE WHEN item.rpc LIKE '%revoke%' THEN 'role assignment belongs to another scope' END,
        item.rpc || ' cannot silently change a node assignment: ' || bad::text);
    END LOOP;
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact - 'scope_node_id'),
    '42501',NULL,'assignment-only revoke cannot omit a node scope');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact || at_sibling),
    '42501','role assignment belongs to another scope','a visible sibling still gives an explicit conflict');
  RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',by_key || exact || at_sibling),
    '42501','role assignment belongs to another scope','visible key conflict retains its reason');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact || jsonb_build_object('scope_node_id',hidden)),
    '23503','role assignment not found','an inaccessible requested scope cannot probe even a visible ID');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact || jsonb_build_object('user_id',admin_id)),
    '23503',NULL,'assignment does not override an explicit user');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact || jsonb_build_object('role_id',role_id_2)),
    '23503',NULL,'assignment does not override an explicit role');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact || jsonb_build_object('organization_id',away)),
    '23503',NULL,'assignment does not override an explicit organization');
  RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',exact || by_key || '{"role_key":"acc02_other"}'),
    '23503',NULL,'key revoke checks the role key against the assignment');
  RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',exact || by_key || jsonb_build_object('assignment_id',gen_random_uuid())),
    '23503',NULL,'key revoke does not fall back from a missing assignment');
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first ||
    jsonb_build_object('effective_to',window_end+interval '1 hour')), '23505',NULL,'replay cannot retime a live grant');
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first || '{"effective_to":null}'),
    '23505',NULL,'explicit null cannot turn a bounded role into an open-ended assignment');
  RESET ROLE;
  PERFORM pg_temp.act(peer);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact),
    '23503','role assignment not found','an administrator in another tenant cannot revoke by ID');
  RESET ROLE;
  PERFORM pg_temp.act(admin_id);
  UPDATE public.organization_memberships SET is_active = FALSE WHERE user_id = admin_id AND organization_id = home;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',by_key || exact),
    '23503','role assignment not found','a lapsed administrator cannot identify a matching node grant');
  RESET ROLE;
  UPDATE public.organization_memberships SET is_active = TRUE WHERE user_id = admin_id AND organization_id = home;
  UPDATE public.hierarchy_edges SET is_active = FALSE WHERE parent_node_id = first_node AND child_node_id = admin_node;
  SET LOCAL ROLE authenticated;
  -- Only sibling remains reachable. The occupied first node, an empty hidden
  -- node and a missing assignment must not be distinguishable by RPC errors.
  FOREACH probe_id IN ARRAY ARRAY[original,gen_random_uuid()] LOOP
    FOREACH bad IN ARRAY ARRAY['{}'::jsonb,at_sibling,at_first,jsonb_build_object('scope_node_id',hidden)] LOOP
      probe := bad || jsonb_build_object('assignment_id',probe_id);
      RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',probe),
        '23503','role assignment not found','ID-only lookup conceals hidden and missing IDs: ' || bad::text);
      RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',by_key || probe),
        '23503','role assignment not found','key lookup conceals hidden and missing IDs: ' || bad::text);
      IF bad ? 'scope_node_id' THEN
        RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L,%L)',by_id || probe,bad->>'scope_node_id'),
          '23503','role assignment not found','named ID revoke conceals hidden and missing IDs');
        RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L,%L)',by_key || probe,bad->>'scope_node_id'),
          '23503','role assignment not found','named key revoke conceals hidden and missing IDs');
      END IF;
    END LOOP;
  END LOOP;
  FOR item IN SELECT * FROM (VALUES
    ('rbac_grant_role_v1',by_id),('rbac_revoke_role_v1',by_id),
    ('grant_user_role_v1',by_key),('revoke_user_role_v1',by_key)) calls(rpc,args)
  LOOP
    FOREACH probe IN ARRAY ARRAY[item.args, item.args || CASE WHEN item.args ? 'role_id'
      THEN jsonb_build_object('role_id',role_id_2) ELSE '{"role_key":"acc02_other"}'::jsonb END] LOOP
      FOREACH bad_node IN ARRAY ARRAY[first_node,hidden] LOOP
        RETURN NEXT throws_ok(format('SELECT api.%I(%L,%L)',item.rpc,
          probe || jsonb_build_object('scope_node_id',bad_node),bad_node),
          '42501','role scope is unavailable',item.rpc || ' denies hidden nodes equally for occupied and free slots');
      END LOOP;
      IF item.rpc IN ('rbac_grant_role_v1','grant_user_role_v1') THEN
        IF probe = item.args THEN
          RETURN NEXT throws_ok(format('SELECT api.%I(%L,%L)',item.rpc,probe || at_sibling,sibling),
            '42501','role assignment belongs to another scope',item.rpc || ' cannot replace a hidden grant');
        END IF;
        CONTINUE;
      END IF;
      FOREACH bad IN ARRAY ARRAY['{}'::jsonb,at_sibling] LOOP
        EXECUTE format('SELECT api.%I($1%s)',item.rpc,CASE WHEN bad = at_sibling THEN ', $2' ELSE '' END)
          INTO result USING probe || bad, sibling;
        RESET ROLE;
        expected := probe || jsonb_build_object('role_id', CASE WHEN probe = item.args THEN role_id_1 ELSE role_id_2 END,
          'scope_node_id',bad->'scope_node_id','idempotent_no_op',true);
        RETURN NEXT ok(result - 'correlation_id' - 'settings_resolution_id' = expected ||
          '{"ok":true,"action":"noop","rbac_user_role_assignment_id":null}'::jsonb AND EXISTS (
          SELECT FROM public.decision_log d JOIN public.domain_events e ON e.correlation_id = d.correlation_id
           WHERE d.id = (result->>'settings_resolution_id')::uuid AND d.correlation_id = (result->>'correlation_id')::uuid
             AND d.organization_id = home AND e.organization_id = home AND d.decision_point = item.rpc
             AND d.decision_category = CASE WHEN probe ? 'role_id' THEN 'access_policy.rbac_revoke_role' ELSE 'users.revoke_role' END
             AND e.event_type = CASE WHEN probe ? 'role_id' THEN 'rbac_user_role_assignment.noop' ELSE 'users.role_noop' END
             AND d.decision_outcome = 'noop' AND d.resource_type = 'user' AND e.resource_type = 'user'
             AND d.resource_id = target AND e.resource_id = target AND d.decision_inputs = expected AND e.payload = expected
        ), item.rpc || ' returns and audits only the requested tuple for hidden and empty slots: ' || bad::text);
        SET LOCAL ROLE authenticated;
      END LOOP;
    END LOOP;
  END LOOP;
  RESET ROLE;
  RETURN NEXT ok((SELECT revoked_at IS NULL AND scope_node_id = first_node AND effective_to = window_end
    FROM public.rbac_user_role_assignments WHERE id = original), 'tuple no-ops preserve the hidden assignment and window');
  UPDATE public.hierarchy_edges SET is_active = TRUE WHERE parent_node_id = first_node AND child_node_id = admin_node;
  UPDATE public.organizations SET billing_status = 'suspended' WHERE id = home;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first),
    '42501',NULL,'tenant suspension blocks even a matching replay');
  RESET ROLE;
  UPDATE public.organizations SET billing_status = 'active' WHERE id = home;

  -- Move the API-created window across transaction time without sleeping.
  UPDATE public.rbac_user_role_assignments SET effective_from = now()+interval '1 microsecond' WHERE id = original;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first),
    '23505',NULL,'a future assignment is not a live ID grant');
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first),
    '23505',NULL,'a future assignment is not a live key grant');
  RESET ROLE;
  UPDATE public.rbac_user_role_assignments SET effective_from = now()-interval '1 hour',effective_to = now() WHERE id = original;
  PERFORM pg_temp.act(target);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(NOT public.user_has_permission_v1('shipments.read',home,first_node),
    'permission ends at effective_to before a sweep');
  RESET ROLE;
  PERFORM pg_temp.act(admin_id);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_sibling),
    '42501',NULL,'a sibling cannot sweep an expired assignment to claim its slot');
  RESET ROLE;
  RETURN NEXT ok((SELECT count(*) = before_decisions FROM public.decision_log WHERE resource_id = original)
    AND (SELECT count(*) = before_events FROM public.domain_events WHERE resource_id = original)
    AND (SELECT revoked_at IS NULL AND scope_node_id = first_node AND metadata->>'grant_reason' = 'initial'
      FROM public.rbac_user_role_assignments WHERE id = original),
    'all rejected changes preserve the occupied slot and audit counts');

  SET LOCAL ROLE authenticated;
  result := api.grant_user_role_v1(p_args => by_key || at_first || jsonb_build_object('reason','renew','effective_to',window_end),
    p_scope_node_id => first_node);
  renewed := (result->>'rbac_user_role_assignment_id')::uuid;
  RESET ROLE;
  RETURN NEXT pg_temp.receipt(result,renewed,first_node,'granted','grant_user_role_v1',
    'users.grant_role','users.role_granted','renew');
  RETURN NEXT ok(renewed <> original
    AND (SELECT revoked_at = now() AND effective_to = now() AND metadata->>'revocation_reason' = 'effective_window_expired'
         FROM public.rbac_user_role_assignments WHERE id = original)
    AND (SELECT effective_from = now() AND effective_to = window_end AND metadata->>'grant_reason' = 'renew'
         FROM public.rbac_user_role_assignments WHERE id = renewed), 'renewal retires history and starts a fresh window');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d JOIN public.domain_events e
    ON d.correlation_id = e.correlation_id AND d.resource_id = e.resource_id AND d.organization_id = e.organization_id
    WHERE d.resource_id = original AND d.organization_id = home AND d.decision_outcome = 'revoked'
      AND d.decision_category = 'access_policy.rbac_revoke_role' AND d.decision_point = 'expire_rbac_user_role_assignments_v1'
      AND e.event_type = 'rbac_user_role_assignment.expired' AND e.payload = d.decision_inputs
      AND e.payload @> jsonb_build_object('scope_node_id',first_node,'reason','effective_window_expired',
        'user_id',target,'role_id',role_id_1,'expired_at',now())),1::bigint,'expiry has one exact scoped decision/event pair');

  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.revoke_user_role_v1(%L)',by_key || exact),
    '42501',NULL,'the retired ID cannot revoke the replacement in the same scope');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact),
    '42501','role assignment no longer matches','a stale visible ID cannot claim success on the replacement');
  result := api.revoke_user_role_v1(p_args => by_key || at_first || jsonb_build_object('assignment_id',renewed,'reason','finish'),
    p_scope_node_id => first_node);
  replay := api.rbac_revoke_role_v1(at_first || jsonb_build_object('assignment_id',renewed,'reason','repeat'));
  RESET ROLE;
  RETURN NEXT pg_temp.receipt(result,renewed,first_node,'revoked','revoke_user_role_v1',
    'users.revoke_role','users.role_revoked','finish');
  RETURN NEXT pg_temp.receipt(replay,renewed,first_node,'noop','rbac_revoke_role_v1',
    'access_policy.rbac_revoke_role','rbac_user_role_assignment.noop','repeat');
  RETURN NEXT ok((SELECT revoked_by_user_id = admin_id AND revoked_at = now() AND metadata->>'revoke_reason' = 'finish'
    FROM public.rbac_user_role_assignments WHERE id = renewed),'repeated revoke preserves attribution and original reason');

  SET LOCAL ROLE authenticated;
  result := api.grant_user_role_v1(by_key || at_sibling || '{"reason":"move"}');
  moved := (result->>'rbac_user_role_assignment_id')::uuid;
  RETURN NEXT ok(moved NOT IN (original,renewed) AND result @> at_sibling AND result->>'action' = 'granted',
    'after explicit revocation a fresh assignment may occupy the sibling');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',by_id || at_first),
    '42501',NULL,'an old tuple cannot revoke the sibling');
  RESET ROLE;
  UPDATE public.hierarchy_edges SET is_active = FALSE WHERE parent_node_id = sibling AND child_node_id = admin_node;
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact),
    '23503','role assignment not found','a retired ID cannot expose a hidden replacement');
  RESET ROLE;
  UPDATE public.hierarchy_edges SET is_active = TRUE WHERE parent_node_id = sibling AND child_node_id = admin_node;
  PERFORM pg_temp.act(target);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_permission_v1('shipments.read',home,sibling)
    AND NOT public.user_has_permission_v1('shipments.read',home,first_node)
    AND NOT public.user_has_permission_v1('shipments.read',home),'the role moved without widening access');
  RESET ROLE;
  PERFORM pg_temp.act(admin_id);
  SET LOCAL ROLE authenticated;
  result := api.rbac_revoke_role_v1(p_args => at_sibling || jsonb_build_object('assignment_id',moved,'reason','remove'),
    p_scope_node_id => sibling);
  RESET ROLE;
  RETURN NEXT pg_temp.receipt(result,moved,sibling,'revoked','rbac_revoke_role_v1',
    'access_policy.rbac_revoke_role','rbac_user_role_assignment.revoked','remove');

  SET LOCAL ROLE authenticated;
  result := api.rbac_grant_role_v1(by_id || '{"scope_node_id":null,"reason":"tenant"}');
  tenant_id := (result->>'rbac_user_role_assignment_id')::uuid;
  replay := api.grant_user_role_v1(by_key);
  RETURN NEXT ok(replay @> jsonb_build_object('action','noop','scope_node_id',NULL,'rbac_user_role_assignment_id',tenant_id),
    'omitted scope reuses only the healthy unscoped assignment');
  RETURN NEXT throws_ok(format('SELECT api.grant_user_role_v1(%L)',by_key || at_first),
    '42501',NULL,'a tenant assignment never satisfies a node grant');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',by_id || at_first),
    '42501',NULL,'a scoped tuple cannot revoke a tenant assignment');
  RESET ROLE;
  RETURN NEXT pg_temp.receipt(result,tenant_id,NULL,'granted','rbac_grant_role_v1',
    'access_policy.rbac_grant_role','rbac_user_role_assignment.granted','tenant');
  UPDATE public.rbac_user_role_assignments SET effective_from = now()-interval '1 hour',effective_to = now() WHERE id = tenant_id;
  SET LOCAL ROLE authenticated;
  result := api.rbac_grant_role_v1(by_id);
  replay := api.rbac_revoke_role_v1(by_id || '{"scope_node_id":null}');
  RETURN NEXT ok(result @> '{"action":"granted","scope_node_id":null}' AND result->>'rbac_user_role_assignment_id' <> tenant_id::text
    AND replay @> '{"action":"revoked","scope_node_id":null}'
    AND replay->>'rbac_user_role_assignment_id' = result->>'rbac_user_role_assignment_id',
    'tenant renewal gets a new ID and tuple revoke selects exactly that ID');
  RETURN NEXT ok(api.revoke_user_role_v1(by_key) @> '{"action":"noop","scope_node_id":null,"idempotent_no_op":true}',
    'missing unscoped tuple retains the idempotent key response');
  RESET ROLE;
  RETURN NEXT ok((SELECT revoked_at = now() FROM public.rbac_user_role_assignments WHERE id = tenant_id)
    AND NOT EXISTS (SELECT FROM public.rbac_user_role_assignments WHERE user_id = target AND role_id = role_id_1 AND revoked_at IS NULL)
    AND (SELECT count(*) = 1 FROM public.domain_events WHERE resource_id = tenant_id
      AND event_type = 'rbac_user_role_assignment.expired' AND payload @> '{"scope_node_id":null}'),
    'tenant expiry keeps its audit and no replacement remains active');

  DELETE FROM public.organization_memberships WHERE organization_id = home AND user_id = admin_id;
  SET LOCAL ROLE authenticated;
  result := api.rbac_grant_role_v1(by_id);
  tenant_id := (result->>'rbac_user_role_assignment_id')::uuid;
  RETURN NEXT throws_ok(format('SELECT api.rbac_grant_role_v1(%L)',by_id || at_first),
    '42501','rbac_grant_role_v1 requires an unscoped assignment','legacy grants remain tenant-only');
  RETURN NEXT throws_ok(format('SELECT api.rbac_revoke_role_v1(%L)',exact - 'scope_node_id'),
    '23503','role assignment not found','legacy unscoped access cannot probe a retired node ID');
  probe := jsonb_build_object('assignment_id',tenant_id);
  RETURN NEXT ok(api.rbac_revoke_role_v1(probe) @> jsonb_build_object('action','revoked',
    'scope_node_id',NULL,'rbac_user_role_assignment_id',tenant_id), 'legacy home admin can revoke an unscoped ID');
  RETURN NEXT ok(api.rbac_revoke_role_v1(probe) @> jsonb_build_object('action','noop',
    'scope_node_id',NULL,'rbac_user_role_assignment_id',tenant_id), 'legacy unscoped ID retry is stable');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.scoped_writes();
SELECT * FROM finish();
ROLLBACK;
