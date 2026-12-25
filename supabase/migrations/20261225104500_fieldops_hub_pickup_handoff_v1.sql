BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT ld.id, cap.key, cap.label, cap.description, cap.sort_order, FALSE, 'active'
FROM public.lookup_definitions ld
CROSS JOIN (VALUES
  ('hub_pickup.read', 'Read hub pickups', 'Read the pickup desk queue at assigned hubs.', 9482),
  ('hub_pickup.release', 'Release hub pickups', 'Verify and release pickups at assigned hubs.', 9483)
) AS cap(key, label, description, sort_order)
WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT r.id, p.id, '{"seed":true}'::jsonb
FROM public.rbac_role_templates r
JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
JOIN public.lookup_values p ON p.lookup_definition_id = d.id
WHERE r.key IN ('warehouse_operator', 'super_admin') AND p.value IN ('hub_pickup.read', 'hub_pickup.release')
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id, metadata)
SELECT r.organization_id, r.id, tp.permission_id, tp.metadata
FROM public.rbac_roles r
JOIN public.rbac_role_templates t ON t.key = r.key
JOIN public.rbac_role_template_permissions tp ON tp.role_template_id = t.id
JOIN public.lookup_values p ON p.id = tp.permission_id
WHERE t.key = 'warehouse_operator' AND p.value IN ('hub_pickup.read', 'hub_pickup.release')
ON CONFLICT ON CONSTRAINT rbac_role_permissions_unique DO NOTHING;

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting, safe_missing_behavior, allowed_scopes
) VALUES ('hub_pickup_verification_policy', 'Hub pickup verification and recipient message policy.',
  TRUE, TRUE, TRUE, 'return_null', '["global","tenant"]');

INSERT INTO public.schema_registry (category, version, schema, description, is_active)
VALUES ('hub_pickup_verification_policy', 1, '{
  "type":"object", "additionalProperties":false,
  "required":["ttl_seconds","attempt_limit","manual_send_window_seconds",
    "manual_sends_per_pickup","manual_sends_per_actor","message_en","message_ar"],
  "properties":{
    "ttl_seconds":{"type":"integer","minimum":60,"maximum":604800},
    "attempt_limit":{"type":"integer","minimum":1,"maximum":10},
    "manual_send_window_seconds":{"type":"integer","minimum":60,"maximum":86400},
    "manual_sends_per_pickup":{"type":"integer","minimum":1,"maximum":2147483647},
    "manual_sends_per_actor":{"type":"integer","minimum":1,"maximum":2147483647},
    "message_en":{"type":"string","maxLength":320,"pattern":"\\{\\{code\\}\\}"},
    "message_ar":{"type":"string","maxLength":320,"pattern":"\\{\\{code\\}\\}"}
  }
}', 'Expiry, attempt limit, and localized recipient message.', TRUE);

SELECT public.upsert_settings_value_v1('hub_pickup_verification_policy', 'global', NULL,
  jsonb_build_object('ttl_seconds', 86400, 'attempt_limit', 5,
    'manual_send_window_seconds', 3600, 'manual_sends_per_pickup', 3, 'manual_sends_per_actor', 10,
    'message_en', 'Your shipment is ready for pickup. Show this code at the desk: {{code}}',
    'message_ar', 'شحنتك جاهزة للاستلام. اعرض هذا الرمز عند مكتب الاستلام: {{code}}'),
  'migration:20261225104500_fieldops_hub_pickup_handoff_v1.sql', 1, 'Seed hub pickup verification and message policy');

-- Each database creates its own signing key with the first code it issues, so a migrated
-- database without pickups holds no secret.
CREATE FUNCTION public.fieldops_hub_pickup_key_v1()
RETURNS bytea LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_key text;
BEGIN
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
  IF v_key IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('fieldops_hub_pickup_key_v1', 0));
    IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'fieldops_hub_pickup_v1') THEN
      PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'fieldops_hub_pickup_v1');
    END IF;
    SELECT decrypted_secret INTO STRICT v_key FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
  END IF;
  RETURN decode(v_key, 'hex');
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_key_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_key_v1() TO postgres;

CREATE TABLE public.fieldops_hub_pickups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  recipient_id uuid REFERENCES public.recipients(id) ON DELETE SET NULL,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  intake_scan_id uuid NOT NULL UNIQUE,
  outbound_call_id uuid UNIQUE REFERENCES public.outbound_calls(id) ON DELETE SET NULL,
  issue_reason text,
  challenge_id uuid,
  verifier bytea,
  phone_binding bytea,
  settings_version_id uuid,
  expires_at timestamptz,
  attempt_limit smallint CHECK (attempt_limit BETWEEN 1 AND 10),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND attempt_limit),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  released_at timestamptz,
  released_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  release_key uuid,
  decision_log_id uuid,
  CHECK (issue_reason IS NOT NULL OR
    (challenge_id IS NOT NULL AND verifier IS NOT NULL AND phone_binding IS NOT NULL
      AND settings_version_id IS NOT NULL AND expires_at IS NOT NULL AND attempt_limit IS NOT NULL)),
  UNIQUE (shipment_id, client_id),
  FOREIGN KEY (shipment_id, client_id) REFERENCES public.shipments(id, client_id) ON DELETE CASCADE
);

CREATE INDEX fieldops_hub_pickups_pending_idx
  ON public.fieldops_hub_pickups (organization_id, branch_id, created_at, id) WHERE released_at IS NULL;
CREATE INDEX fieldops_hub_pickups_recipient_idx ON public.fieldops_hub_pickups (recipient_id);
CREATE INDEX fieldops_hub_pickups_branch_idx ON public.fieldops_hub_pickups (branch_id);
CREATE INDEX fieldops_hub_pickups_organization_idx ON public.fieldops_hub_pickups (organization_id);
CREATE INDEX fieldops_hub_pickups_actor_idx ON public.fieldops_hub_pickups (released_by);
CREATE UNIQUE INDEX fieldops_hub_pickups_release_request_idx
  ON public.fieldops_hub_pickups (organization_id, released_by, release_key) WHERE release_key IS NOT NULL;
ALTER TABLE public.fieldops_hub_pickups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_hub_pickups FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fieldops_hub_pickups TO postgres;
CREATE POLICY fieldops_hub_pickups_internal ON public.fieldops_hub_pickups
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'fieldops_hub_pickups', TRUE, FALSE, FALSE,
  'Private verification state. Completed handoffs are audited by decision_log.');

-- The same role must supply the permission and the active membership at this branch.
CREATE FUNCTION public.fieldops_hub_pickup_branches_v1(p_org uuid, p_permission text, p_user_id uuid)
RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT DISTINCT b.id
  FROM public.users u
  JOIN public.organizations o ON o.id = u.organization_id
    AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended'
  JOIN public.rbac_user_role_assignments a ON a.user_id = u.id AND a.organization_id = p_org AND a.revoked_at IS NULL
  JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = p_org AND r.is_active
  JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = p_org
  JOIN public.lookup_values p ON p.id = rp.permission_id AND p.value = p_permission AND p.status = 'active'
  JOIN public.lookup_definitions d ON d.id = p.lookup_definition_id AND d.category = 'rbac_permission'
  JOIN public.branch_memberships bm ON bm.user_id = u.id AND bm.role_key = r.key AND bm.is_active
    AND bm.effective_from <= statement_timestamp() AND (bm.effective_to IS NULL OR bm.effective_to > statement_timestamp())
  JOIN public.branches b ON b.id = bm.branch_id AND b.organization_id = p_org AND b.is_active
  WHERE u.id = p_user_id AND u.organization_id = p_org AND u.status = 'active'
    AND u.access_scope_type = 'tenant' AND COALESCE(u.access_scope_id, u.organization_id) = p_org
    AND u.user_type NOT IN ('driver', 'rider', 'customer', 'client_admin', 'client_user', 'sender_admin', 'sender_user')
    AND COALESCE(r.metadata->>'mobile_v2_role', r.key) NOT IN ('driver', 'rider', 'customer')
    AND (p_user_id IS DISTINCT FROM auth.uid() OR NOT COALESCE(auth.jwt() ? 'organization_id', false)
      OR lower(auth.jwt()->>'organization_id') = p_org::text);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_branches_v1(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_branches_v1(uuid, text, uuid) TO postgres;

CREATE FUNCTION public.fieldops_hub_pickup_code_v1(p_key bytea, p_org uuid, p_challenge uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT lpad(((('x' || left(encode(extensions.hmac(convert_to('issue:' || p_org || ':' || p_challenge, 'UTF8'),
    p_key, 'sha256'), 'hex'), 12))::bit(48)::bigint) % 1000000)::text, 6, '0');
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_code_v1(bytea, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_code_v1(bytea, uuid, uuid) TO postgres;

CREATE FUNCTION public.fieldops_hub_pickup_verifier_v1(p_key bytea, p_org uuid, p_challenge uuid, p_code text)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT extensions.hmac(convert_to('verify:' || p_org || ':' || p_challenge || ':' || p_code, 'UTF8'), p_key, 'sha256');
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_verifier_v1(bytea, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_verifier_v1(bytea, uuid, uuid, text) TO postgres;

CREATE FUNCTION public.fieldops_hub_pickup_ready_v1(p_shipment public.shipments, p_branch uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT COALESCE((p_shipment).status NOT IN ('delivered', 'canceled', 'cancelled', 'returned')
    AND (p_shipment).metadata #>> '{return_to_branch,branch_id}' = p_branch::text
    AND CASE WHEN (p_shipment).metadata #>> '{recipient_delivery_option,option}' = 'branch_pickup'
      THEN (p_shipment).metadata #>> '{recipient_delivery_option,branch_id}' = p_branch::text
        AND EXISTS (SELECT 1 FROM public.branches b WHERE b.id = p_branch AND b.organization_id = (p_shipment).organization_id
          AND b.is_active AND b.metadata->'pickup_enabled' = 'true'::jsonb)
      ELSE EXISTS (
        SELECT 1 FROM public.return_to_branch_shipments_v1 q
        WHERE (q.organization_id, q.client_id, q.shipment_id, q.branch_id) =
          ((p_shipment).organization_id, (p_shipment).client_id, (p_shipment).id, p_branch)
          AND q.next_action = 'customer_pickup'
      ) END, FALSE);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_ready_v1(public.shipments, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_ready_v1(public.shipments, uuid) TO postgres;

-- Each caller holds the shipment lock before enqueueing or replacing a challenge.
-- The shared JSON renderer resolves its recursive calls and path helper in public.
CREATE FUNCTION public.fieldops_hub_pickup_enqueue_v1(p_shipment public.shipments, p_branch uuid, p_scan uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_previous public.fieldops_hub_pickups%ROWTYPE;
  v_policy record;
  v_operation public.operation_templates%ROWTYPE;
  v_recipient public.recipients%ROWTYPE;
  v_key bytea;
  v_phone text;
  v_phone_binding bytea;
  v_template_context jsonb;
  v_body jsonb;
  v_job uuid;
  v_challenge_id uuid;
  v_verifier bytea;
  v_reason text;
  v_now timestamptz := clock_timestamp();
  v_marker constant text := '__FIELDOPS_HUB_PICKUP_CODE__';
BEGIN
  SELECT * INTO v_previous FROM public.fieldops_hub_pickups h
  WHERE (h.shipment_id, h.client_id) = (p_shipment.id, p_shipment.client_id) FOR UPDATE;
  IF v_previous.released_at IS NOT NULL THEN RETURN false; END IF;

  SELECT r.* INTO v_recipient FROM public.recipients r
  WHERE (r.organization_id, r.client_id, r.id) =
    (p_shipment.organization_id, p_shipment.client_id, p_shipment.recipient_id);
  v_phone := public.normalize_phone_number(v_recipient.phone_number);
  v_key := public.fieldops_hub_pickup_key_v1();
  v_phone_binding := extensions.hmac(convert_to(v_phone, 'UTF8'), v_key, 'sha256');

  IF v_previous.branch_id = p_branch AND v_previous.recipient_id = v_recipient.id
    AND v_previous.phone_binding = v_phone_binding
    AND v_previous.expires_at > v_now AND v_previous.attempts < v_previous.attempt_limit
    AND EXISTS (SELECT 1 FROM public.outbound_calls oc WHERE oc.id = v_previous.outbound_call_id
      AND oc.status <> 'permanently_failed') THEN
    RETURN true;
  END IF;

  IF v_phone IS NULL THEN v_reason := 'recipient_phone_invalid'; END IF;

  SELECT policy.value, policy.settings_version_id INTO v_policy
  FROM public.resolve_settings_row_from_context('hub_pickup_verification_policy',
    jsonb_build_object('organization_id', p_shipment.organization_id)) policy;
  IF v_reason IS NULL AND v_policy.settings_version_id IS NULL THEN v_reason := 'policy_unavailable'; END IF;

  IF v_reason IS NULL THEN
    SELECT ot.* INTO v_operation FROM public.operation_templates ot
    JOIN public.providers p ON p.id = ot.provider_id
    WHERE p.organization_id = p_shipment.organization_id AND p.provider_type = 'comms' AND p.enabled
      AND ot.call_type = 'comms_sms' AND ot.method = 'POST' AND ot.url_template LIKE 'https://%'
      AND public.outbound_url_allowed_v1(ot.url_template, NULL)
    ORDER BY p.priority_rank DESC NULLS LAST, ot.updated_at DESC, ot.id
    LIMIT 1;
    IF NOT FOUND THEN v_reason := 'provider_unavailable'; END IF;
  END IF;

  IF v_reason IS NULL THEN
    v_template_context := jsonb_build_object('recipient_phone', v_recipient.phone_number,
      'tracking_number', p_shipment.tracking_number, 'shipment_id', p_shipment.id, 'message_text',
      replace(v_policy.value->>('message_' || v_recipient.preferred_language), '{{code}}', v_marker));
    v_body := public.render_template(v_operation.body_template, v_template_context);
    IF jsonb_typeof(v_body) IS DISTINCT FROM 'object' OR strpos(v_body::text, v_marker) = 0
      OR strpos(v_body::text, v_recipient.phone_number) = 0 THEN
      v_reason := 'message_unavailable';
    END IF;
  END IF;

  IF v_reason IS NULL THEN
    v_challenge_id := gen_random_uuid();
    v_verifier := public.fieldops_hub_pickup_verifier_v1(v_key, p_shipment.organization_id, v_challenge_id,
      public.fieldops_hub_pickup_code_v1(v_key, p_shipment.organization_id, v_challenge_id));
    INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, status,
      correlation_id, shipment_id, context)
    VALUES ('comms_sms', 'provider', v_operation.provider_id, 'POST', v_operation.url_template,
      COALESCE(public.render_template(v_operation.headers_template, v_template_context - 'message_text'), '{}'::jsonb),
      v_body, 'pending_edge', v_challenge_id, p_shipment.id, jsonb_build_object('source', 'fieldops_hub_pickup',
        'organization_id', p_shipment.organization_id, 'client_id', p_shipment.client_id, 'recipient_id', v_recipient.id,
        'operation_template_id', v_operation.id, 'settings_version_id', v_policy.settings_version_id))
    RETURNING id INTO v_job;
  END IF;

  INSERT INTO public.fieldops_hub_pickups (organization_id, client_id, shipment_id, recipient_id, branch_id,
    intake_scan_id, outbound_call_id, issue_reason, challenge_id, verifier, phone_binding,
    settings_version_id, expires_at, attempt_limit)
  VALUES (p_shipment.organization_id, p_shipment.client_id, p_shipment.id, v_recipient.id, p_branch,
    p_scan, v_job, v_reason, v_challenge_id, v_verifier, v_phone_binding, v_policy.settings_version_id,
    v_now + make_interval(secs => (v_policy.value->>'ttl_seconds')::int), (v_policy.value->>'attempt_limit')::smallint)
  ON CONFLICT (shipment_id, client_id) DO UPDATE
  SET recipient_id = EXCLUDED.recipient_id, branch_id = EXCLUDED.branch_id, intake_scan_id = EXCLUDED.intake_scan_id,
      outbound_call_id = EXCLUDED.outbound_call_id, issue_reason = EXCLUDED.issue_reason,
      challenge_id = EXCLUDED.challenge_id, verifier = EXCLUDED.verifier, phone_binding = EXCLUDED.phone_binding,
      settings_version_id = EXCLUDED.settings_version_id, expires_at = EXCLUDED.expires_at,
      attempt_limit = EXCLUDED.attempt_limit, attempts = 0;

  IF v_job IS NOT NULL THEN PERFORM public.try_post_inline_outbound_wake_v1(); END IF;
  RETURN v_job IS NOT NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_enqueue_v1(public.shipments, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_enqueue_v1(public.shipments, uuid, uuid) TO postgres;

CREATE FUNCTION public.fieldops_hub_pickup_issue_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_shipment public.shipments%ROWTYPE;
BEGIN
  IF NEW.actor_user_id IS DISTINCT FROM auth.uid() OR NOT EXISTS (
    SELECT 1 FROM public.fieldops_hub_pickup_branches_v1(NEW.organization_id, 'hub_pickup.read', auth.uid()) AS branch(id)
    WHERE branch.id = NEW.branch_id
  ) THEN
    RETURN NEW;
  END IF;

  SELECT s.* INTO v_shipment FROM public.shipments s
   WHERE (s.organization_id, s.client_id, s.id) = (NEW.organization_id, NEW.client_id, NEW.shipment_id)
     AND s.metadata #>> '{return_to_branch,scan_event_id}' = NEW.id::text
   FOR UPDATE;
  IF FOUND AND public.fieldops_hub_pickup_ready_v1(v_shipment, NEW.branch_id) THEN
    PERFORM public.fieldops_hub_pickup_enqueue_v1(v_shipment, NEW.branch_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_issue_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_issue_v1() TO postgres;

-- The existing intake trigger records inventory and shipment custody first.
CREATE TRIGGER zz_fieldops_hub_pickup_issue AFTER INSERT ON public.scan_events
FOR EACH ROW WHEN (NEW.scan_type = 'return_to_branch_intake')
EXECUTE FUNCTION public.fieldops_hub_pickup_issue_v1();

CREATE FUNCTION public.fieldops_hub_pickup_dispatch_body_v1(p_job uuid, p_body jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_pickup public.fieldops_hub_pickups%ROWTYPE;
  v_key bytea;
BEGIN
  SELECT h.* INTO v_pickup FROM public.fieldops_hub_pickups h
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id, s.recipient_id) =
    (h.shipment_id, h.client_id, h.organization_id, h.recipient_id)
  JOIN public.recipients r ON (r.id, r.organization_id, r.client_id) = (h.recipient_id, h.organization_id, h.client_id)
  JOIN public.branches b ON b.id = h.branch_id AND b.organization_id = h.organization_id AND b.is_active
  WHERE h.outbound_call_id = p_job AND h.released_at IS NULL AND h.expires_at > statement_timestamp()
    AND h.attempts < h.attempt_limit AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id);
  IF NOT FOUND OR strpos(p_body::text, '__FIELDOPS_HUB_PICKUP_CODE__') = 0 THEN RETURN NULL; END IF;

  SELECT decode(decrypted_secret, 'hex') INTO STRICT v_key
  FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
  IF NOT EXISTS (SELECT 1 FROM public.recipients r WHERE r.id = v_pickup.recipient_id
    AND v_pickup.phone_binding = extensions.hmac(convert_to(public.normalize_phone_number(r.phone_number), 'UTF8'), v_key, 'sha256')) THEN
    RETURN NULL;
  END IF;
  RETURN replace(p_body::text, '__FIELDOPS_HUB_PICKUP_CODE__',
    public.fieldops_hub_pickup_code_v1(v_key, v_pickup.organization_id, v_pickup.challenge_id))::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_dispatch_body_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_dispatch_body_v1(uuid, jsonb) TO postgres;

-- Materialize the code only in the leased worker response. Older workers defer it.
CREATE OR REPLACE FUNCTION public.get_claimed_edge_job_call_spec_v1(p_job_id uuid, p_lease_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job RECORD;
  v_spec JSONB;
  v_dispatch JSONB;
  v_error TEXT;
  v_credential_expired BOOLEAN;
  v_org_text TEXT;
BEGIN
  SELECT oc.call_type, oc.url, oc.headers, oc.body, oc.renderer_credential_ref,
    COALESCE(oc.context, '{}'::jsonb) AS context
  INTO v_job
  FROM public.outbound_calls oc
  WHERE oc.id = p_job_id
    AND oc.status = 'in_progress_edge'
    AND oc.edge_lease_token = p_lease_token
    AND oc.lease_expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: active lease for job % not found', p_job_id;
  END IF;

  BEGIN
    IF public.outbound_placeholder_url_v1(v_job.url) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'outbound_url_invalid';
    END IF;

    IF v_job.renderer_credential_ref IS NOT NULL THEN
      -- Only HTTP workers need to declare their transport version. SQL callers retain their contract.
      IF current_setting('request.method', true) = 'POST'
         AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-renderer-transport')
               IS DISTINCT FROM '1' THEN
        UPDATE public.outbound_calls
        SET status = 'pending_edge',
            scheduled_at = lease_expires_at,
            lease_expires_at = NULL,
            edge_lease_token = NULL
        WHERE id = p_job_id;
        RETURN NULL;
      END IF;

      v_spec := public.resolve_label_renderer_edge_config_v1(NULLIF(v_job.context->>'organization_id', '')::uuid);
      IF v_spec->>'state' <> 'ready'
         OR v_spec->>'url' IS DISTINCT FROM v_job.url
         OR (v_spec->>'renderer_credential_ref')::uuid IS DISTINCT FROM v_job.renderer_credential_ref THEN
        RAISE EXCEPTION 'label_renderer_configuration_changed';
      END IF;
      RETURN jsonb_build_object(
        'url', v_job.url, 'method', 'POST', 'body', v_job.body, 'headers', '{}'::jsonb,
        'timeout_seconds', v_spec->'timeout_seconds',
        'renderer_credential_ref', v_job.renderer_credential_ref
      );
    END IF;
    IF v_job.context->>'source' = 'fieldops_hub_pickup'
      AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-hub-pickup-transport') IS DISTINCT FROM '1' THEN
      UPDATE public.outbound_calls SET status = 'pending_edge', scheduled_at = lease_expires_at,
        lease_expires_at = NULL, edge_lease_token = NULL WHERE id = p_job_id;
      RETURN NULL;
    END IF;
    v_spec := public.get_job_call_spec(p_job_id);
    v_dispatch := COALESCE(v_job.context->'edge_dispatch', '{}'::jsonb);
    -- Keep a credential-enriched spec together, including its vetted destination.
    IF (v_spec->>'url') IS DISTINCT FROM v_job.url
       OR (v_spec->'headers') IS DISTINCT FROM COALESCE(v_job.headers, '{}'::jsonb)
       OR (v_spec->'body') IS DISTINCT FROM COALESCE(v_job.body, '{}'::jsonb) THEN
      v_dispatch := jsonb_build_object('timeout_seconds', v_dispatch->'timeout_seconds');
    END IF;
    v_spec := v_spec || jsonb_build_object(
      'url', COALESCE(v_dispatch->>'url', v_spec->>'url'),
      'headers', public.outbound_dispatch_headers_v1(
        COALESCE(v_dispatch->>'url', v_spec->>'url'),
        COALESCE(v_dispatch->'headers', v_spec->'headers'),
        p_job_id
      )
    );
    IF v_job.context->>'source' = 'fieldops_hub_pickup' THEN
      v_dispatch := jsonb_set(v_dispatch, '{body}', public.fieldops_hub_pickup_dispatch_body_v1(
        p_job_id, COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb)));
      IF v_dispatch IS NULL THEN RAISE EXCEPTION 'hub_pickup_message_unavailable'; END IF;
    END IF;
  EXCEPTION
    WHEN others THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;
      v_credential_expired := SQLSTATE = 'P0001' AND v_error = 'credential_expired';
      -- Resolver errors can contain request data. Persist only stable category codes.
      v_error := CASE
        WHEN v_credential_expired THEN 'credential_expired'
        WHEN SQLERRM IN ('outbound_url_invalid', 'label_renderer_configuration_changed') THEN SQLERRM
        ELSE 'outbound_spec_resolution_failed'
      END;
      UPDATE public.outbound_calls oc
      SET
        status = CASE WHEN v_credential_expired THEN 'pending_edge' ELSE 'permanently_failed' END,
        scheduled_at = CASE WHEN v_credential_expired THEN now() + interval '1 minute' ELSE oc.scheduled_at END,
        error_message = v_error,
        completed_at = CASE WHEN NOT v_credential_expired THEN now() END,
        lease_expires_at = NULL,
        edge_lease_token = NULL
      WHERE oc.id = p_job_id
        AND oc.status = 'in_progress_edge'
        AND oc.edge_lease_token = p_lease_token
        AND oc.lease_expires_at > now();

      IF NOT FOUND THEN
        RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: lease for job % changed during spec resolution', p_job_id;
      END IF;

      IF v_credential_expired THEN
        RETURN NULL;
      END IF;

      v_org_text := COALESCE(v_job.context->>'organization_id', '');
      IF v_org_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        BEGIN
          PERFORM public.log_decision(
            p_organization_id := v_org_text::UUID,
            p_decision_category := 'outbound_call',
            p_resource_type := 'outbound_call',
            p_resource_id := p_job_id,
            p_decision_point := 'edge_claim_spec',
            p_decision_outcome := 'permanently_failed',
            p_performed_by_system := 'get_claimed_edge_job_call_spec_v1',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'call_type', v_job.call_type,
              'reason', 'spec_resolution_failed',
              'error', v_error
            )),
            p_decision_reason := 'Claimed Edge job has an invalid call specification.'
          );
        EXCEPTION WHEN OTHERS THEN
          IF v_error <> 'outbound_url_invalid' THEN
            RAISE;
          END IF;
          -- Preserve the terminal URL rejection if its audit insert fails.
          RAISE WARNING 'outbound_edge_claim_spec_audit_failed';
        END;
      END IF;
      RETURN NULL;
  END;

  RETURN jsonb_build_object(
    'url', v_spec->>'url',
    'method', COALESCE(upper(v_dispatch->>'method'), upper(v_spec->>'method'), 'POST'),
    'headers', v_spec->'headers',
    'body', COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb),
    'timeout_seconds', COALESCE(
      NULLIF(v_dispatch->>'timeout_seconds', '')::INT,
      NULLIF(v_spec->>'timeout_seconds', '')::INT,
      30
    )
  ) || CASE WHEN v_spec->>'url' COLLATE "C" ~* '^http://' THEN
    jsonb_build_object('http_allowed_host',
      substring(lower((v_spec->>'url') COLLATE "C") FROM '^http://([a-z0-9.-]+)'))
  ELSE '{}'::jsonb END
  || CASE WHEN v_job.context->>'source' = 'fieldops_hub_pickup' THEN
    jsonb_build_object('sensitive_recipient_message', true)
  ELSE '{}'::jsonb END;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_claimed_edge_job_call_spec_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_claimed_edge_job_call_spec_v1(uuid, uuid) TO service_role, edge_api_caller_role;

CREATE OR REPLACE FUNCTION public.ui_apply_navigation_items_v1(
  p_items JSONB,
  p_policy JSONB,
  p_scope_type TEXT,
  p_scope_id UUID,
  p_user_id UUID,
  p_user_type TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
SET row_security = on
AS $$
DECLARE
  v_item JSONB;
  v_out JSONB := '[]'::jsonb;
  v_cap TEXT;
  v_allowed BOOLEAN;
  v_reason TEXT;
  v_children JSONB;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RETURN '[]'::jsonb;
  END IF;

  FOR v_item IN SELECT jsonb_array_elements(p_items) LOOP
    v_cap := NULLIF(v_item->>'capability', '');
    IF v_cap IS NOT NULL THEN
      IF v_cap = 'hub_pickup.read' THEN
        v_allowed := p_scope_type = 'tenant' AND EXISTS (
          SELECT 1 FROM public.fieldops_hub_pickup_branches_v1(p_scope_id, v_cap, p_user_id));
        v_reason := 'missing_capability';
      ELSE
        SELECT allowed, reason
          INTO v_allowed, v_reason
          FROM public.access_eval_capability_v1(
            p_policy,
            v_cap,
            p_scope_type,
            p_scope_id,
            p_user_id,
            p_user_type
          );
      END IF;
      IF COALESCE(v_allowed, FALSE) = FALSE THEN
        v_item := jsonb_set(
          v_item,
          '{disabled_reason}',
          to_jsonb(COALESCE(v_reason, 'missing_capability')),
          true
        );
      END IF;
    END IF;

    v_children := v_item->'items';
    IF v_children IS NOT NULL THEN
      v_item := jsonb_set(
        v_item,
        '{items}',
        public.ui_apply_navigation_items_v1(
          v_children,
          p_policy,
          p_scope_type,
          p_scope_id,
          p_user_id,
          p_user_type
        ),
        true
      );
    END IF;

    v_out := v_out || jsonb_build_array(v_item);
  END LOOP;

  RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION public.ui_apply_navigation_items_v1(jsonb, jsonb, text, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_apply_navigation_items_v1(jsonb, jsonb, text, uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION api.ui_apply_navigation_items_v1(jsonb, jsonb, text, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.ui_apply_navigation_items_v1(jsonb, jsonb, text, uuid, uuid, text) TO service_role;

-- A completed shipment remains in the intake history and leaves the active projection.
CREATE OR REPLACE VIEW public.return_to_branch_shipments_v1
WITH (security_invoker = true) AS
WITH latest_intake AS (
  SELECT
    s.organization_id,
    s.client_id,
    s.id AS shipment_id,
    NULLIF(s.metadata#>>'{return_to_branch,scan_event_id}', '')::uuid AS intake_scan_event_id,
    NULLIF(s.metadata#>>'{return_to_branch,branch_id}', '')::uuid AS branch_id,
    NULLIF(s.metadata#>>'{return_to_branch,route_stop_id}', '')::uuid AS route_stop_id,
    NULLIF(s.metadata#>>'{return_to_branch,ops_session_id}', '')::uuid AS ops_session_id,
    COALESCE(
      NULLIF(s.metadata#>>'{return_to_branch,captured_at}', '')::timestamptz,
      s.updated_at,
      s.created_at,
      now()
    ) AS intake_captured_at,
    COALESCE(s.updated_at, s.created_at, now()) AS intake_created_at
  FROM public.shipments s
  WHERE NULLIF(s.metadata#>>'{return_to_branch,scan_event_id}', '') IS NOT NULL
    AND s.status IS DISTINCT FROM 'delivered'
),
latest_review AS (
  SELECT DISTINCT ON (t.resource_id)
    t.id AS dispatch_exception_review_task_id,
    t.organization_id,
    t.resource_id AS shipment_id,
    t.status AS review_status,
    t.status_reason AS review_status_reason,
    COALESCE(t.metadata, '{}'::jsonb) AS review_metadata,
    t.created_at AS review_created_at,
    t.updated_at AS review_updated_at
  FROM public.tasks t
  WHERE t.resource_type = 'shipment'
    AND t.task_type_key = 'dispatch_exception_review'
  ORDER BY t.resource_id, t.created_at DESC, t.id DESC
),
latest_next_task AS (
  SELECT DISTINCT ON (t.resource_id)
    t.id AS next_task_id,
    t.organization_id,
    t.resource_id AS shipment_id,
    t.task_type_key,
    t.status AS task_status,
    COALESCE(t.metadata, '{}'::jsonb) AS task_metadata,
    t.created_at,
    t.updated_at
  FROM public.tasks t
  WHERE t.resource_type = 'shipment'
    AND t.task_type_key IN (
      'dispatch_reattempt_delivery',
      'dispatch_reschedule_delivery',
      'dispatch_rto_pickup'
    )
    AND lower(COALESCE(t.status, '')) NOT IN ('completed', 'canceled', 'exception')
  ORDER BY t.resource_id, t.created_at DESC, t.id DESC
),
latest_hold_action AS (
  SELECT DISTINCT ON (sa.shipment_id)
    sa.id AS shipment_action_id,
    sa.organization_id,
    sa.shipment_id,
    sa.action_type,
    sa.action_category,
    COALESCE(sa.action_data, '{}'::jsonb) AS action_data,
    sa.timestamp,
    sa.created_at
  FROM public.shipment_actions sa
  WHERE sa.action_type IN ('hold_at_branch', 'cancel_requested')
  ORDER BY sa.shipment_id, sa.timestamp DESC, sa.created_at DESC, sa.id DESC
)
SELECT
  s.id,
  s.organization_id,
  s.client_id,
  s.sender_id,
  s.id AS shipment_id,
  s.tracking_number,
  s.service_type,
  s.status AS shipment_status,
  li.branch_id,
  li.intake_scan_event_id,
  NULLIF(s.metadata#>>'{return_to_branch,inventory_movement_id}', '')::uuid AS inventory_movement_id,
  NULLIF(s.metadata#>>'{return_to_branch,inventory_location_id}', '')::uuid AS inventory_location_id,
  li.route_stop_id,
  li.ops_session_id,
  lr.dispatch_exception_review_task_id,
  COALESCE(
    NULLIF(btrim(COALESCE(lr.review_metadata->>'dispatch_exception_reason', '')), ''),
    NULLIF(btrim(COALESCE(lr.review_status_reason, '')), '')
  ) AS dispatch_exception_reason,
  NULLIF(btrim(COALESCE(lr.review_metadata->>'resolution_action', '')), '') AS resolution_action,
  lr.review_status,
  public.resolve_ndr_branch_next_action_v1(
    s.organization_id,
    s.client_id,
    s.sender_id,
    s.service_type,
    COALESCE(
      NULLIF(btrim(COALESCE(lr.review_metadata->>'dispatch_exception_reason', '')), ''),
      NULLIF(btrim(COALESCE(lr.review_status_reason, '')), '')
    ),
    NULLIF(btrim(COALESCE(lr.review_metadata->>'resolution_action', '')), ''),
    lnt.task_type_key,
    lha.action_type,
    COALESCE(lr.review_metadata->>'resolution_status', lr.review_status),
    lr.review_metadata->'allowed_ndr_actions'
  ) AS next_action,
  CASE
    WHEN NULLIF(btrim(COALESCE(lr.review_metadata->>'resolution_action', '')), '') IS NOT NULL THEN 'dispatch_exception_resolution'
    WHEN lnt.next_task_id IS NOT NULL THEN 'followup_task'
    WHEN lha.shipment_action_id IS NOT NULL THEN 'shipment_action'
    WHEN lr.dispatch_exception_review_task_id IS NOT NULL THEN 'dispatch_exception_review'
    ELSE 'default_hold'
  END AS next_action_source,
  COALESCE(
    NULLIF(btrim(COALESCE(lr.review_metadata->>'resolution_notes', '')), ''),
    NULLIF(btrim(COALESCE(lr.review_metadata->>'exception_notes', '')), '')
  ) AS notes,
  CASE
    WHEN jsonb_typeof(lr.review_metadata->'evidence_artifact_ids') = 'array' THEN lr.review_metadata->'evidence_artifact_ids'
    ELSE '[]'::jsonb
  END AS evidence_artifact_ids,
  CASE
    WHEN jsonb_typeof(lr.review_metadata->'allowed_ndr_actions') = 'array' THEN lr.review_metadata->'allowed_ndr_actions'
    ELSE '[]'::jsonb
  END AS allowed_ndr_actions,
  li.intake_captured_at,
  GREATEST(
    COALESCE(li.intake_created_at, li.intake_captured_at, now()),
    COALESCE(lr.review_updated_at, lr.review_created_at, li.intake_created_at, now()),
    COALESCE(lnt.updated_at, lnt.created_at, li.intake_created_at, now()),
    COALESCE(lha.created_at, lha.timestamp, li.intake_created_at, now()),
    COALESCE(s.updated_at, s.created_at, now())
  ) AS updated_at
FROM latest_intake li
JOIN public.shipments s
  ON s.id = li.shipment_id
 AND s.client_id = li.client_id
 AND s.organization_id = li.organization_id
LEFT JOIN latest_review lr
  ON lr.shipment_id = s.id
 AND lr.organization_id = s.organization_id
LEFT JOIN latest_next_task lnt
  ON lnt.shipment_id = s.id
 AND lnt.organization_id = s.organization_id
LEFT JOIN latest_hold_action lha
  ON lha.shipment_id = s.id
 AND lha.organization_id = s.organization_id;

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
        'canRelease', COALESCE(release_branch.id IS NOT NULL AND h.issue_reason IS NULL AND oc.status = 'completed'
          AND h.recipient_id = r.id AND h.attempts < h.attempt_limit AND h.expires_at > statement_timestamp(), false),
        'codeIssue', COALESCE(h.issue_reason, CASE WHEN oc.id IS NULL OR oc.status = 'permanently_failed'
          THEN 'dispatch_failed' END),
        'canRetryCode', release_branch.id IS NOT NULL AND (oc.id IS NULL OR oc.status = 'permanently_failed'),
        'codePending', COALESCE(oc.status NOT IN ('completed', 'permanently_failed'), false),
        'heldDays', GREATEST(0, EXTRACT(day FROM statement_timestamp() - h.created_at)::integer),
        'priority', 'normal') AS item
    FROM public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', auth.uid()) AS branch(id)
    JOIN public.fieldops_hub_pickups h ON h.organization_id = v_org AND h.branch_id = branch.id
    JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
    LEFT JOIN public.recipients r ON (r.id, r.organization_id, r.client_id) = (s.recipient_id, s.organization_id, s.client_id)
    LEFT JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS release_branch(id)
      ON release_branch.id = h.branch_id
    LEFT JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
    WHERE h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id)
    ORDER BY h.created_at, h.id LIMIT v_limit OFFSET v_offset
  ) items;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) TO authenticated, service_role;
COMMENT ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb)
  IS 'Branch-scoped hub queue for assigned staff, with offset pagination.';

CREATE FUNCTION api.retry_fieldops_hub_pickup_code_v1(p_queue_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_shipment public.shipments%ROWTYPE;
  v_item public.fieldops_hub_pickups%ROWTYPE;
BEGIN
  SELECT s.* INTO v_shipment FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hub_pickup_retry_denied' USING ERRCODE = '42501';
  END IF;

  SELECT h.* INTO v_item FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF h;
  IF NOT FOUND OR v_item.released_at IS NOT NULL OR NOT public.fieldops_hub_pickup_ready_v1(v_shipment, v_item.branch_id) THEN
    RETURN false;
  END IF;

  IF EXISTS (SELECT 1 FROM public.outbound_calls oc WHERE oc.id = v_item.outbound_call_id AND oc.status <> 'permanently_failed') THEN
    RETURN false;
  END IF;
  RETURN public.fieldops_hub_pickup_enqueue_v1(v_shipment, v_item.branch_id, v_item.intake_scan_id);
END;
$function$;
REVOKE ALL ON FUNCTION api.retry_fieldops_hub_pickup_code_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.retry_fieldops_hub_pickup_code_v1(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.release_fieldops_hub_pickup_v1(p_queue_id uuid, p_otp text, p_idempotency_key uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_shipment public.shipments%ROWTYPE;
  v_item public.fieldops_hub_pickups%ROWTYPE;
  v_key bytea;
  v_valid boolean;
  v_otp text := translate(p_otp, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789');
  v_decision uuid;
  v_now timestamptz;
  v_denial constant jsonb := '{"ok":false,"code":"pickup_verification_denied"}';
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  -- Keep the tenant, permission and warehouse gates from
  -- 20261225101000_fieldops_delivery_handoff_write_access_v1.sql ahead of the pickup's own branch check.
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text)) THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF public.user_has_permission_v1('tasks.complete', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires tasks.complete permission' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouse_manifest_branch_ids_v1('route_execution_manifest.read')) THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires an active warehouse assignment' USING ERRCODE = '42501';
  END IF;
  IF p_queue_id IS NULL OR p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires queue and request identifiers' USING ERRCODE = '22023';
  END IF;

  -- Serialize reuse of a request key, then take the intake lock order.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_actor || ':' || p_idempotency_key, 0));
  SELECT s.* INTO v_shipment FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1: invalid otp' USING ERRCODE = '28000';
  END IF;

  SELECT h.* INTO v_item FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF h;
  IF NOT FOUND THEN RETURN v_denial; END IF;
  v_now := clock_timestamp();
  IF EXISTS (SELECT 1 FROM public.fieldops_hub_pickups h WHERE h.organization_id = v_org
    AND h.released_by = v_actor AND h.release_key = p_idempotency_key AND h.id <> p_queue_id) THEN
    RETURN v_denial;
  END IF;

  SELECT decode(decrypted_secret, 'hex') INTO STRICT v_key
  FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
  v_valid := COALESCE(v_otp ~ '^[0-9]{6}$' AND length(v_otp) = 6 AND v_item.verifier =
    public.fieldops_hub_pickup_verifier_v1(v_key, v_org, v_item.challenge_id, left(v_otp, 6)), FALSE);

  IF v_item.released_at IS NOT NULL THEN
    IF v_item.released_by = v_actor AND v_item.release_key = p_idempotency_key AND v_valid THEN
      RETURN jsonb_build_object('ok', TRUE, 'state', 'replayed', 'queue_id', p_queue_id,
        'decision_log_id', v_item.decision_log_id);
    END IF;
    RETURN v_denial;
  END IF;

  IF v_item.issue_reason IS NOT NULL OR v_item.expires_at <= v_now OR v_item.attempts >= v_item.attempt_limit
    OR v_item.recipient_id IS DISTINCT FROM v_shipment.recipient_id
    OR NOT public.fieldops_hub_pickup_ready_v1(v_shipment, v_item.branch_id)
    OR NOT EXISTS (SELECT 1 FROM public.outbound_calls oc WHERE oc.id = v_item.outbound_call_id AND oc.status = 'completed')
    OR NOT EXISTS (SELECT 1 FROM public.recipients r
      WHERE (r.id, r.organization_id, r.client_id) = (v_item.recipient_id, v_org, v_item.client_id)
        AND v_item.phone_binding = extensions.hmac(convert_to(public.normalize_phone_number(r.phone_number), 'UTF8'), v_key, 'sha256')) THEN
    RETURN v_denial;
  END IF;

  IF NOT v_valid THEN
    UPDATE public.fieldops_hub_pickups SET attempts = attempts + 1 WHERE id = p_queue_id;
    RETURN v_denial;
  END IF;

  v_decision := public.log_decision(p_organization_id := v_org,
    p_decision_category := 'fieldops_hub_pickup_release', p_resource_type := 'hub_pickup',
    p_resource_id := p_queue_id, p_decision_point := 'release_pickup', p_decision_outcome := 'released',
    p_performed_by_system := 'fieldops_mobile_v2', p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_build_object('actor_user_id', v_actor, 'branch_id', v_item.branch_id,
      'shipment_id', v_item.shipment_id, 'intake_scan_id', v_item.intake_scan_id,
      'verification', 'verified', 'settings_version_id', v_item.settings_version_id));

  INSERT INTO public.shipment_actions (shipment_id, organization_id, client_id, action_type, action_category,
    canonical_status, performed_by_user_id, performed_by_system, action_data, timestamp)
  VALUES (v_item.shipment_id, v_org, v_item.client_id, 'status_change', 'operational', 'delivered',
    v_actor, 'fieldops_mobile_v2', jsonb_build_object('source', 'hub_pickup', 'from_status', v_shipment.status,
      'branch_id', v_item.branch_id, 'intake_scan_id', v_item.intake_scan_id, 'decision_log_id', v_decision), v_now);

  UPDATE public.shipment_boxes SET status = 'delivered', delivered_at = COALESCE(delivered_at, v_now)
  WHERE (shipment_id, client_id, organization_id) = (v_item.shipment_id, v_item.client_id, v_org);
  UPDATE public.shipments SET status = 'delivered', delivered_at = COALESCE(delivered_at, v_now), updated_at = v_now
  WHERE (id, client_id, organization_id) = (v_item.shipment_id, v_item.client_id, v_org);

  UPDATE public.fieldops_hub_pickups SET released_at = v_now, released_by = v_actor,
    release_key = p_idempotency_key, decision_log_id = v_decision WHERE id = p_queue_id;
  RETURN jsonb_build_object('ok', TRUE, 'state', 'released', 'queue_id', p_queue_id, 'decision_log_id', v_decision);
END;
$function$;
REVOKE ALL ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid)
  IS 'Verifies and consumes the issued hub pickup challenge. Requires tenant scope, tasks.complete, an active warehouse assignment and hub_pickup.release at the pickup branch.';

COMMIT;
