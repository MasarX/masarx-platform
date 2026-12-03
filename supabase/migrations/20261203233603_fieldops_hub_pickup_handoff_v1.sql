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
WHERE r.key = 'warehouse_operator' AND p.value IN ('hub_pickup.read', 'hub_pickup.release')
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
  "required":["ttl_seconds","attempt_limit","message_en","message_ar"],
  "properties":{
    "ttl_seconds":{"type":"integer","minimum":60,"maximum":604800},
    "attempt_limit":{"type":"integer","minimum":1,"maximum":10},
    "message_en":{"type":"string","maxLength":320,"pattern":"\\{\\{code\\}\\}"},
    "message_ar":{"type":"string","maxLength":320,"pattern":"\\{\\{code\\}\\}"}
  }
}', 'Expiry, attempt limit, and localized recipient message.', TRUE);

SELECT public.upsert_settings_value_v1('hub_pickup_verification_policy', 'global', NULL,
  jsonb_build_object('ttl_seconds', 86400, 'attempt_limit', 5,
    'message_en', 'Your shipment is ready for pickup. Show this code at the desk: {{code}}',
    'message_ar', 'شحنتك جاهزة للاستلام. اعرض هذا الرمز عند مكتب الاستلام: {{code}}'),
  'migration:fieldops_hub_pickup_handoff_v1', 1, 'Seed hub pickup verification and message policy');

SELECT vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'fieldops_hub_pickup_v1');

CREATE TABLE public.fieldops_hub_pickups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  recipient_id uuid NOT NULL REFERENCES public.recipients(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  intake_scan_id uuid NOT NULL UNIQUE,
  outbound_call_id uuid UNIQUE REFERENCES public.outbound_calls(id) ON DELETE SET NULL,
  verifier bytea NOT NULL,
  phone_binding bytea NOT NULL,
  settings_version_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  attempt_limit smallint NOT NULL CHECK (attempt_limit BETWEEN 1 AND 10),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND attempt_limit),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  released_at timestamptz,
  released_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  release_key uuid,
  decision_log_id uuid,
  UNIQUE (shipment_id, client_id),
  FOREIGN KEY (shipment_id, client_id) REFERENCES public.shipments(id, client_id) ON DELETE CASCADE
);

CREATE INDEX fieldops_hub_pickups_pending_idx
  ON public.fieldops_hub_pickups (organization_id, branch_id, created_at, id) WHERE released_at IS NULL;
CREATE INDEX fieldops_hub_pickups_recipient_idx ON public.fieldops_hub_pickups (recipient_id);
CREATE INDEX fieldops_hub_pickups_branch_idx ON public.fieldops_hub_pickups (branch_id);
CREATE INDEX fieldops_hub_pickups_actor_idx ON public.fieldops_hub_pickups (released_by) WHERE released_by IS NOT NULL;
CREATE UNIQUE INDEX fieldops_hub_pickups_release_request_idx
  ON public.fieldops_hub_pickups (organization_id, released_by, release_key) WHERE release_key IS NOT NULL;
ALTER TABLE public.fieldops_hub_pickups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_hub_pickups FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fieldops_hub_pickups TO postgres;
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'fieldops_hub_pickups', TRUE, FALSE, FALSE,
  'Private verification state. Completed handoffs are audited by decision_log.');

-- The same role must supply the permission and the active membership at this branch.
CREATE FUNCTION public.fieldops_hub_pickup_branches_v1(p_org uuid, p_permission text)
RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT DISTINCT b.id
  FROM public.users u
  JOIN public.rbac_user_role_assignments a ON a.user_id = u.id AND a.organization_id = p_org AND a.revoked_at IS NULL
  JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = p_org AND r.is_active
  JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = p_org
  JOIN public.lookup_values p ON p.id = rp.permission_id AND p.value = p_permission AND p.status = 'active'
  JOIN public.lookup_definitions d ON d.id = p.lookup_definition_id AND d.category = 'rbac_permission'
  JOIN public.branch_memberships bm ON bm.user_id = u.id AND bm.role_key = r.key AND bm.is_active
    AND bm.effective_from <= statement_timestamp() AND (bm.effective_to IS NULL OR bm.effective_to > statement_timestamp())
  JOIN public.branches b ON b.id = bm.branch_id AND b.organization_id = p_org AND b.is_active
  WHERE u.id = auth.uid() AND u.organization_id = p_org AND u.status = 'active'
    AND public.current_user_scope_type() = 'tenant' AND public.current_user_org_id() = p_org
    AND public.current_user_scope_id() = p_org
    AND u.user_type NOT IN ('driver', 'rider', 'customer', 'client_user', 'sender_user')
    AND COALESCE(r.metadata->>'mobile_v2_role', r.key) NOT IN ('driver', 'rider', 'customer')
    AND (NOT (auth.jwt() ? 'organization_id') OR lower(auth.jwt()->>'organization_id') = p_org::text);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_branches_v1(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.fieldops_hub_pickup_code_v1(p_key bytea, p_org uuid, p_scan uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT lpad(((('x' || left(encode(extensions.hmac(convert_to('issue:' || p_org || ':' || p_scan, 'UTF8'),
    p_key, 'sha256'), 'hex'), 12))::bit(48)::bigint) % 1000000)::text, 6, '0');
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_code_v1(bytea, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.fieldops_hub_pickup_verifier_v1(p_key bytea, p_org uuid, p_scan uuid, p_code text)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT extensions.hmac(convert_to('verify:' || p_org || ':' || p_scan || ':' || p_code, 'UTF8'), p_key, 'sha256');
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_verifier_v1(bytea, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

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

CREATE FUNCTION public.fieldops_hub_pickup_issue_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_shipment public.shipments%ROWTYPE;
  v_previous public.fieldops_hub_pickups%ROWTYPE;
  v_policy record;
  v_operation public.operation_templates%ROWTYPE;
  v_recipient public.recipients%ROWTYPE;
  v_key bytea;
  v_phone text;
  v_template_context jsonb;
  v_body jsonb;
  v_job uuid;
  v_now timestamptz := clock_timestamp();
  v_marker constant text := '__FIELDOPS_HUB_PICKUP_CODE__';
BEGIN
  IF NEW.actor_user_id IS DISTINCT FROM auth.uid() OR NOT EXISTS (
    SELECT 1 FROM public.fieldops_hub_pickup_branches_v1(NEW.organization_id, 'hub_pickup.read') AS branch(id)
    WHERE branch.id = NEW.branch_id
  ) THEN
    RETURN NEW;
  END IF;

  SELECT s.* INTO v_shipment FROM public.shipments s
   WHERE (s.organization_id, s.client_id, s.id) = (NEW.organization_id, NEW.client_id, NEW.shipment_id)
     AND s.metadata #>> '{return_to_branch,scan_event_id}' = NEW.id::text
   FOR UPDATE;
  IF NOT FOUND OR NOT public.fieldops_hub_pickup_ready_v1(v_shipment, NEW.branch_id) THEN
    RETURN NEW;
  END IF;

  SELECT r.* INTO v_recipient FROM public.recipients r
   WHERE (r.organization_id, r.client_id, r.id) = (NEW.organization_id, NEW.client_id, v_shipment.recipient_id);
  v_phone := public.normalize_phone_number(v_recipient.phone_number);
  IF v_phone IS NULL THEN RETURN NEW; END IF;

  SELECT decode(decrypted_secret, 'hex') INTO STRICT v_key
  FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';

  SELECT * INTO v_previous FROM public.fieldops_hub_pickups h
   WHERE (h.shipment_id, h.client_id) = (v_shipment.id, v_shipment.client_id) FOR UPDATE;
  IF v_previous.released_at IS NOT NULL OR (v_previous.branch_id = NEW.branch_id
    AND v_previous.recipient_id = v_recipient.id
    AND v_previous.phone_binding = extensions.hmac(convert_to(v_phone, 'UTF8'), v_key, 'sha256')
    AND v_previous.expires_at > v_now AND v_previous.attempts < v_previous.attempt_limit
    AND EXISTS (SELECT 1 FROM public.outbound_calls oc WHERE oc.id = v_previous.outbound_call_id
      AND oc.status <> 'permanently_failed')) THEN
    RETURN NEW;
  END IF;

  SELECT policy.value, policy.settings_version_id INTO v_policy
  FROM public.resolve_settings_row_from_context('hub_pickup_verification_policy',
    jsonb_build_object('organization_id', NEW.organization_id)) policy;
  IF NOT FOUND OR v_policy.settings_version_id IS NULL THEN
    RAISE WARNING 'hub_pickup_verification_policy_missing';
    RETURN NEW;
  END IF;

  SELECT ot.* INTO v_operation FROM public.operation_templates ot
  JOIN public.providers p ON p.id = ot.provider_id
  WHERE p.organization_id = NEW.organization_id AND p.provider_type = 'comms' AND p.enabled
    AND ot.call_type = 'comms_sms' AND ot.method = 'POST' AND ot.url_template LIKE 'https://%'
    AND public.outbound_url_allowed_v1(ot.url_template, NULL)
  ORDER BY p.priority_rank DESC NULLS LAST, ot.updated_at DESC, ot.id
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE WARNING 'hub_pickup_sms_provider_missing';
    RETURN NEW;
  END IF;

  v_template_context := jsonb_build_object('recipient_phone', v_recipient.phone_number, 'tracking_number', v_shipment.tracking_number,
    'shipment_id', v_shipment.id, 'message_text',
    replace(v_policy.value->>('message_' || v_recipient.preferred_language), '{{code}}', v_marker));
  v_body := public.render_template(v_operation.body_template, v_template_context);
  IF jsonb_typeof(v_body) IS DISTINCT FROM 'object' OR strpos(v_body::text, v_marker) = 0
    OR strpos(v_body::text, v_recipient.phone_number) = 0 THEN
    RAISE WARNING 'hub_pickup_sms_template_missing_message';
    RETURN NEW;
  END IF;

  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, status,
    correlation_id, shipment_id, context)
  VALUES ('comms_sms', 'provider', v_operation.provider_id, 'POST', v_operation.url_template,
    COALESCE(public.render_template(v_operation.headers_template, v_template_context - 'message_text'), '{}'::jsonb),
    v_body, 'pending_edge', NEW.id, NEW.shipment_id, jsonb_build_object('source', 'fieldops_hub_pickup',
      'organization_id', NEW.organization_id, 'client_id', NEW.client_id, 'recipient_id', v_recipient.id,
      'operation_template_id', v_operation.id, 'settings_version_id', v_policy.settings_version_id))
  RETURNING id INTO v_job;

  INSERT INTO public.fieldops_hub_pickups (organization_id, client_id, shipment_id, recipient_id, branch_id,
    intake_scan_id, outbound_call_id, verifier, phone_binding, settings_version_id, expires_at, attempt_limit)
  VALUES (NEW.organization_id, NEW.client_id, NEW.shipment_id, v_recipient.id, NEW.branch_id,
    NEW.id, v_job, public.fieldops_hub_pickup_verifier_v1(v_key, NEW.organization_id, NEW.id,
      public.fieldops_hub_pickup_code_v1(v_key, NEW.organization_id, NEW.id)),
    extensions.hmac(convert_to(v_phone, 'UTF8'), v_key, 'sha256'), v_policy.settings_version_id,
    v_now + make_interval(secs => (v_policy.value->>'ttl_seconds')::int), (v_policy.value->>'attempt_limit')::smallint)
  ON CONFLICT (shipment_id, client_id) DO UPDATE
  SET recipient_id = EXCLUDED.recipient_id, branch_id = EXCLUDED.branch_id, intake_scan_id = EXCLUDED.intake_scan_id,
      outbound_call_id = EXCLUDED.outbound_call_id, verifier = EXCLUDED.verifier, phone_binding = EXCLUDED.phone_binding,
      settings_version_id = EXCLUDED.settings_version_id, expires_at = EXCLUDED.expires_at,
      attempt_limit = EXCLUDED.attempt_limit, attempts = 0;

  PERFORM public.try_post_inline_outbound_wake_v1();
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_issue_v1() FROM PUBLIC, anon, authenticated, service_role;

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
    public.fieldops_hub_pickup_code_v1(v_key, v_pickup.organization_id, v_pickup.intake_scan_id))::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_dispatch_body_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Materialize the code only in the leased worker response. Older workers defer it.
DO $dispatch$
DECLARE
  v_definition text := pg_get_functiondef('public.get_claimed_edge_job_call_spec_v1(uuid,uuid)'::regprocedure);
  v_anchor constant text := $old$    v_spec := public.get_job_call_spec(p_job_id);$old$;
  v_transport constant text := $new$    IF v_job.context->>'source' = 'fieldops_hub_pickup'
      AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-hub-pickup-transport') IS DISTINCT FROM '1' THEN
      UPDATE public.outbound_calls SET status = 'pending_edge', scheduled_at = lease_expires_at,
        lease_expires_at = NULL, edge_lease_token = NULL WHERE id = p_job_id;
      RETURN NULL;
    END IF;
    v_spec := public.get_job_call_spec(p_job_id);$new$;
  v_dispatch_anchor constant text := $old$  EXCEPTION
    WHEN others THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;$old$;
  v_materialize constant text := $new$    IF v_job.context->>'source' = 'fieldops_hub_pickup' THEN
      v_dispatch := jsonb_set(v_dispatch, '{body}', public.fieldops_hub_pickup_dispatch_body_v1(
        p_job_id, COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb)));
      IF v_dispatch IS NULL THEN RAISE EXCEPTION 'hub_pickup_message_unavailable'; END IF;
    END IF;
  EXCEPTION
    WHEN others THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;$new$;
  v_spec_anchor constant text := $old$    'body', COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb),$old$;
BEGIN
  IF cardinality(string_to_array(v_definition, v_anchor)) <> 2
    OR cardinality(string_to_array(v_definition, v_dispatch_anchor)) <> 2
    OR cardinality(string_to_array(v_definition, v_spec_anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected leased outbound call specification';
  END IF;
  EXECUTE replace(replace(replace(v_definition, v_anchor, v_transport), v_dispatch_anchor, v_materialize),
    v_spec_anchor, v_spec_anchor || E'\n    ''sensitive_recipient_message'', COALESCE(v_job.context->>''source'' = ''fieldops_hub_pickup'', false),');
END;
$dispatch$;

DO $navigation$
DECLARE
  v_definition text := pg_get_functiondef('public.ui_apply_navigation_items_v1(jsonb,jsonb,text,uuid,uuid,text)'::regprocedure);
  v_start constant text := $old$      SELECT allowed, reason$old$;
  v_end constant text := $old$      IF COALESCE(v_allowed, FALSE) = FALSE THEN$old$;
BEGIN
  IF cardinality(string_to_array(v_definition, v_start)) <> 2 OR cardinality(string_to_array(v_definition, v_end)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected navigation capability evaluator';
  END IF;
  EXECUTE replace(replace(v_definition, v_start, $branch$      IF v_cap = 'hub_pickup.read' THEN
        v_allowed := EXISTS (SELECT 1 FROM public.fieldops_hub_pickup_branches_v1(p_scope_id, v_cap));
        v_reason := 'missing_capability';
      ELSE
$branch$ || v_start), v_end, '      END IF;' || chr(10) || v_end);
END;
$navigation$;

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
      jsonb_build_object('id', h.id, 'customer', r.name,
        'phone', public.public_tracking_mask_phone_v1(r.phone_number, 4), 'parcels', s.box_count,
        'codSar', COALESCE(s.cod_amount, 0), 'codCurrency', s.cod_currency,
        'canRelease', release_branch.id IS NOT NULL AND oc.status IS NOT DISTINCT FROM 'completed'
          AND h.attempts < h.attempt_limit AND h.expires_at > statement_timestamp(),
        'heldDays', GREATEST(0, EXTRACT(day FROM statement_timestamp() - h.created_at)::integer),
        'priority', 'normal') AS item
    FROM public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read') AS branch(id)
    JOIN public.fieldops_hub_pickups h ON h.organization_id = v_org AND h.branch_id = branch.id
    JOIN public.shipments s ON (s.id, s.client_id, s.organization_id, s.recipient_id) =
      (h.shipment_id, h.client_id, h.organization_id, h.recipient_id)
    JOIN public.recipients r ON (r.id, r.organization_id, r.client_id) = (h.recipient_id, h.organization_id, h.client_id)
    LEFT JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release') AS release_branch(id)
      ON release_branch.id = h.branch_id
    LEFT JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
    WHERE h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id)
    ORDER BY h.created_at, h.id LIMIT v_limit OFFSET v_offset
  ) items;
  RETURN v_result;
END;
$function$;
COMMENT ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb)
  IS 'Branch-scoped hub queue for assigned staff, with offset pagination.';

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
  v_decision uuid;
  v_now timestamptz;
  v_denial constant jsonb := '{"ok":false,"code":"pickup_verification_denied"}';
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_queue_id IS NULL OR p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires queue and request identifiers' USING ERRCODE = '22023';
  END IF;

  -- Serialize reuse of a request key, then take the intake lock order.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_actor || ':' || p_idempotency_key, 0));
  SELECT s.* INTO v_shipment FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release') AS branch(id) ON branch.id = h.branch_id
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1: invalid otp' USING ERRCODE = '28000';
  END IF;

  SELECT h.* INTO v_item FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release') AS branch(id) ON branch.id = h.branch_id
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF h;
  IF NOT FOUND THEN RETURN v_denial; END IF;
  v_now := clock_timestamp();
  IF EXISTS (SELECT 1 FROM public.fieldops_hub_pickups h WHERE h.organization_id = v_org
    AND h.released_by = v_actor AND h.release_key = p_idempotency_key AND h.id <> p_queue_id) THEN
    RETURN v_denial;
  END IF;

  SELECT decode(decrypted_secret, 'hex') INTO STRICT v_key
  FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
  v_valid := COALESCE(p_otp ~ '^[0-9]{6}$' AND length(p_otp) = 6 AND v_item.verifier =
    public.fieldops_hub_pickup_verifier_v1(v_key, v_org, v_item.intake_scan_id, left(p_otp, 6)), FALSE);

  IF v_item.released_at IS NOT NULL THEN
    IF v_item.released_by = v_actor AND v_item.release_key = p_idempotency_key AND v_valid THEN
      RETURN jsonb_build_object('ok', TRUE, 'state', 'replayed', 'queue_id', p_queue_id,
        'decision_log_id', v_item.decision_log_id);
    END IF;
    RETURN v_denial;
  END IF;

  IF v_item.expires_at <= v_now OR v_item.attempts >= v_item.attempt_limit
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

  UPDATE public.fieldops_hub_pickups SET released_at = v_now, released_by = v_actor,
    release_key = p_idempotency_key, decision_log_id = v_decision WHERE id = p_queue_id;
  RETURN jsonb_build_object('ok', TRUE, 'state', 'released', 'queue_id', p_queue_id, 'decision_log_id', v_decision);
END;
$function$;
COMMENT ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid)
  IS 'Verifies and consumes the issued hub pickup challenge for assigned counter staff.';

COMMIT;
