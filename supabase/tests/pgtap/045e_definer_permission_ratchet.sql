BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

-- This source check recognizes direct calls in prosrc. It skips line
-- comments, non-nested block comments and single-quoted strings, including E
-- strings. It does not parse dollar-quoted strings, nested comments or parsed
-- SQL bodies. It cannot verify call resolution, control flow or scope arguments.

SELECT plan(3);

CREATE TEMP TABLE definer_permission_helpers (
  helper_name text PRIMARY KEY,
  reason text NOT NULL CHECK (btrim(reason) <> '')
);

INSERT INTO pg_temp.definer_permission_helpers (helper_name, reason) VALUES
  ('assert_feature_flags_write_v1',
   'Raises unless the caller is platform staff with feature_flags.write (20261225114700_feature_flag_rollout_v1.sql).'),
  ('assert_capability_v1',
   'Evaluates the caller capability and raises on denial (202604161915_onboarding_readiness_plugin_baseline_v1.sql:602).'),
  ('fieldops_hub_pickup_branches_v1',
   'Returns only branches where one active role gives the user both the hub pickup permission and a membership (20261225108000_fieldops_hub_pickup_handoff_v1.sql:128).'),
  ('fieldops_hub_pickup_manual_send_v1',
   'Raises unless the caller holds the hub pickup release or recovery permission at the branch (20261225108200_fieldops_hub_pickup_lock_recovery_v1.sql:108).'),
  ('fieldops_hub_pickup_retry_v1',
   'Runs only the guarded manual send (20261225108200_fieldops_hub_pickup_lock_recovery_v1.sql:183).'),
  ('assert_account_manager_v1',
   'Raises unless the caller manages users in the target''s organization, and lets only platform users act on platform users (20261226155000_session_revocation_takes_effect_v1.sql:135).'),
  ('assert_platform_staff_v1',
   'Requires platform scope and the capability, and raises on denial (20261226150000_tenant_lifecycle_and_support_access_v1.sql).'),
  ('assert_own_tenant_v1',
   'Requires a tenant user with the capability outside a support session, and raises on denial (20261226150000_tenant_lifecycle_and_support_access_v1.sql).'),
  ('user_has_permission_v1',
   'Checks the caller''s permission through effective RBAC assignments (202601300030_rbac_foundation_v1.sql:305).'),
  ('user_has_capability_v1',
   'Evaluates the caller capability and scope against policy (202601022113_access_control_policy_core.sql:686).'),
  ('user_has_resource_capability_v1',
   'Evaluates the caller capability mapped to a resource and action (202601022113_access_control_policy_core.sql:745).'),
  ('fieldops_outbox_device_eligible_v1',
   'Requires tenant scope, the caller''s own active device and an active driver or rider role (20261225107900_fieldops_dead_outbox_entry_record_v1.sql:53).'),
  ('route_run_actor_can_read_v1',
   'Requires tenant scope in the route''s organization and routes.write, or routes.read as the assigned driver (202607140300_route_run_assignment_lifecycle_foundation_v1.sql).'),
  ('organization_profile_assert_writer_v1',
   'Requires organization write permission and scope (20261020130001_organization_profile_branding_v1.sql:15).'),
  ('fieldops_loader_scope_v1',
   'Requires an active loader with tasks.read, tasks.complete and route_execution_manifest.load at a warehouse, and raises on denial (20261225081000_fieldops_hub_loader_v1.sql).'),
  ('fieldops_receiving_source_v1',
   'Runs fieldops_loader_scope_v1 and returns only a trip or transfer to one of the loader''s warehouses (20261226191400_fieldops_piece_receiving_v1.sql).'),
  ('pass_fieldops_pre_shift_gate_v1',
   'Requires tenant scope, tasks.complete, routes.read and the caller''s own shift, and raises on denial (20261217102914_fieldops_preshift_departure_write_access_v1.sql).'),
  ('shipment_change_request_target_v1',
   'Requires client or sender scope, shipments.read and customer_shipment_changes.request, and returns only the caller''s own shipment (20261226190320_shipment_change_request_cancel_return_v1.sql).'),
  ('client_money_scope_v1',
   'Requires client or sender scope and the named read capability, returns only the caller''s own client or sender, and raises on denial (20261226190310_portal_client_money_v1.sql).'),
  ('portal_pickup_scope_v1',
   'Requires client or sender scope and pickups.request, returns only the caller''s own client and sender, and raises on denial (20261226190330_portal_pickup_requests_v1.sql).'),
  ('token_rotation_assert_v1',
   'Requires tenant scope in the organization of the stored row and the named token change capability, and raises on denial (20261226190610_token_rotation_requests_v1.sql).'),
  ('client_api_keys_client_v1',
   'Requires client_api_keys.manage on the caller''s own client, or the named api_gateway capability in the caller''s tenant, and raises on denial (20261226191000_client_api_keys_v1.sql).'),
  ('client_team_actor_v1',
   'Requires an active client user with client_team.manage on the caller''s own client, and raises on denial (20261226190400_client_team_v1.sql).'),
  ('client_team_writer_v1',
   'Runs client_team_actor_v1 before and after it takes the lock of the caller''s own client (20261226190400_client_team_v1.sql).'),
  ('client_updates_client_v1',
   'Requires client_updates.manage on the caller''s own client, or clients.read or clients.write in the caller''s tenant, and raises on denial (20261226190420_client_updates_self_service_v1.sql).'),
  ('ui_get_manual_task_options_v1',
   'Requires tasks.write in the caller''s own tenant, and raises on denial (20261226190100_console_manual_tasks_v1.sql).'),
  ('ui_lock_request_v1',
   'Requires requests.write and a request of the caller''s tenant or platform scope, and raises on denial (20261226190210_console_background_work_retries_v1.sql).'),
  ('audit_reader_org_v1',
   'Requires audit_log.read, a tenant or platform user and, for tenants, their own organization; raises on denial (20261225120300_audit_events_v1.sql).'),
  ('scan_event_write_scope_v1',
   'Requires tenant or platform scope, and for route loads a route, dispatch or warehouse permission (20261225107800_route_load_scan_planned_only_v1.sql:10).');

CREATE TEMP TABLE definer_permission_no_check (
  signature regprocedure PRIMARY KEY,
  reason text NOT NULL CHECK (btrim(reason) <> '')
);

INSERT INTO pg_temp.definer_permission_no_check (signature, reason) VALUES
  ('public.organization_membership_can_manage_v1(uuid)',
   'Returns only whether the caller is platform staff or has an active administrative membership in the supplied organization.'),
  ('public.is_in_scope_v1(uuid,uuid)',
   'Rejects subject substitution by non-platform callers and tests only their own path to the supplied node.'),
  ('public.support_message_is_customer_facing_v1(text,text)',
   'RLS helper derives the caller organization from the authenticated session and reads only customer-facing lookup metadata; no organization ID is accepted from the caller.'),
  ('api.check_my_plan_entitlement_v1(text)',
   'Says only whether the plan of the caller''s own organization allows one entitlement.'),
  ('public.current_user_org_id()',
   'Reads only the organization of the caller identified by authenticated claims.'),
  ('public.current_user_scope_type()',
   'Reads the scope type from the active caller''s own user row.'),
  ('public.current_user_scope_id()',
   'Reads the scope or organization ID from the active caller''s own user row.'),
  ('public.current_user_reads_all_artifacts_v1()',
   'Tells only whether the caller''s own user row has a role and scope that read every file record of its organization.'),
  ('public.current_user_role_key()',
   'Reads the role key from the caller''s own user row.'),
  ('public.current_user_client_id()',
   'Looks up only the client ID bound to the caller''s own client or sender scope.'),
  ('public.current_user_sender_id()',
   'Reads the caller''s own scope ID only if the caller has sender scope.'),
  ('api.my_feature_flags_v1()',
   'Resolves only the flags of the caller''s own organization and scope from authenticated claims.'),
  ('api.mark_releases_seen_v1()',
   'Writes only the caller''s own release view row.'),
  ('api.mark_all_notifications_read_v1()',
   'Writes only the caller''s own organization read watermark after requiring an authenticated caller.'),
  ('api.mark_notification_read_v1(text)',
   'Writes only the caller''s own organization and notification read row after requiring an authenticated caller.'),
  ('public.auth_get_active_role_v1()',
   'Reads active and assigned roles keyed by the caller''s own user ID.'),
  ('public.ui_delete_view_v1(uuid)',
   'Deletes only a list view the caller made, matched on auth.uid().'),
  ('public.ui_set_default_view_v1(text,uuid)',
   'Writes only the caller''s own default, and only for a view the caller can see.'),
  ('public.my_account_v1()',
   'Reads only the row of the active caller, matched on auth.uid().'),
  ('public.my_account_update_v1(jsonb)',
   'Writes only the row of the active caller, matched on auth.uid().'),
  ('public.my_account_phone_code_send_v1(jsonb)',
   'Sends only to the saved number of the active caller, matched on auth.uid().'),
  ('public.my_account_phone_code_confirm_v1(jsonb)',
   'Confirms only the number of the active caller, matched on auth.uid().'),
  ('public.my_timezone_v1()',
   'Reads only the row of the active caller, matched on auth.uid().'),
  ('public.my_timezone_set_v1(text)',
   'Writes only the row of the active caller, matched on auth.uid().'),
  ('public.workflow_run_paused_v1(uuid)',
   'Answers only for runs of the caller''s own organization, or any run for platform staff.'),
  ('public.resolve_fieldops_profile_v1(text,jsonb)',
   'Reads the name and badge of the caller identified by auth.uid(), ignoring caller-supplied IDs.'),
  ('public.clear_user_device_push_token_v1(uuid,text)',
   'Clears push_token only on the caller''s own device row (matched on auth.uid()) or an exact (device_id, push_token) pair held by a shared device.'),
  ('public.rbac_assignment_visible_v1(uuid,uuid)',
   'RLS checks only the current tenant caller against active membership and the requested scope.'),
  ('public.rbac_branch_visible_v1(uuid,boolean)',
   'RLS checks only whether the requesting user is in scope for the branch.'),
  ('public.user_has_scoped_permission_v1(text,uuid,uuid)',
   'Resolves a permission only after requiring active membership, same-tenant scope reachability, and an effective scoped RBAC assignment.'),
  ('public.user_has_scoped_role_v1(text,uuid,uuid)',
   'Resolves a role key only after requiring an authorized hierarchy scope and an effective same-tenant assignment.'),
  ('public.user_has_permission_v1(text,uuid,uuid)',
   'Delegates the explicit scoped permission contract to user_has_scoped_permission_v1 with the requested organization boundary.');

-- Match the effective EXECUTE scope in 045a. Files run in separate
-- transactions, and the Node pg runner reads each file as plain SQL.
CREATE TEMP VIEW definer_permission_count AS
SELECT count(*) AS observed
FROM pg_proc AS p
JOIN pg_namespace AS n ON n.oid = p.pronamespace
WHERE p.prosecdef
  AND p.prokind <> 'p'
  AND n.nspname IN ('public', 'api')
  AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1 FROM pg_depend AS d
    WHERE d.objid = p.oid
      AND d.classid = 'pg_proc'::regclass
      AND d.refclassid = 'pg_extension'::regclass
      AND d.deptype = 'e'
  )
  -- Issue #617 tracks retirement of this exact OTP verifier overload.
  AND p.oid IS DISTINCT FROM to_regprocedure('public.verify_fieldops_otp_v1(text,text)')::oid
  AND NOT EXISTS (
    SELECT 1 FROM pg_temp.definer_permission_no_check AS reviewed
    WHERE reviewed.signature::oid = p.oid
  )
  AND NOT EXISTS (
    SELECT 1
    FROM regexp_matches(
      -- Mask trivia in one pass so comment markers inside strings stay inside them.
      regexp_replace(p.prosrc,
        $skip$("(?:""|[^"])*")|--[^\r\n]*|/\*(?:[^*]|\*+[^*/])*\*+/|[eE]'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'$skip$,
        $replacement$\1 $replacement$, 'g'),
      $call$(?<![[:alnum:]_$".])((?:(?:"(?:""|[^"])+"|[[:alpha:]_][[:alnum:]_$]*)[[:space:]]*\.[[:space:]]*)*(?:"(?:""|[^"])+"|[[:alpha:]_][[:alnum:]_$]*))[[:space:]]*\($call$,
      'g'
    ) AS call(parts)
    JOIN pg_temp.definer_permission_helpers AS helper
      ON parse_ident(call.parts[1]) IN (ARRAY[helper.helper_name], ARRAY['public', helper.helper_name], ARRAY['request_guard', helper.helper_name])
  );

CREATE TEMP TABLE definer_permission_before_fixture AS
SELECT observed FROM pg_temp.definer_permission_count;

-- Current main contains 647 authenticated SECURITY DEFINER functions that still
-- need a permission check before revoking client execute on 48 internal write helpers.
WITH expected(baseline) AS (VALUES (599))
SELECT ok(
  observed = baseline,
  CASE
    WHEN observed > baseline THEN format(
      'authenticated SECURITY DEFINER functions without a permission check: %s, baseline %s',
      observed, baseline
    )
    WHEN observed < baseline THEN format('lower the baseline to %s', observed)
    ELSE format('authenticated SECURITY DEFINER permission-check count matches baseline %s', baseline)
  END
)
FROM pg_temp.definer_permission_before_fixture CROSS JOIN expected;

CREATE FUNCTION public.definer_permission_ratchet_fixture_v1()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fixture$
BEGIN
  -- public.assert_capability_v1('system.write');
  /* PERFORM public.assert_capability_v1('system.write'); */
  PERFORM 'public.assert_capability_v1(''system.write'')';
  RETURN 1;
END;
$fixture$;

REVOKE EXECUTE ON FUNCTION public.definer_permission_ratchet_fixture_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.definer_permission_ratchet_fixture_v1() TO authenticated;

SELECT is(
  (SELECT observed FROM pg_temp.definer_permission_count),
  (SELECT observed + 1 FROM pg_temp.definer_permission_before_fixture),
  'A definer with helper names only in comments and strings increases the count by one'
);

CREATE OR REPLACE FUNCTION public.definer_permission_ratchet_fixture_v1()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fixture$
BEGIN
  PERFORM "public"."assert_capability_v1"('system.write');
  RETURN 1;
END;
$fixture$;

SELECT is(
  (SELECT observed FROM pg_temp.definer_permission_count),
  (SELECT observed FROM pg_temp.definer_permission_before_fixture),
  'Adding a permission helper to the fixture removes it from the detector count'
);

SELECT * FROM finish();
ROLLBACK;
