-- Client and sender accounts work on their own label designs and preview with their own shipments.
--
-- label_design.read and label_design.write were checked for the scope named in the request, and a client account passes
-- that check for the whole organization and for every other client. A client admin could therefore change, publish or
-- archive the organization's label designs, certify printers for it, and overwrite its shared label images. Anyone with
-- label_design.read, senders included, could load the label data (recipient, phone, address) of any shipment.
--
-- A client account now reaches its own client and that client's senders, a sender account its own sender. This covers
-- the designer functions, printer certification and renderer readiness through label_designer_assert_scope, and direct
-- reads and writes of the drafts table. Shared images belong to the organization, so label_designer_whoami answers
-- can_write only to organization and platform accounts; label-designer-assets already refuses uploads and deletes on it.
--
-- Effective grants: EXECUTE on the new function to authenticated, for the row policies. Other grants are unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.label_design_scope_in_reach_v1(p_scope_type text, p_scope_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE public.current_user_scope_type()
    WHEN 'client' THEN (p_scope_type = 'client' AND p_scope_id = public.current_user_client_id())
      OR (p_scope_type = 'sender' AND EXISTS (
        SELECT 1 FROM public.senders s WHERE s.id = p_scope_id AND s.client_id = public.current_user_client_id()))
    WHEN 'sender' THEN p_scope_type = 'sender' AND p_scope_id = public.current_user_sender_id()
    -- The callers compare the organization themselves.
    ELSE public.current_user_scope_type() IN ('tenant', 'organization', 'platform')
  END;
$function$;

REVOKE ALL ON FUNCTION public.label_design_scope_in_reach_v1(text, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.label_design_scope_in_reach_v1(text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.label_designer_assert_scope(p_scope_type text, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_actor_org UUID := public.current_user_org_id();
  v_scope_type TEXT := lower(NULLIF(btrim(COALESCE(p_scope_type, '')), ''));
  v_target_org UUID;
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'auth_required', 'message', 'Authentication required');
  END IF;

  IF v_actor_org IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'org_required', 'message', 'Organization context required');
  END IF;

  IF v_scope_type IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_type_required', 'message', 'scope_type is required');
  END IF;

  IF p_scope_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_id_required', 'message', 'scope_id is required');
  END IF;

  IF NOT public.label_designer_is_service_role_v1()
     AND public.label_design_scope_in_reach_v1(v_scope_type, p_scope_id) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'scope is outside your account');
  END IF;

  IF v_scope_type = 'tenant' THEN
    SELECT o.id
      INTO v_target_org
      FROM public.organizations o
     WHERE o.id = p_scope_id
     LIMIT 1;

    IF v_target_org IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'tenant organization not found');
    END IF;

    IF NOT v_is_platform AND v_target_org IS DISTINCT FROM v_actor_org THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'tenant scope_id must equal organization_id');
    END IF;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'organization_id', v_target_org,
      'actor_organization_id', v_actor_org,
      'scope_type', v_scope_type,
      'scope_id', p_scope_id,
      'platform_actor', v_is_platform
    );
  END IF;

  IF v_scope_type = 'client' THEN
    SELECT c.organization_id
      INTO v_target_org
      FROM public.clients c
     WHERE c.id = p_scope_id
     LIMIT 1;

    IF v_target_org IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'client not in organization');
    END IF;

    IF NOT v_is_platform AND v_target_org IS DISTINCT FROM v_actor_org THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'client not in organization');
    END IF;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'organization_id', v_target_org,
      'actor_organization_id', v_actor_org,
      'scope_type', v_scope_type,
      'scope_id', p_scope_id,
      'platform_actor', v_is_platform
    );
  END IF;

  IF v_scope_type = 'sender' THEN
    SELECT c.organization_id
      INTO v_target_org
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = p_scope_id
     LIMIT 1;

    IF v_target_org IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'sender not in organization');
    END IF;

    IF NOT v_is_platform AND v_target_org IS DISTINCT FROM v_actor_org THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_invalid', 'message', 'sender not in organization');
    END IF;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'organization_id', v_target_org,
      'actor_organization_id', v_actor_org,
      'scope_type', v_scope_type,
      'scope_id', p_scope_id,
      'platform_actor', v_is_platform
    );
  END IF;

  RETURN jsonb_build_object('ok', FALSE, 'code', 'scope_type_invalid', 'message', 'Unsupported scope_type');
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_assert_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.label_designer_assert_scope(text, uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.label_designer_update_draft(p_draft_id uuid, p_label_type text DEFAULT NULL::text, p_draft_name text DEFAULT NULL::text, p_draft_value jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := current_user_org_id();
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
  v_current public.label_design_drafts%ROWTYPE;
  v_next_label_type TEXT;
  v_next_draft_name TEXT;
  v_next_draft_value JSONB;
  v_updated public.label_design_drafts%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'auth_required', 'message', 'Authentication required'));
  END IF;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'org_required', 'message', 'Organization context required'));
  END IF;

  SELECT *
    INTO v_current
    FROM public.label_design_drafts d
   WHERE d.id = p_draft_id
     AND d.organization_id = v_org
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'draft_not_found', 'message', 'Draft not found'));
  END IF;

  IF NOT v_service_role
     AND NOT (public.label_design_scope_in_reach_v1(v_current.scope_type, v_current.scope_id)
       AND public.user_has_capability_v1('label_design.write', v_current.scope_type, v_current.scope_id)) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.write capability is required')
    );
  END IF;

  IF v_current.status IS DISTINCT FROM 'draft' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'draft_not_editable', 'message', 'Only draft rows are editable')
    );
  END IF;

  v_next_label_type := COALESCE(NULLIF(btrim(p_label_type), ''), v_current.label_type);
  v_next_draft_name := CASE
    WHEN p_draft_name IS NULL THEN v_current.draft_name
    ELSE NULLIF(btrim(p_draft_name), '')
  END;
  v_next_draft_value := COALESCE(p_draft_value, v_current.draft_value);

  IF jsonb_typeof(v_next_draft_value) <> 'object' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','invalid_draft_value','message','draft_value must be a JSON object')
    );
  END IF;

  UPDATE public.label_design_drafts d
     SET label_type = v_next_label_type,
         draft_name = v_next_draft_name,
         draft_value = v_next_draft_value,
         updated_at = now()
   WHERE d.id = v_current.id
     AND d.organization_id = v_org
   RETURNING * INTO v_updated;

  RETURN jsonb_build_object('ok', TRUE, 'draft', to_jsonb(v_updated));
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_update_draft(uuid, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.label_designer_update_draft(uuid, text, text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.label_designer_publish_label_design_draft(p_draft_id uuid, p_change_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := current_user_org_id();
  v_now TIMESTAMPTZ := workflow_now();
  v_draft public.label_design_drafts%ROWTYPE;
  v_validation JSONB;
  v_schema_version INT;
  v_scope_hash UUID;
  v_next_version INT;
  v_settings_version_id UUID;
  v_reason TEXT;
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','auth_required','message','Authentication required')
    );
  END IF;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','org_required','message','Organization context required')
    );
  END IF;

  SELECT *
    INTO v_draft
    FROM public.label_design_drafts d
   WHERE d.id = p_draft_id
     AND d.organization_id = v_org
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','draft_not_found','message','Draft not found')
    );
  END IF;

  IF NOT v_service_role
     AND NOT (public.label_design_scope_in_reach_v1(v_draft.scope_type, v_draft.scope_id)
       AND public.user_has_capability_v1('label_design.write', v_draft.scope_type, v_draft.scope_id)) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.write capability is required')
    );
  END IF;

  IF v_draft.status IS DISTINCT FROM 'draft' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object(
        'code','draft_not_publishable',
        'message','Draft status is not publishable',
        'status', v_draft.status
      )
    );
  END IF;

  -- Ensure the target scope belongs to the same org (write-time governance).
  IF v_draft.scope_type = 'tenant' THEN
    IF v_draft.scope_id IS DISTINCT FROM v_org THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object(
          'code','scope_invalid',
          'message','tenant scope_id must equal organization_id'
        )
      );
    END IF;
  ELSIF v_draft.scope_type = 'client' THEN
    PERFORM 1
    FROM public.clients c
    WHERE c.id = v_draft.scope_id
      AND c.organization_id = v_org;
    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code','scope_invalid','message','client not in organization')
      );
    END IF;
  ELSIF v_draft.scope_type = 'sender' THEN
    PERFORM 1
    FROM public.senders s
    JOIN public.clients c ON c.id = s.client_id
    WHERE s.id = v_draft.scope_id
      AND c.organization_id = v_org;
    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code','scope_invalid','message','sender not in organization')
      );
    END IF;
  ELSE
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','scope_type_invalid','message','Unsupported scope_type')
    );
  END IF;

  -- Publish gate: validate label_design templates via validate_label_renderer_config().
  v_validation := public.label_designer_validate_label_design(v_draft.draft_value);
  IF jsonb_typeof(v_validation) = 'array' AND jsonb_array_length(v_validation) > 0 THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','validation_failed','message','Draft validation failed'),
      'validation_errors', v_validation
    );
  END IF;

  SELECT sr.version
    INTO v_schema_version
    FROM public.schema_registry sr
   WHERE sr.category = 'label_design'
     AND sr.is_active = TRUE
   ORDER BY sr.version DESC
   LIMIT 1;

  v_schema_version := COALESCE(v_schema_version, 1);

  v_reason := NULLIF(btrim(p_change_reason), '');
  IF v_reason IS NULL THEN
    v_reason := format('Publish label_design draft %s', v_draft.id);
  END IF;

  v_scope_hash := COALESCE(v_draft.scope_id, '00000000-0000-0000-0000-000000000000'::uuid);

  -- Close any current approved row to satisfy uniqueness (category/scope_hash).
  UPDATE public.settings_versions
  SET effective_until = v_now
  WHERE category = 'label_design'
    AND scope_type = v_draft.scope_type
    AND scope_hash = v_scope_hash
    AND effective_until IS NULL
    AND approved_at IS NOT NULL;

  SELECT COALESCE(MAX(version), 0) + 1
    INTO v_next_version
    FROM public.settings_versions
   WHERE category = 'label_design'
     AND scope_type = v_draft.scope_type
     AND scope_hash = v_scope_hash;

  INSERT INTO public.settings_versions (
    id,
    category,
    scope_type,
    scope_id,
    scope_hash,
    version,
    value,
    schema_version,
    change_reason,
    requested_by,
    approved_by,
    approved_at,
    effective_from,
    effective_until
  )
  VALUES (
    gen_random_uuid(),
    'label_design',
    v_draft.scope_type,
    v_draft.scope_id,
    v_scope_hash,
    v_next_version,
    v_draft.draft_value,
    v_schema_version,
    v_reason,
    v_user,
    v_user,
    v_now,
    v_now,
    NULL
  )
  RETURNING id INTO v_settings_version_id;

  INSERT INTO public.settings (
    id,
    category,
    scope_type,
    scope_id,
    scope_hash,
    settings_version_id,
    cached_value,
    last_updated
  )
  VALUES (
    gen_random_uuid(),
    'label_design',
    v_draft.scope_type,
    v_draft.scope_id,
    v_scope_hash,
    v_settings_version_id,
    v_draft.draft_value,
    v_now
  )
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
  SET
    settings_version_id = EXCLUDED.settings_version_id,
    cached_value = EXCLUDED.cached_value,
    last_updated = EXCLUDED.last_updated;

  UPDATE public.label_design_drafts
  SET
    status = 'published',
    published_settings_version_id = v_settings_version_id,
    published_at = v_now,
    updated_at = v_now
  WHERE id = v_draft.id
    AND organization_id = v_org;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'settings_version_id', v_settings_version_id,
    'scope_type', v_draft.scope_type,
    'scope_id', v_draft.scope_id,
    'schema_version', v_schema_version,
    'version', v_next_version
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_publish_label_design_draft(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.label_designer_publish_label_design_draft(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.label_designer_whoami()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := current_user_org_id();
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','auth_required','message','Authentication required'));
  END IF;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','org_required','message','Organization context required'));
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'user_id', v_user,
    'organization_id', v_org,
    'can_read', public.user_has_capability_v1('label_design.read', 'tenant', v_org),
    'can_write', public.label_design_scope_in_reach_v1('tenant', v_org)
      AND public.user_has_capability_v1('label_design.write', 'tenant', v_org)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_whoami() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.label_designer_whoami() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.label_designer_get_sample_payload(p_shipment_id uuid, p_shipment_box_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_actor_org UUID := public.current_user_org_id();
  v_shipment_org UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_payload JSONB;
  v_service_role BOOLEAN := public.label_designer_is_service_role_v1();
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','auth_required','message','Authentication required'));
  END IF;

  IF v_actor_org IS NULL AND NOT v_service_role THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','org_required','message','Organization context required'));
  END IF;

  IF p_shipment_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','shipment_id_required','message','shipment_id is required'));
  END IF;

  SELECT s.organization_id, s.client_id, s.sender_id
    INTO v_shipment_org, v_client_id, v_sender_id
    FROM public.shipments s
   WHERE s.id = p_shipment_id
   LIMIT 1;

  IF v_shipment_org IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','shipment_not_found','message','Shipment not accessible'));
  END IF;

  IF NOT v_service_role
     AND NOT v_is_platform
     AND (
       v_shipment_org IS DISTINCT FROM v_actor_org
       OR CASE public.current_user_scope_type()
         WHEN 'client' THEN v_client_id IS DISTINCT FROM public.current_user_client_id()
         WHEN 'sender' THEN v_sender_id IS DISTINCT FROM public.current_user_sender_id()
         ELSE FALSE
       END
       OR NOT public.user_has_resource_capability_v1('shipments', 'read')
     ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','access_denied','message','Shipment not accessible'));
  END IF;

  IF NOT v_service_role
     AND NOT public.user_has_capability_v1('label_design.read', 'tenant', v_shipment_org) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code','access_denied','message','label_design.read capability is required')
    );
  END IF;

  SELECT to_jsonb(payload)
    INTO v_payload
    FROM public.shipment_label_payload_v payload
   WHERE payload.shipment_id = p_shipment_id
     AND (
       p_shipment_box_id IS NULL
       OR payload.shipment_box_id = p_shipment_box_id
     )
   ORDER BY payload.box_number NULLS FIRST
   LIMIT 1;

  IF v_payload IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','payload_not_found','message','Label payload not found'));
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'payload', v_payload);
END;
$function$;

REVOKE ALL ON FUNCTION public.label_designer_get_sample_payload(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.label_designer_get_sample_payload(uuid, uuid) TO anon, authenticated, service_role;

ALTER POLICY label_design_drafts_select ON public.label_design_drafts
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND ((SELECT public.label_designer_is_service_role_v1())
    OR (public.label_design_scope_in_reach_v1(scope_type, scope_id)
      AND public.user_has_capability_v1('label_design.read', scope_type, scope_id)))
);
ALTER POLICY label_design_drafts_insert ON public.label_design_drafts
WITH CHECK (
  organization_id = (SELECT public.current_user_org_id())
  AND ((SELECT public.label_designer_is_service_role_v1())
    OR (public.label_design_scope_in_reach_v1(scope_type, scope_id)
      AND public.user_has_capability_v1('label_design.write', scope_type, scope_id)))
);
ALTER POLICY label_design_drafts_update ON public.label_design_drafts
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND ((SELECT public.label_designer_is_service_role_v1())
    OR (public.label_design_scope_in_reach_v1(scope_type, scope_id)
      AND public.user_has_capability_v1('label_design.write', scope_type, scope_id)))
)
WITH CHECK (
  organization_id = (SELECT public.current_user_org_id())
  AND ((SELECT public.label_designer_is_service_role_v1())
    OR (public.label_design_scope_in_reach_v1(scope_type, scope_id)
      AND public.user_has_capability_v1('label_design.write', scope_type, scope_id)))
);
ALTER POLICY label_design_drafts_delete ON public.label_design_drafts
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND ((SELECT public.label_designer_is_service_role_v1())
    OR (public.label_design_scope_in_reach_v1(scope_type, scope_id)
      AND public.user_has_capability_v1('label_design.write', scope_type, scope_id)))
);

COMMIT;
