BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, 'hub_pickup.recover', 'Recover locked hub pickups',
  'Confirm recipient identity and issue a fresh code for a locked pickup at an assigned hub.',
  'active', '{"resource":"hub_pickup","action":"recover"}'::jsonb
FROM public.lookup_definitions ld
WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_templates (key, name, description, metadata)
VALUES ('supervisor', 'Supervisor', 'FieldOps supervisor approvals', '{"mobile_v2_role":"supervisor"}'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT t.id, p.id, '{"seed":true}'::jsonb
FROM public.rbac_role_templates t
JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
JOIN public.lookup_values p ON p.lookup_definition_id = d.id
WHERE (t.key = 'supervisor' AND p.value IN ('hub_pickup.read', 'hub_pickup.recover'))
  OR (t.key = 'super_admin' AND p.value = 'hub_pickup.recover')
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id, metadata)
SELECT r.organization_id, r.id, tp.permission_id, tp.metadata
FROM public.rbac_roles r
JOIN public.rbac_role_templates t ON t.key = r.key
JOIN public.rbac_role_template_permissions tp ON tp.role_template_id = t.id
JOIN public.lookup_values p ON p.id = tp.permission_id
WHERE t.key = 'supervisor' AND r.is_active AND p.value IN ('hub_pickup.read', 'hub_pickup.recover')
ON CONFLICT ON CONSTRAINT rbac_role_permissions_unique DO NOTHING;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_intake_issue_v1(p_shipment uuid, p_client uuid, p_branch uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_code_issue_v1(h, oc.status, statement_timestamp())
  FROM public.fieldops_hub_pickups h
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  LEFT JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
  WHERE (h.shipment_id, h.client_id, h.branch_id) = (p_shipment, p_client, p_branch)
    AND h.organization_id = public.current_user_org_id()
    AND public.current_user_scope_type() = 'tenant'
    AND public.user_has_resource_capability_v1('shipments', 'read')
    AND h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_intake_issue_v1(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_intake_issue_v1(uuid, uuid, uuid)
  TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_hub_pickup_v1(
  p_active_role text DEFAULT 'supervisor', p_context jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_result jsonb;
  v_offset integer := CASE WHEN p_context->>'offset' ~ '^[0-9]{1,7}$' THEN (p_context->>'offset')::integer ELSE 0 END;
  v_limit integer := CASE WHEN p_context->>'limit' ~ '^[1-9][0-9]{0,2}$'
    THEN LEAST((p_context->>'limit')::integer, 100) ELSE 100 END;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_hub_pickup_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(items.item ORDER BY items.created_at, items.id), '[]'::jsonb) INTO v_result
  FROM (
    SELECT h.id, h.created_at,
      jsonb_build_object('id', h.id, 'customer', COALESCE(r.name, s.tracking_number),
        'phone', public.public_tracking_mask_phone_v1(r.phone_number, 4), 'parcels', s.box_count,
        'codSar', COALESCE(s.cod_amount, 0), 'codCurrency', s.cod_currency,
        'hasReleasePermission', release_branch.id IS NOT NULL,
        'canRelease', COALESCE(release_branch.id IS NOT NULL AND code.issue IS NULL AND oc.status = 'completed'
          AND h.recipient_id = r.id, false),
        'codeIssue', code.issue,
        'canRetryCode', release_branch.id IS NOT NULL AND code.issue IS DISTINCT FROM 'code_locked'
          AND (oc.id IS NULL OR oc.status = 'permanently_failed'),
        'codeReissueDispatchId', CASE WHEN release_branch.id IS NOT NULL AND
          public.fieldops_hub_pickup_can_reissue_v1(code.issue, oc.status) THEN oc.id END,
        'codeRecoveryChallengeId', CASE WHEN recovery_branch.id IS NOT NULL AND code.issue = 'code_locked'
          THEN h.challenge_id END,
        'codePending', COALESCE(code.issue IS NULL AND oc.status <> 'completed', false),
        'heldDays', GREATEST(0, EXTRACT(day FROM statement_timestamp() - h.created_at)::integer),
        'priority', 'normal') AS item
    FROM public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', auth.uid()) AS branch(id)
    JOIN public.fieldops_hub_pickups h ON h.organization_id = v_org AND h.branch_id = branch.id
    JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
    LEFT JOIN public.recipients r ON (r.id, r.organization_id, r.client_id) = (s.recipient_id, s.organization_id, s.client_id)
    LEFT JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS release_branch(id)
      ON release_branch.id = h.branch_id
    LEFT JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.recover', auth.uid()) AS recovery_branch(id)
      ON recovery_branch.id = h.branch_id
    LEFT JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
    CROSS JOIN LATERAL (
      SELECT public.fieldops_hub_pickup_code_issue_v1(h, oc.status, statement_timestamp()) AS issue
    ) code
    WHERE h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id)
    ORDER BY h.created_at, h.id LIMIT v_limit OFFSET v_offset
  ) items;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_manual_send_v1(p_queue_id uuid, p_reference_id uuid, p_action text)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_permission text := CASE WHEN p_action = 'recover' THEN 'hub_pickup.recover'
    WHEN p_action IN ('retry', 'reissue') THEN 'hub_pickup.release' END;
  v_shipment public.shipments%ROWTYPE;
  v_item public.fieldops_hub_pickups%ROWTYPE;
  v_status text;
  v_reason text;
  v_queued boolean;
  v_new_dispatch_id uuid;
  v_settings_version_id uuid;
BEGIN
  SELECT s.* INTO v_shipment FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, v_permission, auth.uid()) AS branch(id) ON branch.id = h.branch_id
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION '%', CASE WHEN p_action = 'recover' THEN 'hub_pickup_recovery_denied'
      ELSE 'hub_pickup_retry_denied' END USING ERRCODE = '42501';
  END IF;

  SELECT h.* INTO v_item FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, v_permission, auth.uid()) AS branch(id) ON branch.id = h.branch_id
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF h;
  IF NOT FOUND OR v_item.released_at IS NOT NULL OR NOT public.fieldops_hub_pickup_ready_v1(v_shipment, v_item.branch_id) THEN
    RETURN false;
  END IF;

  SELECT status INTO v_status FROM public.outbound_calls WHERE id = v_item.outbound_call_id;
  v_reason := public.fieldops_hub_pickup_code_issue_v1(v_item, v_status, clock_timestamp());
  IF p_action = 'recover' THEN
    IF v_reason IS DISTINCT FROM 'code_locked' OR p_reference_id IS NULL
      OR p_reference_id IS DISTINCT FROM v_item.challenge_id THEN
      RETURN false;
    END IF;
  ELSIF v_reason = 'code_locked' THEN
    RAISE EXCEPTION 'hub_pickup_code_locked' USING ERRCODE = 'PT409';
  ELSIF p_action = 'reissue' THEN
    IF p_reference_id IS NULL OR p_reference_id IS DISTINCT FROM v_item.outbound_call_id
      OR NOT public.fieldops_hub_pickup_can_reissue_v1(v_reason, v_status) THEN
      RETURN false;
    END IF;
  ELSIF v_status IS NOT NULL AND v_status <> 'permanently_failed' THEN
    RETURN false;
  END IF;

  v_queued := public.fieldops_hub_pickup_enqueue_v2(v_shipment, v_item.branch_id, v_item.intake_scan_id,
    p_issue_allowed := true, p_replace := true);
  -- Restore the original attempt budget only after a new challenge has been queued.
  IF p_action = 'recover' AND v_queued THEN
    UPDATE public.fieldops_hub_pickups SET attempts = 0 WHERE id = p_queue_id;
  END IF;
  SELECT outbound_call_id, settings_version_id INTO v_new_dispatch_id, v_settings_version_id
  FROM public.fieldops_hub_pickups WHERE id = p_queue_id;
  PERFORM public.log_decision(p_organization_id := v_org,
    p_decision_category := 'fieldops_hub_pickup_code_reissue', p_resource_type := 'hub_pickup',
    p_resource_id := p_queue_id, p_decision_point := CASE WHEN p_action = 'recover'
      THEN 'recover_locked_code' ELSE 'reissue_code' END,
    p_decision_outcome := CASE WHEN v_queued THEN 'queued' ELSE 'not_queued' END,
    p_performed_by_system := 'fieldops_mobile_v2', p_correlation_id := v_new_dispatch_id,
    p_decision_inputs := jsonb_build_object('actor_user_id', auth.uid(), 'branch_id', v_item.branch_id,
      'shipment_id', v_item.shipment_id, 'intake_scan_id', v_item.intake_scan_id,
      'previous_dispatch_id', v_item.outbound_call_id, 'dispatch_id', v_new_dispatch_id,
      'settings_version_id', v_settings_version_id, 'code_issue', v_reason),
    p_decision_reason := CASE WHEN p_action = 'recover' THEN 'recipient_identity_confirmed'
      ELSE COALESCE(v_reason, 'recipient_did_not_receive_code') END);
  RETURN v_queued;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_manual_send_v1(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_manual_send_v1(uuid, uuid, text) TO postgres;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_retry_v1(p_queue_id uuid, p_dispatch_id uuid, p_reissue boolean)
RETURNS boolean LANGUAGE sql SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_manual_send_v1(p_queue_id, p_dispatch_id,
    CASE WHEN p_reissue THEN 'reissue' ELSE 'retry' END);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_retry_v1(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_retry_v1(uuid, uuid, boolean) TO postgres;

CREATE OR REPLACE FUNCTION api.recover_fieldops_hub_pickup_code_v1(p_queue_id uuid, p_challenge_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_manual_send_v1(p_queue_id, p_challenge_id, 'recover');
$function$;
REVOKE ALL ON FUNCTION api.recover_fieldops_hub_pickup_code_v1(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.recover_fieldops_hub_pickup_code_v1(uuid, uuid) TO authenticated;

COMMIT;
