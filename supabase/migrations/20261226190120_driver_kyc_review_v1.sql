-- Let fleet staff review the identity and vehicle papers drivers send from the V2 app.
--
-- The app saves them in fieldops_v2_kyc_docs and fieldops_v2_vehicles, which no screen could review. The
-- app already shows "approved" and "take again"; its readback now returns the review instead of always "uploaded".
-- An approved document also becomes a verified driver_documents row, the record the rest of the Console reads.
-- Every review adds a driver_compliance_events row and a decision_log row.
--
-- Effective grants: EXECUTE to authenticated and service_role on the three new api functions and their public
-- functions, own tenant only: list needs fleet.read; opening a file and reviewing need fleet.write, and never for
-- your own papers. The file path is only returned to ui-resource-download, which signs a short-lived link.
-- resolve_fieldops_onboarding_readback_v1 keeps its grants, stated again below.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT ld.id, 'driver_kyc_review', 'Driver paper review', 'A person approved or refused a driver''s identity or vehicle paper.', 9320, FALSE, 'active'
FROM public.lookup_definitions ld
WHERE ld.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- Both kinds of paper in one shape, for the three functions below.
CREATE FUNCTION public.driver_kyc_submissions_v1(p_organization_id uuid)
RETURNS TABLE(id uuid, kind text, user_id uuid, doc_key text, storage_path text, status text, metadata jsonb,
  vehicle jsonb, created_at timestamptz, is_latest boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
  SELECT d.id, 'document', d.user_id, d.doc_key, d.storage_path, d.status, d.metadata, NULL::jsonb, d.created_at,
    row_number() OVER (PARTITION BY d.user_id, d.doc_key ORDER BY d.created_at DESC, d.id DESC) = 1
  FROM public.fieldops_v2_kyc_docs d WHERE d.organization_id = p_organization_id
  UNION ALL
  SELECT v.id, 'vehicle', v.user_id, 'istimara', v.istimara_storage_path, v.status, v.metadata,
    jsonb_build_object('plate', v.plate, 'vin', v.vin, 'year', v.year, 'model', v.model), v.created_at,
    row_number() OVER (PARTITION BY v.user_id ORDER BY v.created_at DESC, v.id DESC) = 1
  FROM public.fieldops_v2_vehicles v WHERE v.organization_id = p_organization_id;
$function$;
REVOKE ALL ON FUNCTION public.driver_kyc_submissions_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_list_driver_kyc_v1(p_driver_user_id uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
  v_limit constant integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_kyc_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('fleet.read', 'tenant', v_org);

  WITH submissions AS (
    SELECT s.*, CASE WHEN s.status IN ('approved', 'rejected') THEN s.status
        WHEN s.is_latest THEN 'pending' ELSE 'replaced' END AS state
    FROM public.driver_kyc_submissions_v1(v_org) s
    WHERE p_driver_user_id IS NULL OR s.user_id = p_driver_user_id
  ), page AS (
    SELECT * FROM submissions ORDER BY (state = 'pending') DESC, created_at DESC, id DESC LIMIT v_limit
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM submissions),
    'items', COALESCE(jsonb_agg(jsonb_build_object(
      'id', page.id, 'kind', page.kind, 'doc_key', page.doc_key, 'state', page.state,
      'driver_user_id', page.user_id,
      'driver_name', COALESCE(NULLIF(btrim(u.full_name), ''), u.email),
      'driver_code', dp.driver_code,
      'vehicle', page.vehicle,
      'submitted_at', page.created_at,
      'reviewed_at', page.metadata#>>'{review,reviewed_at}',
      'reviewed_by_name', COALESCE(NULLIF(btrim(r.full_name), ''), r.email),
      'reason', page.metadata#>>'{review,reason}',
      'expires_on', page.metadata#>>'{review,expires_on}',
      'is_own', page.user_id = auth.uid()
    ) ORDER BY (page.state = 'pending') DESC, page.created_at DESC, page.id DESC), '[]'::jsonb))
  INTO v_result
  FROM page
  LEFT JOIN public.users u ON u.id = page.user_id AND u.organization_id = v_org
  LEFT JOIN public.users r ON r.id::text = page.metadata#>>'{review,reviewed_by}' AND r.organization_id = v_org
  LEFT JOIN LATERAL (SELECT d.driver_code FROM public.driver_profiles d
    WHERE d.user_id = page.user_id AND d.organization_id = v_org LIMIT 1) dp ON TRUE;
  RETURN v_result;
END;
$function$;

-- For ui-resource-download only: it signs the link after this check passes for the caller.
CREATE FUNCTION public.ui_get_driver_kyc_file_v1(p_submission_id uuid)
RETURNS TABLE(organization_id uuid, storage_bucket text, storage_key text, mime_type text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_kyc_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('fleet.write', 'tenant', v_org);
  RETURN QUERY
    SELECT v_org, a.storage_bucket, a.storage_key, a.mime_type
    FROM public.driver_kyc_submissions_v1(v_org) s
    JOIN public.artifacts a ON a.organization_id = v_org AND a.storage_bucket = 'fieldops-evidence'
      AND a.storage_key = s.storage_path AND a.created_by_user_id = s.user_id
    WHERE s.id = p_submission_id
    LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'driver_kyc_file_not_found' USING ERRCODE = 'P0002';
  END IF;
END;
$function$;

CREATE FUNCTION public.review_driver_kyc_v1(p_submission_id uuid, p_decision text, p_reason text, p_expires_on date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor constant uuid := auth.uid();
  v_org constant uuid := public.current_user_org_id();
  v_reason constant text := NULLIF(btrim(p_reason), '');
  v_state constant text := CASE p_decision WHEN 'approve' THEN 'approved' WHEN 'refuse' THEN 'rejected' END;
  v_sub record;
  v_review jsonb;
  v_document_id uuid;
  v_event_id constant uuid := gen_random_uuid();
  v_correlation_id constant uuid := gen_random_uuid();
  v_details jsonb;
BEGIN
  IF v_actor IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_kyc_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('fleet.write', 'tenant', v_org);
  IF v_state IS NULL THEN
    RAISE EXCEPTION 'driver_kyc_decision_invalid' USING ERRCODE = '22023';
  END IF;
  IF length(v_reason) > 500 OR (v_state = 'rejected' AND v_reason IS NULL) THEN
    RAISE EXCEPTION 'driver_kyc_reason_required' USING ERRCODE = '22023';
  END IF;
  IF p_expires_on IS NOT NULL AND (v_state = 'rejected' OR p_expires_on <= CURRENT_DATE) THEN
    RAISE EXCEPTION 'driver_kyc_expiry_invalid' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.fieldops_v2_kyc_docs d WHERE d.id = p_submission_id AND d.organization_id = v_org FOR UPDATE;
  PERFORM 1 FROM public.fieldops_v2_vehicles v WHERE v.id = p_submission_id AND v.organization_id = v_org FOR UPDATE;
  SELECT * INTO v_sub FROM public.driver_kyc_submissions_v1(v_org) s WHERE s.id = p_submission_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'driver_kyc_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_sub.user_id = v_actor THEN
    RAISE EXCEPTION 'driver_kyc_own_papers' USING ERRCODE = '42501';
  END IF;
  IF v_sub.status IN ('approved', 'rejected') THEN
    -- The same person sending the same answer again is a retry.
    IF v_sub.status = v_state AND v_sub.metadata#>>'{review,reviewed_by}' = v_actor::text
       AND v_sub.metadata#>>'{review,reason}' IS NOT DISTINCT FROM v_reason
       AND v_sub.metadata#>>'{review,expires_on}' IS NOT DISTINCT FROM p_expires_on::text THEN
      RETURN jsonb_build_object('status', 'existing', 'id', v_sub.id, 'state', v_sub.status);
    END IF;
    RAISE EXCEPTION 'driver_kyc_already_reviewed' USING ERRCODE = '55000';
  END IF;
  IF NOT v_sub.is_latest THEN
    RAISE EXCEPTION 'driver_kyc_replaced' USING ERRCODE = '55000';
  END IF;

  IF v_state = 'approved' AND v_sub.kind = 'document' THEN
    INSERT INTO public.driver_documents(organization_id, user_id, doc_type, status, expires_at, verified_at,
      verified_by_user_id, artifact_id, metadata)
    VALUES (v_org, v_sub.user_id, CASE v_sub.doc_key WHEN 'licenseDoc' THEN 'driver_license' ELSE 'national_id' END,
      'verified', p_expires_on, now(), v_actor,
      (SELECT a.id FROM public.artifacts a WHERE a.organization_id = v_org AND a.storage_bucket = 'fieldops-evidence'
        AND a.storage_key = v_sub.storage_path AND a.created_by_user_id = v_sub.user_id LIMIT 1),
      jsonb_build_object('fieldops_kyc_submission_id', v_sub.id, 'doc_key', v_sub.doc_key))
    RETURNING driver_documents.id INTO v_document_id;
  END IF;

  v_review := jsonb_strip_nulls(jsonb_build_object('reviewed_by', v_actor, 'reviewed_at', now(), 'reason', v_reason,
    'expires_on', p_expires_on));
  UPDATE public.fieldops_v2_kyc_docs d SET status = v_state, metadata = d.metadata || jsonb_build_object('review', v_review)
  WHERE d.id = v_sub.id AND d.organization_id = v_org;
  UPDATE public.fieldops_v2_vehicles v SET status = v_state, metadata = v.metadata || jsonb_build_object('review', v_review)
  WHERE v.id = v_sub.id AND v.organization_id = v_org;

  v_details := jsonb_strip_nulls(jsonb_build_object('kyc_submission_id', v_sub.id, 'kind', v_sub.kind,
    'doc_key', v_sub.doc_key, 'driver_document_id', v_document_id, 'reason', v_reason, 'expires_on', p_expires_on,
    'correlation_id', v_correlation_id));
  INSERT INTO public.driver_compliance_events(id, organization_id, user_id, event_type, actor_user_id, actor_system, payload)
  VALUES (v_event_id, v_org, v_sub.user_id,
    CASE WHEN v_state = 'approved' THEN 'document_verified' ELSE 'document_rejected' END,
    v_actor, 'review_driver_kyc_v1', v_details);
  PERFORM public.enqueue_domain_event(v_org,
    CASE WHEN v_state = 'approved' THEN 'compliance.driver_document_verified' ELSE 'compliance.driver_document_rejected' END,
    'driver_kyc_submission', v_sub.id,
    v_details || jsonb_build_object('driver_user_id', v_sub.user_id, 'driver_compliance_event_id', v_event_id, 'requested_by', v_actor),
    v_correlation_id);
  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'driver_kyc_review',
    p_resource_type := 'driver_kyc_submission',
    p_resource_id := v_sub.id,
    p_decision_point := 'review',
    p_decision_outcome := v_state,
    p_performed_by_system := 'review_driver_kyc_v1',
    p_correlation_id := v_correlation_id,
    p_decision_inputs := v_details || jsonb_build_object('driver_user_id', v_sub.user_id, 'actor_user_id', v_actor),
    p_decision_reason := v_reason,
    p_settings_resolution_id := NULL);
  RETURN jsonb_build_object('status', 'recorded', 'id', v_sub.id, 'state', v_state);
END;
$function$;

CREATE FUNCTION api.ui_list_driver_kyc_v1(p_driver_user_id uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_list_driver_kyc_v1(p_driver_user_id, p_limit); $function$;
CREATE FUNCTION api.ui_get_driver_kyc_file_v1(p_submission_id uuid)
RETURNS TABLE(organization_id uuid, storage_bucket text, storage_key text, mime_type text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT * FROM public.ui_get_driver_kyc_file_v1(p_submission_id); $function$;
CREATE FUNCTION api.review_driver_kyc_v1(p_submission_id uuid, p_decision text, p_reason text DEFAULT NULL, p_expires_on date DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.review_driver_kyc_v1(p_submission_id, p_decision, p_reason, p_expires_on); $function$;

REVOKE ALL ON FUNCTION public.ui_list_driver_kyc_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_get_driver_kyc_file_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.review_driver_kyc_v1(uuid, text, text, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_list_driver_kyc_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_get_driver_kyc_file_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.review_driver_kyc_v1(uuid, text, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_list_driver_kyc_v1(uuid, integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_driver_kyc_file_v1(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_driver_kyc_v1(uuid, text, text, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_list_driver_kyc_v1(uuid, integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_get_driver_kyc_file_v1(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.review_driver_kyc_v1(uuid, text, text, date) TO authenticated, service_role;

-- Same as before, except that a reviewed paper reports the review and its reason.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_onboarding_readback_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_active_role TEXT := COALESCE(NULLIF(btrim(p_active_role), ''), 'driver');
  v_shift_id TEXT := NULLIF(btrim(COALESCE(p_context->>'shift_id', '')), '');
  v_docs JSONB := '[]'::jsonb;
  v_latest_doc JSONB := NULL;
  v_vehicle JSONB := NULL;
  v_vehicle_photos JSONB := NULL;
  v_cleaning JSONB := NULL;
  v_pre_shift JSONB := NULL;
  v_policy JSONB := '{}'::jsonb;
  v_policy_has_required_documents BOOLEAN := FALSE;
  v_required_documents TEXT[] := ARRAY[]::TEXT[];
  v_vehicle_photo_angles TEXT[] := ARRAY[]::TEXT[];
  v_docs_uploaded_count INT := 0;
  v_required_documents_satisfied_count INT := 0;
  v_vehicle_submitted BOOLEAN := FALSE;
  v_vehicle_photos_submitted BOOLEAN := FALSE;
  v_cleaning_cadence_hours INT := 24;
  v_cleaning_item_ids TEXT[] := ARRAY[]::TEXT[];
  v_cleaning_attested BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_onboarding_readback_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_onboarding_readback_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'tenant', v_org)
    INTO v_policy;
  IF v_policy IS NULL THEN
    SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'global', NULL)
      INTO v_policy;
  END IF;
  v_policy := COALESCE(v_policy, '{}'::jsonb);

  IF v_policy ? 'required_documents'
     AND jsonb_typeof(v_policy->'required_documents') = 'array' THEN
    v_policy_has_required_documents := TRUE;
    SELECT COALESCE(array_agg(doc_key), ARRAY[]::TEXT[])
      INTO v_required_documents
      FROM jsonb_array_elements_text(v_policy->'required_documents') AS doc_key;
  END IF;

  IF v_policy ? 'vehicle_photo_angles'
     AND jsonb_typeof(v_policy->'vehicle_photo_angles') = 'array' THEN
    SELECT COALESCE(array_agg(angle_key), ARRAY[]::TEXT[])
      INTO v_vehicle_photo_angles
      FROM jsonb_array_elements_text(v_policy->'vehicle_photo_angles') AS angle_key;
  END IF;

  IF COALESCE(v_policy->>'cleaning_cadence_hours', '') ~ '^[0-9]+$' THEN
    v_cleaning_cadence_hours := GREATEST(1, (v_policy->>'cleaning_cadence_hours')::INT);
  END IF;

  IF v_policy ? 'cleaning_items'
     AND jsonb_typeof(v_policy->'cleaning_items') = 'array' THEN
    SELECT COALESCE(array_agg(item_id), ARRAY[]::TEXT[])
      INTO v_cleaning_item_ids
      FROM (
        SELECT btrim(
                 CASE jsonb_typeof(item.value)
                   WHEN 'object' THEN COALESCE(item.value->>'id', '')
                   ELSE COALESCE(item.value #>> '{}', '')
                 END
               ) AS item_id
          FROM jsonb_array_elements(v_policy->'cleaning_items') AS item(value)
      ) normalized
     WHERE item_id <> '';
  END IF;

  WITH ranked_docs AS (
    SELECT
      d.*,
      dl.correlation_id,
      dl.decision_outcome,
      dl.decision_inputs,
      dl."timestamp" AS decided_at,
      row_number() OVER (
        PARTITION BY d.doc_key
        ORDER BY d.created_at DESC, d.id DESC
      ) AS rn
    FROM public.fieldops_v2_kyc_docs d
    JOIN public.decision_log dl
      ON dl.id = d.decision_log_id
     AND dl.organization_id = d.organization_id
     AND dl.decision_category = 'fieldops_kyc_doc'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
    WHERE d.organization_id = v_org
      AND d.user_id = v_user_id
  )
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'doc_id', id,
               'doc_key', doc_key,
               'status', status,
               'decision_log_id', decision_log_id,
               'state', CASE WHEN status IN ('approved', 'rejected') THEN status ELSE COALESCE(decision_outcome, status) END,
               'review_reason', metadata#>>'{review,reason}',
               'storage_path', storage_path,
               'correlation_id', correlation_id,
               'submitted_at', created_at,
               'decided_at', COALESCE((metadata#>>'{review,reviewed_at}')::timestamptz, decided_at)
             )
             ORDER BY created_at DESC, id DESC
           ),
           '[]'::jsonb
         )
    INTO v_docs
    FROM ranked_docs
   WHERE rn = 1;

  SELECT value
    INTO v_latest_doc
    FROM jsonb_array_elements(v_docs) value
   ORDER BY COALESCE(value->>'submitted_at', '') DESC, COALESCE(value->>'doc_id', '') DESC
   LIMIT 1;

  v_docs_uploaded_count := jsonb_array_length(v_docs);

  SELECT jsonb_build_object(
           'vehicle_id', v.id,
           'plate', v.plate,
           'vin', v.vin,
           'year', v.year,
           'model', v.model,
           'status', v.status,
           'state', CASE WHEN v.status IN ('approved', 'rejected') THEN v.status ELSE COALESCE(dl.decision_outcome, v.status) END,
           'review_reason', v.metadata#>>'{review,reason}',
           'decision_log_id', v.decision_log_id,
           'istimara_path', v.istimara_storage_path,
           'correlation_id', dl.correlation_id,
           'submitted_at', v.created_at,
           'decided_at', COALESCE((v.metadata#>>'{review,reviewed_at}')::timestamptz, dl."timestamp")
         )
    INTO v_vehicle
    FROM public.fieldops_v2_vehicles v
    JOIN public.decision_log dl
      ON dl.id = v.decision_log_id
     AND dl.organization_id = v.organization_id
     AND dl.decision_category = 'fieldops_kyc_vehicle'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   WHERE v.organization_id = v_org
     AND v.user_id = v_user_id
   ORDER BY v.created_at DESC, v.id DESC
   LIMIT 1;

  v_vehicle_submitted := COALESCE(v_vehicle->>'state', v_vehicle->>'status', '') IN ('submitted', 'uploaded', 'approved', 'verified', 'cleared');

  SELECT jsonb_build_object(
           'photo_set_id', p.id,
           'angle_paths', p.angle_paths,
           'captured_angle_ids', COALESCE((
             SELECT jsonb_agg(angle_key ORDER BY angle_key)
               FROM jsonb_object_keys(p.angle_paths) AS angle_key
           ), '[]'::jsonb),
           'photo_count', COALESCE((
             SELECT COUNT(*)::INT
               FROM jsonb_object_keys(p.angle_paths)
           ), 0),
           'state', COALESCE(dl.decision_outcome, p.status),
           'decision_log_id', p.decision_log_id,
           'correlation_id', dl.correlation_id,
           'submitted_at', p.created_at,
           'decided_at', dl."timestamp"
         )
    INTO v_vehicle_photos
    FROM public.fieldops_v2_vehicle_photos p
    JOIN public.decision_log dl
      ON dl.id = p.decision_log_id
     AND dl.organization_id = p.organization_id
     AND dl.decision_category = 'fieldops_vehicle_photos'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   WHERE p.organization_id = v_org
     AND p.user_id = v_user_id
   ORDER BY p.created_at DESC, p.id DESC
   LIMIT 1;

  IF cardinality(v_vehicle_photo_angles) > 0 THEN
    SELECT COALESCE(
             bool_and(
               COALESCE(v_vehicle_photos->'angle_paths'->>angle_key, '') <> ''
             ),
             FALSE
           )
      INTO v_vehicle_photos_submitted
      FROM unnest(v_vehicle_photo_angles) AS angle_key;
  END IF;

  v_vehicle_photos_submitted :=
    v_vehicle_photos_submitted
    AND COALESCE(v_vehicle_photos->>'state', '') IN ('submitted', 'uploaded', 'approved', 'verified', 'cleared');

  SELECT COUNT(*)::INT
    INTO v_required_documents_satisfied_count
    FROM unnest(v_required_documents) AS required_doc(doc_key)
   WHERE CASE required_doc.doc_key
           WHEN 'national_id' THEN EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v_docs) doc
              WHERE doc->>'doc_key' IN ('idDoc', 'iqamaDoc', 'national_id')
                AND COALESCE(doc->>'state', doc->>'status', '') IN ('uploaded', 'submitted', 'approved', 'verified', 'cleared')
           )
           WHEN 'driving_licence' THEN EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v_docs) doc
              WHERE doc->>'doc_key' IN ('licenseDoc', 'driving_licence')
                AND COALESCE(doc->>'state', doc->>'status', '') IN ('uploaded', 'submitted', 'approved', 'verified', 'cleared')
           )
           WHEN 'iqama' THEN EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v_docs) doc
              WHERE doc->>'doc_key' IN ('iqamaDoc', 'iqama')
                AND COALESCE(doc->>'state', doc->>'status', '') IN ('uploaded', 'submitted', 'approved', 'verified', 'cleared')
           )
           WHEN 'vehicle_registration' THEN v_vehicle_submitted
           WHEN 'vehicle_photos' THEN v_vehicle_photos_submitted
           ELSE EXISTS (
             SELECT 1
               FROM jsonb_array_elements(v_docs) doc
              WHERE doc->>'doc_key' = required_doc.doc_key
                AND COALESCE(doc->>'state', doc->>'status', '') IN ('uploaded', 'submitted', 'approved', 'verified', 'cleared')
           )
         END;

  SELECT jsonb_build_object(
           'check_id', c.id,
           'checked_ids', to_jsonb(c.checked_item_ids),
           'item_count', cardinality(c.checked_item_ids),
           'photo_path', c.photo_storage_path,
           'state', COALESCE(dl.decision_outcome, 'attested'),
           'decision_log_id', c.decision_log_id,
           'correlation_id', dl.correlation_id,
           'submitted_at', c.created_at,
           'decided_at', dl."timestamp"
         )
    INTO v_cleaning
    FROM public.fieldops_v2_cleaning_checks c
    JOIN public.decision_log dl
      ON dl.id = c.decision_log_id
     AND dl.organization_id = c.organization_id
     AND dl.decision_category = 'fieldops_cleaning_check'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   WHERE c.organization_id = v_org
     AND c.user_id = v_user_id
   ORDER BY c.created_at DESC, c.id DESC
   LIMIT 1;

  v_cleaning_attested :=
    COALESCE(v_cleaning->>'state', '') IN ('attested', 'cleared')
    AND COALESCE(v_cleaning->>'photo_path', '') <> ''
    AND CASE
          WHEN cardinality(v_cleaning_item_ids) > 0 THEN (
            SELECT COALESCE(
                     bool_and(COALESCE(v_cleaning->'checked_ids', '[]'::jsonb) ? item_key),
                     FALSE
                   )
              FROM unnest(v_cleaning_item_ids) AS item_key
          )
          ELSE COALESCE((v_cleaning->>'item_count')::INT, 0) > 0
        END
    AND COALESCE((v_cleaning->>'submitted_at')::TIMESTAMPTZ, '-infinity'::TIMESTAMPTZ)
      >= now() - make_interval(hours => v_cleaning_cadence_hours);

  SELECT jsonb_build_object(
           'pass_id', p.id,
           'shift_id', p.shift_id,
           'health_ok', p.health_ok,
           'state', COALESCE(dl.decision_outcome, CASE WHEN p.health_ok THEN 'cleared' ELSE 'blocked_health' END),
           'decision_log_id', p.decision_log_id,
           'correlation_id', dl.correlation_id,
           'submitted_at', p.created_at,
           'decided_at', dl."timestamp"
         )
    INTO v_pre_shift
    FROM public.fieldops_v2_pre_shift_passes p
    JOIN public.decision_log dl
      ON dl.id = p.decision_log_id
     AND dl.organization_id = p.organization_id
     AND dl.decision_category = 'fieldops_pre_shift_gate'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   WHERE p.organization_id = v_org
     AND p.user_id = v_user_id
     AND (v_shift_id IS NULL OR p.shift_id = v_shift_id)
   ORDER BY p.created_at DESC, p.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'active_role', v_active_role,
    'organization_id', v_org,
    'user_id', v_user_id,
    'shift_id', v_shift_id,
    'documents', v_docs,
    'latest_doc', v_latest_doc,
    'latest_vehicle', v_vehicle,
    'latest_vehicle_photos', v_vehicle_photos,
    'latest_cleaning', v_cleaning,
    'latest_pre_shift', v_pre_shift,
    'policy', COALESCE(v_policy, '{}'::jsonb),
    'requirements', jsonb_build_object(
      'docs_uploaded_count', v_docs_uploaded_count,
      'required_documents_count', cardinality(v_required_documents),
      'required_documents_satisfied_count', v_required_documents_satisfied_count,
      'docs_complete', v_policy_has_required_documents AND (
        cardinality(v_required_documents) = 0
        OR v_required_documents_satisfied_count = cardinality(v_required_documents)
      ),
      'vehicle_submitted', v_vehicle_submitted,
      'vehicle_photos_submitted', v_vehicle_photos_submitted,
      'required_vehicle_photo_count', cardinality(v_vehicle_photo_angles),
      'cleaning_attested', v_cleaning_attested,
      'required_cleaning_item_count', cardinality(v_cleaning_item_ids),
      'pre_shift_cleared', COALESCE(v_pre_shift->>'state', '') = 'cleared',
      'cleaning_required', NOT v_cleaning_attested
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_onboarding_readback_v1(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_onboarding_readback_v1(text, jsonb) TO authenticated, service_role;

COMMIT;
