BEGIN;
SET LOCAL lock_timeout = '30s';

DO $catalog$
DECLARE
  v_mismatch TEXT;
BEGIN
  SELECT string_agg(expected.signature, ', ' ORDER BY expected.signature)
    INTO v_mismatch
    FROM (VALUES
      ('public.resolve_route_stop_payment_terms_v1(uuid,uuid,uuid,uuid,numeric,text)', 'c84b1cb89d9633dae21f4093f3a0765f183df3ff9548816bcf006e0897ec803d'),
      ('public.assert_route_stop_completion_payload_v1(uuid,text,jsonb)', 'af43456f01cd4b071feabc3ddba295e343c0d23163950f10d623866262c611c0'),
      ('public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)', 'fe9a63301f722d7fb2647a250d417f484f661a79005520b2a1418ef87e210c87'),
      ('public.resolve_fieldops_tasks_v1(text,jsonb)', 'e5f5ded8f58389628a139cce7b76e5e7923cb312fb672a52c27b0bc58e293c45'),
      ('public.resolve_fieldops_cash_drop_v1(text,jsonb)', '9a85662bb318babdca7ca0151379f31b7499bd0e39113f696aa3fcc117d8bbc2'),
      ('public.resolve_fieldops_stop_detail_v1(uuid,text,jsonb)', '22af040ef1eb0c00eac0fa01df3a3b362f1853970ca716fdeae82c6922725861')
    ) AS expected(signature, digest)
    LEFT JOIN pg_catalog.pg_proc AS routine ON routine.oid = to_regprocedure(expected.signature)
   WHERE encode(sha256(convert_to(replace(routine.prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex')
         IS DISTINCT FROM expected.digest;
  IF v_mismatch IS NOT NULL THEN
    RAISE EXCEPTION 'FieldOps closeout currency migration requires the expected routine bodies: %', v_mismatch;
  END IF;
END;
$catalog$;

CREATE OR REPLACE FUNCTION public.resolve_route_stop_payment_terms_v1(
  p_organization_id UUID,
  p_client_id UUID,
  p_sender_id UUID,
  p_branch_id UUID,
  p_cod_amount NUMERIC,
  p_cod_currency TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_ctx JSONB := '{}'::jsonb;
  v_cod_policy_row RECORD;
  v_allowed_methods JSONB := '[]'::jsonb;
  v_currency TEXT := NULLIF(btrim(COALESCE(p_cod_currency, '')), '');
  v_payment_mode_label TEXT := NULL;
BEGIN
  IF p_organization_id IS NULL OR COALESCE(p_cod_amount, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  v_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', p_organization_id,
    'client_id', p_client_id,
    'sender_id', p_sender_id,
    'resource_id', p_branch_id
  ));

  SELECT *
    INTO v_cod_policy_row
    FROM public.resolve_cod_policy(v_ctx)
   LIMIT 1;

  IF FOUND AND jsonb_typeof(v_cod_policy_row.value) = 'object' THEN
    IF jsonb_typeof(v_cod_policy_row.value->'allowed_methods') = 'array' THEN
      SELECT COALESCE(jsonb_agg(lower(value) ORDER BY ordinality), '[]'::jsonb)
        INTO v_allowed_methods
        FROM jsonb_array_elements_text(v_cod_policy_row.value->'allowed_methods') WITH ORDINALITY AS methods(value, ordinality)
       WHERE NULLIF(btrim(COALESCE(value, '')), '') IS NOT NULL;
    END IF;

    IF v_cod_policy_row.value->'enabled' IS DISTINCT FROM 'false'::jsonb THEN
      v_currency := COALESCE(NULLIF(btrim(v_cod_policy_row.value->>'currency'), ''), v_currency);
    END IF;
  END IF;

  IF jsonb_typeof(v_allowed_methods) IS DISTINCT FROM 'array' OR jsonb_array_length(v_allowed_methods) = 0 THEN
    v_allowed_methods := '["cash"]'::jsonb;
  END IF;

  SELECT string_agg(
           COALESCE(lv.label, initcap(replace(methods.value, '_', ' '))),
           ' / '
           ORDER BY methods.ordinality
         )
    INTO v_payment_mode_label
    FROM jsonb_array_elements_text(v_allowed_methods) WITH ORDINALITY AS methods(value, ordinality)
    LEFT JOIN public.lookup_definitions ld
      ON ld.category = 'payment_collection_method'
    LEFT JOIN public.lookup_values lv
      ON lv.lookup_definition_id = ld.id
     AND lv.value = methods.value
     AND lv.status = 'active';

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'collection_required', TRUE,
    'expected_amount', p_cod_amount,
    'currency', COALESCE(v_currency, public.default_shipment_cod_currency_v1()),
    'allowed_methods', v_allowed_methods,
    'payment_mode_label', v_payment_mode_label
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_route_stop_payment_terms_v1(UUID, UUID, UUID, UUID, NUMERIC, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_route_stop_payment_terms_v1(UUID, UUID, UUID, UUID, NUMERIC, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.assert_route_stop_completion_payload_v1(
  p_route_stop_id UUID,
  p_completion_reason TEXT DEFAULT NULL,
  p_task_event_payload JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_stop public.route_stops%ROWTYPE;
  v_ship public.shipments%ROWTYPE;
  v_branch_id UUID := NULL;
  v_completion_reason TEXT := lower(NULLIF(btrim(COALESCE(p_completion_reason, '')), ''));
  v_completion_kind TEXT := NULL;
  v_box_source JSONB := '[]'::jsonb;
  v_box_number_source JSONB := '[]'::jsonb;
  v_box_id_text TEXT;
  v_box_number_text TEXT;
  v_uuid UUID;
  v_box_number INT;
  v_exception_meta JSONB := NULL;
  v_shipment_box_ids UUID[] := NULL;
  v_delivered_box_ids UUID[] := ARRAY[]::UUID[];
  v_delivered_box_numbers INT[] := ARRAY[]::INT[];
  v_total_box_count INT := 0;
  v_delivered_box_count INT := 0;
  v_payment_terms JSONB := NULL;
  v_payment_source JSONB := '{}'::jsonb;
  v_payment_outcome TEXT := NULL;
  v_payment_method TEXT := NULL;
  v_payment_receipt_context TEXT := NULL;
  v_payment_proof_artifact_ids JSONB := '[]'::jsonb;
  v_payment_signature_artifact_id UUID := NULL;
  v_expected_amount NUMERIC := NULL;
  v_collected_amount NUMERIC := NULL;
  v_variance_amount NUMERIC := NULL;
  v_currency TEXT := NULL;
  v_discrepancy_kind TEXT := NULL;
BEGIN
  IF p_route_stop_id IS NULL THEN
    RAISE EXCEPTION 'route_stop_finalize: route_stop_id is required' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(p_task_event_payload) IS DISTINCT FROM 'object' THEN
    p_task_event_payload := '{}'::jsonb;
  END IF;

  SELECT *
    INTO v_stop
    FROM public.route_stops
   WHERE id = p_route_stop_id
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route_stop_finalize: route_stop not found: %', p_route_stop_id
      USING ERRCODE = '23503';
  END IF;

  SELECT *
    INTO v_ship
    FROM public.shipments
   WHERE id = v_stop.shipment_id
     AND organization_id = v_stop.organization_id
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route_stop_finalize: shipment not found for route_stop %', p_route_stop_id
      USING ERRCODE = '23503';
  END IF;

  SELECT rr.branch_id
    INTO v_branch_id
    FROM public.route_runs rr
   WHERE rr.id = v_stop.route_run_id
   LIMIT 1;

  v_completion_kind := lower(NULLIF(btrim(COALESCE(
    NULLIF(p_task_event_payload->'delivery_completion'->>'completion_kind', ''),
    NULLIF(p_task_event_payload->'pod'->>'completion_kind', ''),
    NULLIF(p_task_event_payload->>'completion_kind', ''),
    NULLIF(
      CASE
        WHEN v_completion_reason = 'partial_delivery' THEN 'partial'
        ELSE ''
      END,
      ''
    )
  )), ''));

  IF v_completion_kind IS NULL THEN
    SELECT lv.metadata
      INTO v_exception_meta
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld
        ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'dispatch_exception_reason'
       AND lv.value = v_completion_reason
       AND lv.status = 'active'
     LIMIT 1;

    IF jsonb_typeof(v_exception_meta) = 'object' THEN
      v_completion_kind := lower(NULLIF(btrim(COALESCE(v_exception_meta->>'delivery_progress_kind', '')), ''));
    END IF;
  END IF;

  v_completion_kind := COALESCE(v_completion_kind, 'full');

  IF v_completion_kind = 'partial' THEN
    v_box_source := COALESCE(
      p_task_event_payload->'delivered_box_ids',
      p_task_event_payload->'box_ids',
      p_task_event_payload->'pod'->'delivered_box_ids',
      p_task_event_payload->'pod'->'box_ids',
      '[]'::jsonb
    );
    v_box_number_source := COALESCE(
      p_task_event_payload->'delivery_completion'->'delivered_box_numbers',
      p_task_event_payload->'delivered_box_numbers',
      p_task_event_payload->'pod'->'delivered_box_numbers',
      '[]'::jsonb
    );
  END IF;

  IF jsonb_typeof(v_box_source) <> 'array' THEN
    v_box_source := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(v_box_number_source) NOT IN ('array', 'string') THEN
    v_box_number_source := '[]'::jsonb;
  END IF;

  IF v_completion_kind = 'partial' THEN
    PERFORM public.ensure_shipment_boxes(v_ship.id, COALESCE(NULLIF(v_ship.box_count, 0), 1));

    SELECT array_agg(sb.id ORDER BY sb.box_number)
      INTO v_shipment_box_ids
      FROM public.shipment_boxes sb
     WHERE sb.shipment_id = v_ship.id;

    v_total_box_count := COALESCE(array_length(v_shipment_box_ids, 1), 0);

    FOR v_box_id_text IN
      SELECT value
        FROM jsonb_array_elements_text(v_box_source) AS box_ids(value)
    LOOP
      BEGIN
        v_uuid := NULLIF(btrim(COALESCE(v_box_id_text, '')), '')::uuid;
      EXCEPTION
        WHEN others THEN
          v_uuid := NULL;
      END;

      IF v_uuid IS NOT NULL THEN
        v_delivered_box_ids := array_append(v_delivered_box_ids, v_uuid);
      END IF;
    END LOOP;

    IF array_length(v_delivered_box_ids, 1) IS NOT NULL THEN
      SELECT array_agg(DISTINCT x)
        INTO v_delivered_box_ids
        FROM unnest(v_delivered_box_ids) AS x;
    ELSE
      v_delivered_box_ids := NULL;
    END IF;

    IF jsonb_typeof(v_box_number_source) = 'array' THEN
      FOR v_box_number_text IN
        SELECT value
          FROM jsonb_array_elements_text(v_box_number_source) AS box_numbers(value)
      LOOP
        BEGIN
          v_box_number := NULLIF(btrim(COALESCE(v_box_number_text, '')), '')::INT;
        EXCEPTION
          WHEN others THEN
            v_box_number := NULL;
        END;

        IF v_box_number IS NULL OR v_box_number <= 0 THEN
          RAISE EXCEPTION 'route_stop_finalize: delivered_box_numbers must contain positive integers' USING ERRCODE = '23514';
        END IF;

        IF NOT (v_box_number = ANY (v_delivered_box_numbers)) THEN
          v_delivered_box_numbers := array_append(v_delivered_box_numbers, v_box_number);
        END IF;
      END LOOP;
    ELSIF jsonb_typeof(v_box_number_source) = 'string' THEN
      FOR v_box_number_text IN
        SELECT token
          FROM regexp_split_to_table(COALESCE(v_box_number_source #>> '{}', ''), '[,\s]+') AS token
         WHERE NULLIF(btrim(token), '') IS NOT NULL
      LOOP
        BEGIN
          v_box_number := NULLIF(btrim(COALESCE(v_box_number_text, '')), '')::INT;
        EXCEPTION
          WHEN others THEN
            v_box_number := NULL;
        END;

        IF v_box_number IS NULL OR v_box_number <= 0 THEN
          RAISE EXCEPTION 'route_stop_finalize: delivered_box_numbers must contain positive integers' USING ERRCODE = '23514';
        END IF;

        IF NOT (v_box_number = ANY (v_delivered_box_numbers)) THEN
          v_delivered_box_numbers := array_append(v_delivered_box_numbers, v_box_number);
        END IF;
      END LOOP;
    END IF;

    IF array_length(v_delivered_box_numbers, 1) IS NULL THEN
      v_delivered_box_numbers := NULL;
    END IF;

    IF array_length(v_delivered_box_ids, 1) IS NULL AND array_length(v_delivered_box_numbers, 1) IS NOT NULL THEN
      SELECT array_agg(sb.id ORDER BY sb.box_number)
        INTO v_delivered_box_ids
        FROM public.shipment_boxes sb
       WHERE sb.shipment_id = v_ship.id
         AND sb.box_number = ANY (v_delivered_box_numbers);

      IF COALESCE(array_length(v_delivered_box_ids, 1), 0) <> array_length(v_delivered_box_numbers, 1) THEN
        RAISE EXCEPTION 'route_stop_finalize: delivered_box_numbers must belong to shipment %', v_ship.id
          USING ERRCODE = '23514';
      END IF;
    END IF;

    IF array_length(v_delivered_box_ids, 1) IS NULL THEN
      RAISE EXCEPTION 'route_stop_finalize: partial_delivery requires delivered_box_ids or delivered_box_numbers'
        USING ERRCODE = '23514';
    END IF;

    v_delivered_box_count := array_length(v_delivered_box_ids, 1);
    IF v_total_box_count < 2 OR v_delivered_box_count >= v_total_box_count THEN
      RAISE EXCEPTION 'route_stop_finalize: partial_delivery requires a strict subset of shipment boxes (shipment box_count=% delivered=%)',
        v_total_box_count,
        v_delivered_box_count
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_payment_terms := public.resolve_route_stop_payment_terms_v1(
    v_stop.organization_id,
    v_stop.client_id,
    v_ship.sender_id,
    v_branch_id,
    v_ship.cod_amount,
    v_ship.cod_currency
  );

  IF jsonb_typeof(p_task_event_payload->'payment_collection') = 'object' THEN
    v_payment_source := p_task_event_payload->'payment_collection';
  ELSIF jsonb_typeof(p_task_event_payload #> '{delivery_completion,payment_collection}') = 'object' THEN
    v_payment_source := p_task_event_payload #> '{delivery_completion,payment_collection}';
  END IF;

  v_payment_outcome := lower(NULLIF(btrim(COALESCE(
    v_payment_source->>'outcome',
    p_task_event_payload->>'payment_outcome',
    ''
  )), ''));
  v_payment_method := lower(NULLIF(btrim(COALESCE(
    v_payment_source->>'method',
    p_task_event_payload->>'payment_method',
    ''
  )), ''));
  v_payment_receipt_context := NULLIF(btrim(COALESCE(
    v_payment_source->>'receipt_context',
    p_task_event_payload->>'payment_receipt_context',
    ''
  )), '');

  BEGIN
    v_collected_amount := NULLIF(btrim(COALESCE(
      v_payment_source->>'collected_amount',
      p_task_event_payload->>'payment_amount',
      ''
    )), '')::numeric;
  EXCEPTION
    WHEN others THEN
      v_collected_amount := NULL;
  END;

  IF jsonb_typeof(v_payment_source->'proof_artifact_ids') = 'array' THEN
    v_payment_proof_artifact_ids := v_payment_source->'proof_artifact_ids';
  ELSIF jsonb_typeof(p_task_event_payload->'artifact_ids') = 'array' THEN
    v_payment_proof_artifact_ids := p_task_event_payload->'artifact_ids';
  END IF;

  BEGIN
    v_payment_signature_artifact_id := NULLIF(btrim(COALESCE(
      v_payment_source->>'signature_artifact_id',
      p_task_event_payload->>'signature_artifact_id',
      ''
    )), '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_payment_signature_artifact_id := NULL;
  END;

  IF v_payment_terms IS NULL THEN
    IF v_payment_source <> '{}'::jsonb
       OR v_payment_outcome IS NOT NULL
       OR v_payment_method IS NOT NULL
       OR v_collected_amount IS NOT NULL
       OR v_payment_receipt_context IS NOT NULL
    THEN
      RAISE EXCEPTION 'route_stop_finalize: payment_collection is only allowed for COD stops'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    v_payment_outcome := COALESCE(v_payment_outcome, 'collected');
    v_currency := v_payment_terms->>'currency';

    BEGIN
      v_expected_amount := NULLIF(btrim(COALESCE(v_payment_terms->>'expected_amount', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_expected_amount := NULL;
    END;
    v_expected_amount := COALESCE(v_expected_amount, v_ship.cod_amount);

    IF v_payment_outcome NOT IN ('collected', 'refused') THEN
      RAISE EXCEPTION 'route_stop_finalize: unsupported payment outcome %', v_payment_outcome
        USING ERRCODE = '23514';
    END IF;

    IF v_payment_outcome = 'collected' THEN
      IF v_payment_method IS NULL THEN
        RAISE EXCEPTION 'route_stop_finalize: payment_method is required when COD is collected'
          USING ERRCODE = '23514';
      END IF;

      IF jsonb_typeof(v_payment_terms->'allowed_methods') <> 'array'
         OR NOT EXISTS (
           SELECT 1
             FROM jsonb_array_elements_text(v_payment_terms->'allowed_methods') AS methods(value)
            WHERE lower(methods.value) = v_payment_method
         )
      THEN
        RAISE EXCEPTION 'route_stop_finalize: payment_method % is not allowed for this COD stop', v_payment_method
          USING ERRCODE = '23514';
      END IF;

      IF v_collected_amount IS NULL OR v_collected_amount <= 0 THEN
        RAISE EXCEPTION 'route_stop_finalize: payment_amount must be greater than zero when COD is collected'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      v_payment_method := NULL;
      v_collected_amount := 0;
    END IF;

    v_variance_amount := COALESCE(v_expected_amount, 0) - COALESCE(v_collected_amount, 0);
    v_discrepancy_kind := CASE
      WHEN v_payment_outcome = 'refused' THEN 'refused'
      WHEN v_variance_amount > 0 THEN 'shortfall'
      WHEN v_variance_amount < 0 THEN 'over_collection'
      ELSE 'matched'
    END;

    v_payment_source := jsonb_strip_nulls(jsonb_build_object(
      'required', TRUE,
      'outcome', v_payment_outcome,
      'method', v_payment_method,
      'expected_amount', v_expected_amount,
      'collected_amount', v_collected_amount,
      'variance_amount', v_variance_amount,
      'has_discrepancy', (v_payment_outcome = 'refused' OR COALESCE(v_variance_amount, 0) <> 0),
      'discrepancy_kind', v_discrepancy_kind,
      'currency', v_currency,
      'allowed_methods', v_payment_terms->'allowed_methods',
      'payment_mode_label', v_payment_terms->>'payment_mode_label',
      'receipt_context', v_payment_receipt_context,
      'proof_artifact_ids', v_payment_proof_artifact_ids,
      'proof_artifact_count', CASE
        WHEN jsonb_typeof(v_payment_proof_artifact_ids) = 'array' THEN jsonb_array_length(v_payment_proof_artifact_ids)
        ELSE NULL
      END,
      'signature_artifact_id', v_payment_signature_artifact_id
    ));
  END IF;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'completion_kind', v_completion_kind,
      'delivered_box_ids', to_jsonb(v_delivered_box_ids),
      'delivered_box_numbers', to_jsonb(v_delivered_box_numbers),
      'delivered_box_count', v_delivered_box_count,
      'total_box_count', v_total_box_count,
      'remaining_box_count', CASE
        WHEN v_completion_kind = 'partial' THEN GREATEST(v_total_box_count - v_delivered_box_count, 0)
        ELSE NULL
      END,
      'payment_collection', CASE
        WHEN v_payment_terms IS NULL THEN NULL
        ELSE v_payment_source
      END
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_route_stop_completion_payload_v1(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_route_stop_completion_payload_v1(UUID, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_proof_v1(
  p_stop_id UUID,
  p_outcome TEXT,
  p_evidence JSONB,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_outcome TEXT := lower(btrim(COALESCE(p_outcome, '')));
  v_stop public.route_stops%ROWTYPE;
  v_existing UUID;
  v_meta JSONB;
  v_prev_status TEXT;
  v_new_status TEXT;
  v_decision_id UUID;
  v_proof JSONB;
  v_method TEXT;
  v_methods TEXT[];
  v_required_artifact_kind TEXT;
  v_evidence JSONB := '{}'::jsonb;
  v_artifact_ids JSONB := '[]'::jsonb;
  v_artifact_count INT := 0;
  v_handover_mode TEXT;
  v_signature_artifact_id UUID;
  v_valid_artifact_count INT := 0;
  v_scan_codes TEXT[] := ARRAY[]::text[];
  v_expected_scan_codes TEXT[] := ARRAY[]::text[];
  v_scan_code_count INT := 0;
  v_expected_scan_code_count INT := 0;
  v_had_shipment_boxes BOOLEAN := FALSE;
  v_scan_used_shipment_fallback BOOLEAN := FALSE;
  v_delivered_box_ids JSONB := '[]'::jsonb;
  v_delivered_box_numbers JSONB := '[]'::jsonb;
  v_otp_code TEXT := NULL;
  v_expected_otp TEXT := NULL;

  v_route_driver_user_id UUID;
  v_branch_id UUID;
  v_route_run_status TEXT;
  v_shipment_id UUID;
  v_sender_id UUID;
  v_tracking_number TEXT;
  v_box_count INT;
  v_shipment_metadata JSONB := '{}'::jsonb;
  v_cod_amount NUMERIC;
  v_cod_currency TEXT;
  v_task_id UUID;
  v_task_assigned_to UUID;
  v_task_event_id UUID;
  v_task_create RECORD;
  v_task_assign RECORD;
  v_status_reason TEXT := NULL;
  v_transition_payload JSONB := '{}'::jsonb;
  v_payment_terms JSONB := NULL;
  v_payment_method TEXT := NULL;
  v_payment_amount NUMERIC := NULL;
  v_payment_currency TEXT := NULL;
  v_payment_receipt_context TEXT := NULL;
  v_payment_expected_amount NUMERIC := NULL;
  v_payment_collection_patch JSONB := '{}'::jsonb;
  v_closeout RECORD;
  v_replay_shipment_action_id UUID;

  v_prev_claims TEXT := COALESCE(current_setting('request.jwt.claims', true), '');
  v_prev_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_prev_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_service_claims JSONB := '{}'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF p_stop_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1 requires stop_id' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_outcome NOT IN ('delivered', 'failed', 'partial') THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: invalid outcome %', p_outcome USING ERRCODE = '22023';
  END IF;
  v_evidence := COALESCE(p_evidence, '{}'::jsonb);
  IF jsonb_typeof(v_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: evidence must be a JSON object' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_stop
    FROM public.route_stops
   WHERE id = p_stop_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: stop % not found', p_stop_id USING ERRCODE = '22023';
  END IF;
  IF v_stop.organization_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: stop % outside tenant scope', p_stop_id USING ERRCODE = '42501';
  END IF;

  SELECT
    rr.driver_user_id,
    rr.branch_id,
    rr.status,
    s.id,
    s.sender_id,
    s.tracking_number,
    s.box_count,
    COALESCE(s.metadata, '{}'::jsonb),
    s.cod_amount,
    s.cod_currency
    INTO
      v_route_driver_user_id,
      v_branch_id,
      v_route_run_status,
      v_shipment_id,
      v_sender_id,
      v_tracking_number,
      v_box_count,
      v_shipment_metadata,
      v_cod_amount,
      v_cod_currency
    FROM public.route_runs rr
    JOIN public.shipments s
      ON s.id = v_stop.shipment_id
     AND s.organization_id = v_stop.organization_id
   WHERE rr.id = v_stop.route_run_id
     AND rr.organization_id = v_stop.organization_id
   LIMIT 1;

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: shipment readback unavailable for stop %', p_stop_id
      USING ERRCODE = '23503';
  END IF;
  IF v_route_driver_user_id IS DISTINCT FROM v_user_id THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: stop % is not assigned to current Mobile V2 driver', p_stop_id
      USING ERRCODE = '42501';
  END IF;

  v_meta := COALESCE(v_stop.metadata, '{}'::jsonb);
  SELECT COALESCE(array_agg(method), ARRAY[]::text[])
    INTO v_methods
    FROM regexp_split_to_table(lower(COALESCE(v_evidence->>'pod_methods', '')), '[^a-z0-9_]+') AS method
   WHERE method <> '';

  -- Read the stop's OTP requirement and verified proof before looking up a decision.
  IF 'otp' = ANY(v_methods)
     OR v_evidence ? 'otp_code'
     OR v_meta #> '{proof,otp}' = 'true'::jsonb
     OR (v_outcome IN ('delivered', 'partial')
         AND public.fieldops_v2_stop_otp_required_v1(v_shipment_metadata, v_meta, NULL)) THEN
    v_otp_code := regexp_replace(COALESCE(v_evidence->>'otp_code', ''), '\D', '', 'g');
    v_expected_otp := regexp_replace(COALESCE(
      NULLIF(v_meta->>'otp_code', ''),
      NULLIF(v_meta #>> '{otp,code}', ''),
      NULLIF(v_meta->>'recipient_otp', ''),
      NULLIF(v_shipment_metadata->>'otp_code', ''),
      NULLIF(v_shipment_metadata #>> '{otp,code}', ''),
      NULLIF(v_shipment_metadata->>'recipient_otp', ''),
      ''
    ), '\D', '', 'g');
    IF v_otp_code = '' OR v_otp_code IS DISTINCT FROM v_expected_otp THEN
      RAISE EXCEPTION 'submit_fieldops_proof_v1: otp POD proof did not match backend OTP'
        USING ERRCODE = '23514';
    END IF;
    v_evidence := v_evidence - 'otp_code';
    v_evidence := jsonb_set(
      v_evidence,
      '{otp}',
      (
        CASE
          WHEN jsonb_typeof(v_evidence->'otp') = 'object'
            THEN (v_evidence->'otp') - 'code' - 'value' - 'otp_code'
          ELSE '{}'::jsonb
        END
      ) || jsonb_build_object(
        'entered', TRUE,
        'verified', TRUE,
        'code_length', length(v_otp_code)
      ),
      TRUE
    );
  END IF;

  SELECT d.id INTO v_existing
    FROM public.decision_log d
   WHERE d.organization_id = v_org
     AND d.decision_category = 'fieldops_proof'
     AND d.correlation_id = p_idempotency_key
     AND d.resource_type = 'route_stop'
     AND d.resource_id = v_stop.id
     AND d.decision_inputs->>'actor_user_id' = v_user_id::text
     AND (v_otp_code IS NOT NULL OR d.decision_inputs #> '{proof,otp}' IS DISTINCT FROM 'true'::jsonb)
   ORDER BY d.timestamp DESC
   LIMIT 1;
  IF v_existing IS NOT NULL THEN
    SELECT te.id, t.id
      INTO v_task_event_id, v_task_id
      FROM public.task_events te
      JOIN public.tasks t
        ON t.id = te.task_id
      JOIN public.task_types tt
        ON tt.id = t.task_type_id
     WHERE t.organization_id = v_org
       AND t.resource_type = 'route_stop'
       AND t.resource_id = p_stop_id
       AND tt.organization_id = v_org
       AND tt.key = 'route_stop_execute'
       AND te.idempotency_key = 'fieldops_proof:' || p_idempotency_key::text
     ORDER BY te.created_at DESC
     LIMIT 1;

    SELECT sa.shipment_id, sa.id
      INTO v_shipment_id, v_replay_shipment_action_id
      FROM public.shipment_actions sa
     WHERE sa.organization_id = v_org
       AND sa.action_data->>'task_event_id' = v_task_event_id::text
     ORDER BY sa.timestamp DESC, sa.created_at DESC
     LIMIT 1;

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'stop_id', p_stop_id,
      'task_id', v_task_id,
      'task_event_id', v_task_event_id,
      'shipment_id', v_shipment_id,
      'shipment_action_id', v_replay_shipment_action_id
    ));
  END IF;

  v_prev_status := lower(COALESCE(NULLIF(btrim(v_meta->>'status'), ''), 'pending'));
  IF v_prev_status NOT IN ('pending', 'open', 'en_route', 'arrived') THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: stop is in terminal state %', v_prev_status USING ERRCODE = 'P0001';
  END IF;

  SELECT t.id, t.assigned_to
    INTO v_task_id, v_task_assigned_to
    FROM public.tasks t
    JOIN public.task_types tt
      ON tt.id = t.task_type_id
   WHERE t.organization_id = v_org
     AND t.resource_type = 'route_stop'
     AND t.resource_id = v_stop.id
     AND tt.organization_id = v_org
     AND tt.key = 'route_stop_execute'
     AND lower(COALESCE(t.status, '')) NOT IN ('completed', 'cancelled', 'canceled')
     AND (t.assigned_to IS NULL OR t.assigned_to = v_user_id)
   ORDER BY
     CASE WHEN t.assigned_to = v_user_id THEN 0 ELSE 1 END,
     t.created_at DESC,
     t.id DESC
   LIMIT 1;

  IF v_task_id IS NULL THEN
    IF lower(COALESCE(v_route_run_status, '')) IN ('completed', 'cancelled', 'canceled', 'closed') THEN
      RAISE EXCEPTION 'submit_fieldops_proof_v1: route_stop_execute task required for canonical closeout of stop %', p_stop_id
        USING ERRCODE = '23503';
    END IF;

    v_service_claims := COALESCE(NULLIF(v_prev_claims, '')::jsonb, '{}'::jsonb);
    IF jsonb_typeof(v_service_claims) IS DISTINCT FROM 'object' THEN
      v_service_claims := '{}'::jsonb;
    END IF;
    v_service_claims := (v_service_claims - 'sub') || jsonb_build_object('role', 'service_role');

    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', v_service_claims::text, true);

    BEGIN
      SELECT *
        INTO v_task_create
        FROM public.create_task_system_v1(
          jsonb_build_object(
            'task_type_key', 'route_stop_execute',
            'resource_type', 'route_stop',
            'resource_id', v_stop.id,
            'context', jsonb_strip_nulls(jsonb_build_object(
              'organization_id', v_org,
              'route_run_id', v_stop.route_run_id,
              'route_stop_id', v_stop.id,
              'shipment_id', v_shipment_id,
              'client_id', v_stop.client_id,
              'sender_id', v_sender_id,
              'branch_id', v_branch_id,
              'driver_user_id', v_user_id
            )),
            'idempotency_key', format('fieldops-mobile-v2:route-stop-task:%s:%s', v_stop.route_run_id, v_stop.id),
            'metadata', jsonb_strip_nulls(jsonb_build_object(
              'route_run_id', v_stop.route_run_id,
              'route_stop_id', v_stop.id,
              'shipment_id', v_shipment_id,
              'mobile_v2_task_sync', TRUE
            )),
            'actor_system', 'fieldops_mobile_v2_task_sync'
          )
        )
       LIMIT 1;

      v_task_id := v_task_create.task_id;
      IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: route_stop_execute task sync failed for stop %', p_stop_id
          USING ERRCODE = '23503';
      END IF;

      SELECT *
        INTO v_task_assign
        FROM public.assign_task_system_v1(
          v_task_id,
          v_user_id,
          format('fieldops-mobile-v2:assign-route-stop-task:%s:%s', v_stop.route_run_id, v_stop.id),
          'Mobile V2 canonical closeout task sync',
          'fieldops_mobile_v2_task_sync'
        )
       LIMIT 1;
      IF v_task_assign.task_id IS NULL THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: route_stop_execute task assignment failed for stop %', p_stop_id
          USING ERRCODE = '23503';
      END IF;
      v_task_assigned_to := v_user_id;

      PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
      PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
      PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    EXCEPTION
      WHEN others THEN
        PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
        PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        RAISE;
    END;
  ELSIF v_task_assigned_to IS NULL THEN
    v_service_claims := COALESCE(NULLIF(v_prev_claims, '')::jsonb, '{}'::jsonb);
    IF jsonb_typeof(v_service_claims) IS DISTINCT FROM 'object' THEN
      v_service_claims := '{}'::jsonb;
    END IF;
    v_service_claims := (v_service_claims - 'sub') || jsonb_build_object('role', 'service_role');

    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', v_service_claims::text, true);
    BEGIN
      SELECT *
        INTO v_task_assign
        FROM public.assign_task_system_v1(
          v_task_id,
          v_user_id,
          format('fieldops-mobile-v2:assign-existing-route-stop-task:%s:%s', v_stop.route_run_id, v_stop.id),
          'Mobile V2 canonical closeout task assignment sync',
          'fieldops_mobile_v2_task_sync'
        )
       LIMIT 1;
      IF v_task_assign.task_id IS NULL THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: route_stop_execute task assignment failed for stop %', p_stop_id
          USING ERRCODE = '23503';
      END IF;
      v_task_assigned_to := v_user_id;

      PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
      PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
      PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    EXCEPTION
      WHEN others THEN
        PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
        PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        RAISE;
    END;
  END IF;

  v_new_status := CASE v_outcome
    WHEN 'delivered' THEN 'done'
    WHEN 'failed' THEN 'failed'
    WHEN 'partial' THEN 'partial'
  END;

  v_proof := CASE
    WHEN jsonb_typeof(v_meta->'proof') = 'object' THEN v_meta->'proof'
    ELSE '{}'::jsonb
  END;

  IF jsonb_typeof(v_evidence->'artifact_ids') = 'array' THEN
    v_artifact_ids := v_evidence->'artifact_ids';
  ELSIF jsonb_typeof(v_evidence #> '{pod,artifact_ids}') = 'array' THEN
    v_artifact_ids := v_evidence #> '{pod,artifact_ids}';
  ELSE
    v_artifact_ids := '[]'::jsonb;
  END IF;

  IF lower(v_stop.stop_kind) = 'delivery' AND v_outcome IN ('delivered', 'partial') THEN
    v_handover_mode := lower(COALESCE(
      NULLIF(btrim(v_evidence->>'handover_mode'), ''),
      NULLIF(btrim(v_evidence #>> '{pod,handover_mode}'), '')
    ));

    IF v_handover_mode IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'delivery_handover_mode'
        AND lower(lv.value) = v_handover_mode
        AND COALESCE(lv.status, 'active') = 'active'
        AND (lv.effective_from IS NULL OR lv.effective_from <= now())
        AND (lv.effective_until IS NULL OR lv.effective_until > now())
    ) THEN
      RAISE EXCEPTION 'Select an available handover mode to complete the delivery'
        USING ERRCODE = '23514',
          DETAIL = 'fieldops_handover_mode_invalid',
          HINT = 'Refresh the stop and select a handover mode again.';
    END IF;

    IF v_handover_mode IS NOT NULL THEN
      BEGIN
        v_signature_artifact_id := COALESCE(
          NULLIF(btrim(v_evidence->>'signature_artifact_id'), ''),
          NULLIF(btrim(v_evidence #>> '{pod,signature_artifact_id}'), '')
        )::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Capture the delivery signature again' USING ERRCODE = '23514';
      END;

      IF v_signature_artifact_id IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM public.artifacts a
          WHERE a.id = v_signature_artifact_id
            AND a.organization_id = v_org
            AND lower(COALESCE(a.metadata->>'artifact_kind', '')) = 'signature'
            AND a.metadata->>'route_stop_id' = v_stop.id::text
        ) THEN
          RAISE EXCEPTION 'Capture the delivery signature again' USING ERRCODE = '23514';
        END IF;

        IF NOT (v_artifact_ids ? v_signature_artifact_id::text) THEN
          v_artifact_ids := v_artifact_ids || jsonb_build_array(v_signature_artifact_id);
        END IF;
      END IF;
    END IF;
  END IF;

  SELECT COUNT(DISTINCT artifact_id.value)::int
    INTO v_artifact_count
    FROM jsonb_array_elements_text(v_artifact_ids) AS artifact_id(value)
   WHERE btrim(artifact_id.value) <> '';

  IF v_artifact_count > 0 THEN
    IF EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(v_artifact_ids) AS artifact_id(value)
       WHERE btrim(artifact_id.value) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_proof_v1: artifact_ids must be UUID values'
        USING ERRCODE = '22023';
    END IF;

    SELECT COUNT(DISTINCT a.id)::int
      INTO v_valid_artifact_count
      FROM jsonb_array_elements_text(v_artifact_ids) AS artifact_id(value)
      JOIN public.artifacts a
        ON a.id = artifact_id.value::uuid
       AND a.organization_id = v_org;

    IF v_valid_artifact_count <> v_artifact_count THEN
      RAISE EXCEPTION 'submit_fieldops_proof_v1: artifact_ids must reference current-tenant registered artifacts'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_outcome IN ('delivered', 'partial') THEN
    IF COALESCE(array_length(v_methods, 1), 0) = 0 THEN
      v_methods := ARRAY['scan', 'photo', 'sig'];
    END IF;
    IF v_otp_code IS NOT NULL AND NOT ('otp' = ANY(v_methods)) THEN
      v_methods := array_append(v_methods, 'otp');
    END IF;
    IF v_artifact_count = 0 AND v_methods && ARRAY['photo', 'sig', 'id']::text[] THEN
      RAISE EXCEPTION 'submit_fieldops_proof_v1: registered POD artifact_ids are required for photo/signature/id proof'
        USING ERRCODE = '23514';
    END IF;

    FOREACH v_method IN ARRAY v_methods LOOP
      v_required_artifact_kind := CASE v_method
        WHEN 'photo' THEN 'photo'
        WHEN 'sig' THEN 'signature'
        WHEN 'id' THEN 'identity'
        ELSE NULL
      END;
      IF v_required_artifact_kind IS NOT NULL AND NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements_text(v_artifact_ids) AS artifact_id(value)
          JOIN public.artifacts a
            ON a.id = artifact_id.value::uuid
           AND a.organization_id = v_org
         WHERE lower(COALESCE(a.metadata->>'artifact_kind', '')) = v_required_artifact_kind
           AND COALESCE(a.metadata->>'route_stop_id', '') = v_stop.id::text
         LIMIT 1
      ) THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: % POD proof requires a matching current-stop artifact', v_method
          USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF 'scan' = ANY(v_methods) THEN
      SELECT COALESCE(array_agg(DISTINCT btrim(scan_code.value)), ARRAY[]::text[])
        INTO v_scan_codes
        FROM (
          SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(v_evidence #> '{scan,codes}') = 'array'
              THEN v_evidence #> '{scan,codes}'
              ELSE '[]'::jsonb
            END
          ) AS value
          UNION ALL
          SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(v_evidence->'scan_codes') = 'array'
              THEN v_evidence->'scan_codes'
              ELSE '[]'::jsonb
            END
          ) AS value
          UNION ALL
          SELECT v_evidence->>'scan_code' AS value
        ) AS scan_code
       WHERE btrim(COALESCE(scan_code.value, '')) <> '';

      IF COALESCE(array_length(v_scan_codes, 1), 0) = 0 THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: scan POD proof requires backend barcode readback codes'
          USING ERRCODE = '23514';
      END IF;

      SELECT EXISTS (
        SELECT 1
          FROM public.shipment_boxes sb
         WHERE sb.shipment_id = v_shipment_id
           AND sb.organization_id = v_org
      )
        INTO v_had_shipment_boxes;

      PERFORM 1
        FROM public.ensure_shipment_boxes(v_shipment_id, GREATEST(COALESCE(v_box_count, 1), 1));

      SELECT COALESCE(array_agg(sb.barcode ORDER BY sb.box_number), ARRAY[]::text[])
        INTO v_expected_scan_codes
        FROM public.shipment_boxes sb
       WHERE sb.shipment_id = v_shipment_id
         AND sb.organization_id = v_org;

      IF NOT v_had_shipment_boxes
         AND GREATEST(COALESCE(v_box_count, 1), 1) = 1
         AND NULLIF(btrim(COALESCE(v_tracking_number, '')), '') IS NOT NULL
         AND v_tracking_number = ANY(v_scan_codes) THEN
        v_expected_scan_codes := ARRAY[v_tracking_number];
        v_scan_used_shipment_fallback := TRUE;
      ELSIF COALESCE(array_length(v_expected_scan_codes, 1), 0) = 0 THEN
        SELECT COALESCE(array_agg(v_tracking_number || ':' || box_no.value::text ORDER BY box_no.value), ARRAY[]::text[])
          INTO v_expected_scan_codes
          FROM generate_series(1, GREATEST(COALESCE(v_box_count, 1), 1)) AS box_no(value);
      END IF;

      v_scan_code_count := COALESCE(array_length(v_scan_codes, 1), 0);
      v_expected_scan_code_count := COALESCE(array_length(v_expected_scan_codes, 1), 0);

      IF EXISTS (
        SELECT 1
          FROM unnest(v_scan_codes) AS scanned(code)
         WHERE NOT scanned.code = ANY(v_expected_scan_codes)
      ) THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: scan POD proof contains unexpected parcel barcode'
          USING ERRCODE = '23514';
      END IF;

      IF v_outcome = 'delivered' AND EXISTS (
        SELECT 1
          FROM unnest(v_expected_scan_codes) AS expected(code)
         WHERE NOT expected.code = ANY(v_scan_codes)
      ) THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: delivered scan proof must include every expected parcel barcode'
          USING ERRCODE = '23514';
      END IF;

      IF v_outcome = 'partial' AND v_scan_code_count >= v_expected_scan_code_count THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: partial scan proof must include a strict subset of parcel barcodes'
          USING ERRCODE = '23514';
      END IF;

      SELECT
        COALESCE(jsonb_agg(sb.id ORDER BY sb.box_number), '[]'::jsonb),
        COALESCE(jsonb_agg(sb.box_number ORDER BY sb.box_number), '[]'::jsonb)
        INTO v_delivered_box_ids, v_delivered_box_numbers
        FROM public.shipment_boxes sb
       WHERE sb.shipment_id = v_shipment_id
         AND sb.organization_id = v_org
         AND (
           sb.barcode = ANY(v_scan_codes)
           OR (
             v_scan_used_shipment_fallback
             AND sb.box_number = 1
             AND v_tracking_number = ANY(v_scan_codes)
           )
         );

      IF v_delivered_box_numbers = '[]'::jsonb THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: scan POD proof did not resolve any shipment boxes'
          USING ERRCODE = '23514';
      END IF;

      IF jsonb_typeof(v_evidence->'delivered_box_numbers') = 'array'
         AND v_evidence->'delivered_box_numbers' <> v_delivered_box_numbers THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: scan_codes must match delivered_box_numbers'
          USING ERRCODE = '23514';
      END IF;

      IF jsonb_typeof(v_evidence->'delivered_box_ids') = 'array'
         AND v_evidence->'delivered_box_ids' <> v_delivered_box_ids
         AND NOT (
           v_scan_used_shipment_fallback
           AND v_evidence->'delivered_box_ids' = jsonb_build_array(v_shipment_id)
         ) THEN
        RAISE EXCEPTION 'submit_fieldops_proof_v1: scan_codes must match delivered_box_ids'
          USING ERRCODE = '23514';
      END IF;

      v_evidence := jsonb_set(v_evidence, '{delivered_box_numbers}', v_delivered_box_numbers, TRUE);
      v_evidence := jsonb_set(v_evidence, '{delivered_box_ids}', v_delivered_box_ids, TRUE);
    END IF;

    FOREACH v_method IN ARRAY v_methods LOOP
      IF v_method IN ('scan', 'photo', 'sig', 'otp', 'id', 'cod') THEN
        v_proof := jsonb_set(v_proof, ARRAY[v_method], 'true'::jsonb, TRUE);
      END IF;
    END LOOP;
  END IF;

  UPDATE public.route_stops
     SET metadata = jsonb_set(
                      jsonb_set(
                        jsonb_set(v_meta, '{status}', to_jsonb(v_new_status), TRUE),
                        '{last_proof}',
                        jsonb_build_object(
                          'outcome', v_outcome,
                          'evidence', v_evidence,
                          'submitted_at', now(),
                          'submitted_by', v_user_id
                        ),
                        TRUE
                      ),
                      '{proof}',
                      v_proof,
                      TRUE
                    ),
         updated_at = now()
   WHERE id = v_stop.id;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_proof',
    p_resource_type := 'route_stop',
    p_resource_id := v_stop.id,
    p_decision_point := 'submit_proof',
    p_decision_outcome := v_outcome,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'previous_status', v_prev_status,
      'new_status', v_new_status,
      'proof', v_proof,
      'evidence', v_evidence,
      'actor_user_id', v_user_id,
      'canonical_task_id', v_task_id,
      'shipment_id', v_shipment_id
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  IF v_outcome = 'partial' THEN
    v_status_reason := 'partial_delivery';
  ELSIF v_outcome = 'failed' THEN
    v_status_reason := lower(NULLIF(btrim(COALESCE(
      v_evidence->>'status_reason',
      v_evidence->>'reason_code',
      ''
    )), ''));

    IF v_status_reason IS NULL OR NOT EXISTS (
      SELECT 1
        FROM public.lookup_values lv
        JOIN public.lookup_definitions ld
          ON ld.id = lv.lookup_definition_id
       WHERE ld.category = 'dispatch_exception_reason'
         AND lv.value = v_status_reason
         AND lv.status = 'active'
       LIMIT 1
    ) THEN
      v_status_reason := 'no_answer';
    END IF;
  END IF;

  v_transition_payload := jsonb_strip_nulls(jsonb_build_object(
    'source', 'fieldops_mobile_v2',
    'route_stop_id', v_stop.id,
    'route_run_id', v_stop.route_run_id,
    'shipment_id', v_shipment_id,
    'outcome', v_outcome,
    'fieldops_proof_decision_id', v_decision_id,
    'captured_at', NULLIF(btrim(COALESCE(v_evidence->>'captured_at', '')), ''),
    'pod_methods', NULLIF(btrim(COALESCE(v_evidence->>'pod_methods', '')), ''),
    'confirmed_quantity', CASE
      WHEN COALESCE(v_evidence->>'confirmed_quantity', v_evidence #>> '{pickup,confirmed_quantity}') ~ '^[0-9]+$'
      THEN COALESCE(v_evidence->>'confirmed_quantity', v_evidence #>> '{pickup,confirmed_quantity}')::int
      ELSE NULL
    END,
    'handover_contact_name', NULLIF(btrim(COALESCE(
      v_evidence->>'handover_contact_name',
      v_evidence #>> '{pickup,handover_contact_name}',
      ''
    )), ''),
    'handover_notes', NULLIF(btrim(COALESCE(
      v_evidence->>'handover_notes',
      v_evidence #>> '{pickup,handover_notes}',
      ''
    )), ''),
    'receipt_context', NULLIF(btrim(COALESCE(
      v_evidence->>'receipt_context',
      v_evidence #>> '{pickup,receipt_context}',
      ''
    )), ''),
    'reason_code', NULLIF(btrim(COALESCE(v_evidence->>'reason_code', v_status_reason, '')), ''),
    'status_reason', NULLIF(btrim(COALESCE(v_status_reason, v_evidence->>'status_reason', '')), ''),
    'exception_reason', NULLIF(btrim(COALESCE(
      v_evidence->>'exception_reason',
      v_evidence->>'reason_code',
      v_status_reason,
      ''
    )), ''),
    'exception_notes', NULLIF(btrim(COALESCE(
      v_evidence->>'exception_notes',
      v_evidence #>> '{pickup,failure_notes}',
      ''
    )), ''),
    'artifact_ids', CASE WHEN v_artifact_count > 0 THEN v_artifact_ids ELSE NULL END,
    'handover_mode', v_handover_mode,
    'signature_artifact_id', v_signature_artifact_id,
    'delivered_box_ids', CASE
      WHEN jsonb_typeof(v_evidence->'delivered_box_ids') = 'array'
        THEN v_evidence->'delivered_box_ids'
      ELSE NULL
    END,
    'delivered_box_numbers', CASE
      WHEN jsonb_typeof(v_evidence->'delivered_box_numbers') = 'array'
        THEN v_evidence->'delivered_box_numbers'
      ELSE NULL
    END,
    'delivery_completion', jsonb_strip_nulls(jsonb_build_object(
      'delivered_box_ids', CASE
        WHEN jsonb_typeof(v_evidence->'delivered_box_ids') = 'array'
          THEN v_evidence->'delivered_box_ids'
        ELSE NULL
      END,
      'delivered_box_numbers', CASE
        WHEN jsonb_typeof(v_evidence->'delivered_box_numbers') = 'array'
          THEN v_evidence->'delivered_box_numbers'
        ELSE NULL
      END
    )),
    'pod', jsonb_strip_nulls(jsonb_build_object(
      'methods', to_jsonb(v_methods),
      'proof', v_proof,
      'artifact_ids', CASE WHEN v_artifact_count > 0 THEN v_artifact_ids ELSE NULL END,
      'handover_mode', v_handover_mode,
      'signature_artifact_id', v_signature_artifact_id,
      'delivered_box_ids', CASE
        WHEN jsonb_typeof(v_evidence->'delivered_box_ids') = 'array'
          THEN v_evidence->'delivered_box_ids'
        ELSE NULL
      END,
      'delivered_box_numbers', CASE
        WHEN jsonb_typeof(v_evidence->'delivered_box_numbers') = 'array'
          THEN v_evidence->'delivered_box_numbers'
        ELSE NULL
      END,
      'evidence', v_evidence
    ))
  ));

  v_payment_terms := public.resolve_route_stop_payment_terms_v1(
    v_org,
    v_stop.client_id,
    v_sender_id,
    v_branch_id,
    v_cod_amount,
    v_cod_currency
  );

  IF v_payment_terms IS NOT NULL THEN
    v_payment_currency := v_payment_terms->>'currency';

    BEGIN
      v_payment_expected_amount := NULLIF(btrim(COALESCE(v_payment_terms->>'expected_amount', '')), '')::numeric;
    EXCEPTION WHEN others THEN
      v_payment_expected_amount := NULL;
    END;
    v_payment_expected_amount := COALESCE(v_payment_expected_amount, v_cod_amount);

    IF v_outcome = 'failed' THEN
      v_transition_payload := v_transition_payload || jsonb_build_object(
        'payment_outcome', 'refused',
        'payment_collection', jsonb_build_object(
          'outcome', 'refused',
          'collected_amount', 0,
          'currency', v_payment_currency,
          'receipt_context', COALESCE(NULLIF(btrim(COALESCE(v_evidence->>'payment_receipt_context', '')), ''), 'fieldops_mobile_v2_pod')
        )
      );
    ELSE
      v_payment_method := lower(NULLIF(btrim(COALESCE(
        v_evidence #>> '{payment_collection,method}',
        v_evidence->>'payment_method',
        ''
      )), ''));

      IF v_payment_method IS NULL THEN
        SELECT lower(methods.value)
          INTO v_payment_method
          FROM jsonb_array_elements_text(COALESCE(v_payment_terms->'allowed_methods', '["cash"]'::jsonb)) WITH ORDINALITY AS methods(value, ordinality)
         ORDER BY methods.ordinality
         LIMIT 1;
      END IF;
      v_payment_method := COALESCE(v_payment_method, 'cash');

      BEGIN
        v_payment_amount := NULLIF(btrim(COALESCE(
          v_evidence #>> '{payment_collection,collected_amount}',
          v_evidence->>'payment_amount',
          ''
        )), '')::numeric;
      EXCEPTION WHEN others THEN
        v_payment_amount := NULL;
      END;
      v_payment_amount := COALESCE(v_payment_amount, v_payment_expected_amount, v_cod_amount);

      v_payment_receipt_context := COALESCE(
        NULLIF(btrim(COALESCE(v_evidence #>> '{payment_collection,receipt_context}', '')), ''),
        NULLIF(btrim(COALESCE(v_evidence->>'payment_receipt_context', '')), ''),
        'fieldops_mobile_v2_pod'
      );

      v_transition_payload := v_transition_payload || jsonb_build_object(
        'payment_outcome', 'collected',
        'payment_method', v_payment_method,
        'payment_amount', v_payment_amount,
        'payment_receipt_context', v_payment_receipt_context,
        'payment_collection', jsonb_strip_nulls(jsonb_build_object(
          'outcome', 'collected',
          'method', v_payment_method,
          'expected_amount', v_payment_expected_amount,
          'collected_amount', v_payment_amount,
          'tendered_amount', COALESCE(v_evidence #> '{payment_collection,tendered_amount}', v_evidence #> '{payment_collection,collected_amount}'),
          'change_due_amount', v_evidence #> '{payment_collection,change_due_amount}',
          'currency', v_payment_currency,
          'receipt_context', v_payment_receipt_context
        ))
      );
      v_payment_collection_patch := jsonb_strip_nulls(jsonb_build_object(
        'tendered_amount', v_evidence #> '{payment_collection,tendered_amount}',
        'change_due_amount', v_evidence #> '{payment_collection,change_due_amount}'
      ));
    END IF;
  END IF;

  SELECT transitioned.task_event_id
    INTO v_task_event_id
    FROM public.transition_task_v1(
      v_task_id,
      'completed',
      v_status_reason,
      v_transition_payload,
      'fieldops_proof:' || p_idempotency_key::text
    ) AS transitioned
   LIMIT 1;

  IF v_task_event_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: task transition readback unavailable for stop %', p_stop_id
      USING ERRCODE = '23503';
  END IF;

  BEGIN
    BEGIN
      v_service_claims := NULLIF(v_prev_claims, '')::jsonb;
    EXCEPTION WHEN others THEN
      v_service_claims := '{}'::jsonb;
    END;
    IF jsonb_typeof(v_service_claims) IS DISTINCT FROM 'object' THEN
      v_service_claims := '{}'::jsonb;
    END IF;
    v_service_claims := (v_service_claims - 'sub') || jsonb_build_object('role', 'service_role');

    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', v_service_claims::text, true);

    SELECT *
      INTO v_closeout
      FROM api.ui_finalize_route_stop_closeout_event_v1(v_task_event_id, 50)
     LIMIT 1;

    PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
    PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
  EXCEPTION
    WHEN others THEN
      PERFORM set_config('request.jwt.claim.sub', v_prev_sub, true);
      PERFORM set_config('request.jwt.claim.role', v_prev_role, true);
      PERFORM set_config('request.jwt.claims', v_prev_claims, true);
      RAISE;
  END;

  IF v_closeout.task_event_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_proof_v1: closeout readback unavailable for task_event %', v_task_event_id
      USING ERRCODE = '23503';
  END IF;

  IF v_payment_collection_patch <> '{}'::jsonb THEN
    IF v_closeout.shipment_action_id IS NOT NULL THEN
      UPDATE public.shipment_actions sa
         SET action_data = jsonb_set(
               jsonb_set(
                 jsonb_set(
                   COALESCE(sa.action_data, '{}'::jsonb),
                   '{delivery_completion,payment_collection}',
                   COALESCE(sa.action_data #> '{delivery_completion,payment_collection}', '{}'::jsonb) || v_payment_collection_patch,
                   TRUE
                 ),
                 '{task_event_payload,payment_collection}',
                 COALESCE(sa.action_data #> '{task_event_payload,payment_collection}', '{}'::jsonb) || v_payment_collection_patch,
                 TRUE
               ),
               '{task_event_payload,delivery_completion,payment_collection}',
               COALESCE(sa.action_data #> '{task_event_payload,delivery_completion,payment_collection}', '{}'::jsonb) || v_payment_collection_patch,
               TRUE
             )
       WHERE sa.id = v_closeout.shipment_action_id;
    END IF;

    IF v_closeout.shipment_id IS NOT NULL THEN
      UPDATE public.shipments s
         SET metadata = jsonb_set(
               COALESCE(s.metadata, '{}'::jsonb),
               '{delivery_completion,payment_collection}',
               COALESCE(s.metadata #> '{delivery_completion,payment_collection}', '{}'::jsonb) || v_payment_collection_patch,
               TRUE
             ),
             updated_at = now()
       WHERE s.id = v_closeout.shipment_id
         AND s.client_id = v_stop.client_id;
    END IF;

    UPDATE public.route_stops rs
       SET metadata = jsonb_set(
             COALESCE(rs.metadata, '{}'::jsonb),
             '{delivery_completion,payment_collection}',
             COALESCE(rs.metadata #> '{delivery_completion,payment_collection}', '{}'::jsonb) || v_payment_collection_patch,
             TRUE
           ),
           updated_at = now()
     WHERE rs.id = v_stop.id;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_new_status,
    'stop_id', v_stop.id,
    'task_id', v_task_id,
    'task_event_id', v_closeout.task_event_id,
    'workflow_run_id', v_closeout.workflow_run_id,
    'workflow_status', v_closeout.workflow_status,
    'shipment_id', v_closeout.shipment_id,
    'shipment_action_id', v_closeout.shipment_action_id
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID) TO authenticated, service_role;

CREATE FUNCTION public.fieldops_route_stop_collection_v1(
  p_stop public.route_stops,
  p_shipment public.shipments,
  p_branch_id UUID
)
RETURNS TABLE (currency TEXT, payment JSONB, action_id UUID, source TEXT)
LANGUAGE sql
STABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT
    CASE WHEN saved.payment IS NULL THEN
      public.resolve_route_stop_payment_terms_v1(
        (p_stop).organization_id, (p_stop).client_id, (p_shipment).sender_id,
        p_branch_id, (p_shipment).cod_amount, (p_shipment).cod_currency
      )->>'currency'
    ELSE
      COALESCE(NULLIF(btrim(saved.payment->>'currency'), ''), NULLIF(btrim((p_shipment).cod_currency), ''))
    END,
    saved.payment,
    latest_action.id,
    CASE
      WHEN latest_action.payment_collection IS NOT NULL THEN 'shipment_action'
      WHEN saved.stop_payment IS NOT NULL THEN 'route_stop'
      WHEN saved.shipment_payment IS NOT NULL THEN 'shipment'
      ELSE 'shipment_cod_amount'
    END
  FROM (SELECT 1) AS stop
  LEFT JOIN LATERAL (
    SELECT
      sa.id,
      COALESCE(
        sa.action_data #> '{delivery_completion,payment_collection}',
        sa.action_data #> '{task_event_payload,delivery_completion,payment_collection}',
        sa.action_data #> '{task_event_payload,payment_collection}'
      ) AS payment_collection
    FROM public.shipment_actions sa
    WHERE (p_shipment).cod_amount > 0
      AND sa.organization_id = (p_stop).organization_id
      AND sa.client_id = (p_stop).client_id
      AND sa.shipment_id = (p_stop).shipment_id
      AND sa.action_data->>'route_stop_id' = (p_stop).id::text
      AND (
        sa.action_data #> '{delivery_completion,payment_collection}' IS NOT NULL
        OR sa.action_data #> '{task_event_payload,delivery_completion,payment_collection}' IS NOT NULL
        OR sa.action_data #> '{task_event_payload,payment_collection}' IS NOT NULL
      )
    ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
    LIMIT 1
  ) latest_action ON TRUE
  CROSS JOIN LATERAL (
    SELECT (p_stop).metadata #> '{delivery_completion,payment_collection}' AS stop_payment,
           (p_shipment).metadata #> '{delivery_completion,payment_collection}' AS shipment_payment,
           COALESCE(latest_action.payment_collection,
                    (p_stop).metadata #> '{delivery_completion,payment_collection}',
                    (p_shipment).metadata #> '{delivery_completion,payment_collection}') AS payment
  ) AS saved
  WHERE (p_shipment).cod_amount > 0;
$function$;

REVOKE ALL ON FUNCTION public.fieldops_route_stop_collection_v1(public.route_stops, public.shipments, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_v1(
  p_stop_id UUID,
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_envelope JSONB;
  v_cod_amount NUMERIC;
  v_cod_currency TEXT;
  v_action_id UUID;
  v_payment JSONB;
  v_expected_amount NUMERIC;
  v_collected_amount NUMERIC;
  v_tendered_amount NUMERIC;
  v_change_due_amount NUMERIC;
  v_expected_text TEXT;
  v_collected_text TEXT;
  v_tendered_text TEXT;
  v_change_text TEXT;
  v_outcome TEXT;
  v_method TEXT;
  v_source TEXT := 'shipment_cod_amount';
BEGIN
  v_envelope := public.resolve_fieldops_stop_detail_cod_collection_base_v1(
    p_stop_id,
    p_active_role,
    p_context
  );

  -- The base resolver authorizes the stop first. Route visibility also protects
  -- the new ledger projection independently of the caller-supplied active role.
  IF jsonb_typeof(v_envelope->'parcels') = 'array' THEN
    WITH confirmed AS (
      SELECT DISTINCT se.barcode
      FROM public.route_stops rs
      JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
      JOIN public.scan_events se
        ON se.route_stop_id = rs.id AND se.organization_id = rs.organization_id
        AND se.route_run_id = rs.route_run_id AND se.client_id = rs.client_id AND se.shipment_id = rs.shipment_id
      WHERE rs.id = p_stop_id AND se.scan_type = 'stop_parcel'
        AND public.route_run_actor_can_read_v1(rs.organization_id, rr.id, rr.driver_user_id)
    )
    SELECT jsonb_set(v_envelope, '{parcels}', COALESCE(jsonb_agg(
      CASE WHEN c.barcode IS NOT NULL AND parcel.value->>'status' = 'pending'
        THEN parcel.value || '{"status":"scanned"}'::jsonb
        ELSE parcel.value
      END ORDER BY parcel.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'parcels') WITH ORDINALITY AS parcel(value, ordinality)
    LEFT JOIN confirmed c ON c.barcode = parcel.value->>'code';
  END IF;

  SELECT s.cod_amount, collection.currency, collection.action_id, collection.payment, collection.source
    INTO v_cod_amount, v_cod_currency, v_action_id, v_payment, v_source
  FROM public.route_stops rs
  JOIN public.shipments s
    ON s.id = rs.shipment_id
   AND s.organization_id = rs.organization_id
   AND s.client_id = rs.client_id
  LEFT JOIN public.route_runs rr
    ON rr.id = rs.route_run_id
   AND rr.organization_id = rs.organization_id
  CROSS JOIN LATERAL public.fieldops_route_stop_collection_v1(rs, s, rr.branch_id) collection
  WHERE rs.id = p_stop_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN v_envelope;
  END IF;

  IF jsonb_typeof(v_envelope->'cod') = 'object' THEN
    v_envelope := jsonb_set(v_envelope, '{cod,currency}', COALESCE(to_jsonb(v_cod_currency), 'null'::jsonb), TRUE);

    -- The base envelope has one accent shield chip for COD. Keep the label
    -- for previous app releases and add a key for localized rendering.
    SELECT jsonb_set(v_envelope, '{hazards}', COALESCE(jsonb_agg(
      CASE WHEN hazard.value->>'tone' = 'accent' AND hazard.value->>'icon' = 'shield'
        THEN hazard.value || jsonb_build_object(
          'key', 'cod', 'label', concat_ws(' ', 'Collect', v_cod_amount, v_cod_currency)
        )
        ELSE hazard.value
      END ORDER BY hazard.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'hazards') WITH ORDINALITY AS hazard(value, ordinality);

    SELECT jsonb_set(v_envelope, '{proofChecklist}', COALESCE(jsonb_agg(
      CASE WHEN checkpoint.value->>'key' = 'cod'
        THEN checkpoint.value || jsonb_build_object(
          'label', concat_ws(' ', 'Collect COD', v_cod_amount, v_cod_currency)
        )
        ELSE checkpoint.value
      END ORDER BY checkpoint.ordinality), '[]'::jsonb), FALSE)
    INTO v_envelope
    FROM jsonb_array_elements(v_envelope->'proofChecklist') WITH ORDINALITY AS checkpoint(value, ordinality);
  END IF;

  v_expected_text := COALESCE(v_payment->>'expected_amount', '');
  v_collected_text := COALESCE(v_payment->>'collected_amount', '');
  v_tendered_text := COALESCE(v_payment->>'tendered_amount', '');
  v_change_text := COALESCE(v_payment->>'change_due_amount', '');

  v_expected_amount := CASE
    WHEN v_expected_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_expected_text::numeric
    ELSE v_cod_amount
  END;
  v_collected_amount := CASE
    WHEN v_collected_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_collected_text::numeric
    ELSE NULL
  END;
  v_tendered_amount := CASE
    WHEN v_tendered_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_tendered_text::numeric
    ELSE NULL
  END;
  v_change_due_amount := CASE
    WHEN v_change_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN v_change_text::numeric
    ELSE NULL
  END;
  v_outcome := NULLIF(btrim(COALESCE(v_payment->>'outcome', '')), '');
  v_method := NULLIF(btrim(COALESCE(v_payment->>'method', '')), '');

  v_envelope := jsonb_set(
    v_envelope,
    '{paymentCollection}',
    jsonb_strip_nulls(jsonb_build_object(
      'outcome', v_outcome,
      'method', v_method,
      'expectedAmount', v_expected_amount,
      'collectedAmount', v_collected_amount,
      'tenderedAmount', v_tendered_amount,
      'changeDueAmount', v_change_due_amount,
      'currency', v_cod_currency,
      'source', v_source,
      'shipmentActionId', v_action_id
    )),
    TRUE
  );

  RETURN v_envelope;
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_stop_detail_v1(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_v1(UUID, TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_tasks_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT,
  type TEXT,
  title TEXT,
  sub TEXT,
  urgency TEXT,
  cta TEXT,
  route TEXT,
  eta_iso TIMESTAMPTZ,
  priority INT,
  area TEXT,
  code TEXT,
  action TEXT,
  tone TEXT,
  meta JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID;
  v_active_role TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1: caller has no organization context' USING ERRCODE = '42501';
  END IF;

  v_active_role := public.fieldops_route_read_role_v1(p_active_role, v_caller_org, 'tasks');

  IF v_active_role IN ('driver', 'rider') THEN
    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'delivery') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(
        ' ' || chr(183) || ' ',
        NULLIF(s.service_level, ''),
        NULLIF(rs.metadata->>'area', '')
      ) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE CASE
          WHEN rs.planned_window_start_at IS NOT NULL
           AND rs.planned_window_start_at <= v_now + INTERVAL '60 minutes' THEN 'Start'
          ELSE 'Open'
        END
      END AS cta,
      ('/mobile/stop/' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      lower(rs.stop_kind) AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'sequence_order', rs.sequence_order,
        'service_level', s.service_level,
        'cod_amount', s.cod_amount,
        'cod_currency', collection.currency,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      )) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN LATERAL public.fieldops_route_stop_collection_v1(rs, s, rr.branch_id) collection ON TRUE
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.driver_user_id = v_user_id
      AND (
        rr.status NOT IN ('completed', 'cancelled', 'closed')
        OR (
          rr.status = 'completed'
          AND lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')) IN ('done', 'failed', 'partial')
          AND COALESCE(rr.updated_at, rr.ended_at, rr.created_at) >= v_now - INTERVAL '12 hours'
        )
      )
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.planned_window_start_at NULLS LAST,
      rs.sequence_order;

  ELSIF v_active_role = 'loader' THEN
    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'pickup') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(' ' || chr(183) || ' ', NULLIF(s.service_level, ''), 'box ' || s.box_count::text) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE 'Scan'
      END AS cta,
      ('/mobile/loader-scan?stop=' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      'load_scan' AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      ) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('planned', 'loading', 'in_progress', 'started')
      AND rs.stop_kind IN ('pickup', 'load', 'transfer')
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.sequence_order;

  ELSIF v_active_role = 'supervisor' THEN
    RETURN QUERY
    SELECT
      ('run:' || rr.id::text) AS task_id,
      'route_review' AS type,
      COALESCE('Run ' || substr(rr.id::text, 1, 8), 'Run') AS title,
      CONCAT_WS(' ' || chr(183) || ' ', rr.status, rr.planned_date::text) AS sub,
      public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now) AS urgency,
      'Review' AS cta,
      ('/mobile/supervisor-today?run=' || rr.id::text) AS route,
      rr.planned_start_at AS eta_iso,
      public.fieldops_v2_priority_int(
        CASE
          WHEN rr.metadata ? 'priority_score'
          THEN (rr.metadata->>'priority_score')::numeric::int
          ELSE 50
        END
      ) AS priority,
      NULLIF(rr.metadata->>'area', '') AS area,
      ('RUN-' || substr(rr.id::text, 1, 6)) AS code,
      'review' AS action,
      public.fieldops_v2_resolve_tone(
        public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now),
        public.fieldops_v2_priority_int(
          CASE
            WHEN rr.metadata ? 'priority_score'
            THEN (rr.metadata->>'priority_score')::numeric::int
            ELSE 50
          END
        ),
        rr.planned_start_at,
        v_now
      ) AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'driver_user_id', rr.driver_user_id,
        'branch_id', rr.branch_id
      ) AS meta
    FROM public.route_runs rr
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      rr.planned_start_at NULLS LAST;

  ELSE
    RETURN;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_cash_drop_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_policy JSONB;
  v_safe TEXT;
  v_latest_drop JSONB := NULL;
  v_expected_sar INT := 0;
  v_requested_route_run_id UUID;
  v_route_run_id UUID;
  v_route_cash_totals JSONB := '[]'::jsonb;
  v_has_unrecorded BOOLEAN;
  v_route_expected NUMERIC := 0;
  v_route_currency_count BIGINT := 0;
  v_expected_currency TEXT;
  v_tz TEXT := 'Asia/Riyadh';
  v_loc JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_cash_drop_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'expected_sar', 0,
      'expected_currency', NULL,
      'route_cash_totals', v_route_cash_totals,
      'safe_location', '-',
      'latest_drop', NULL
    );
  END IF;

  BEGIN
    SELECT policy.value INTO v_policy
    FROM public.resolve_settings_row_from_policy_context_v1(
      'mobile_cash_policy',
      jsonb_build_object('organization_id', v_org)
    ) AS policy;
  EXCEPTION WHEN OTHERS THEN
    v_policy := '{}'::jsonb;
  END;

  v_safe := COALESCE(v_policy->>'safe_location', 'Hub safe');

  IF COALESCE(v_policy->>'default_expected_sar', '') ~ '^[0-9]+$' THEN
    v_expected_sar := (v_policy->>'default_expected_sar')::int;
  END IF;

  BEGIN
    SELECT public.resolve_settings('localization_policy', 'tenant', v_org)
      INTO v_loc;
    IF v_loc IS NULL THEN
      SELECT public.resolve_settings('localization_policy', 'global', NULL)
        INTO v_loc;
    END IF;
    IF v_loc IS NOT NULL AND v_loc ? 'timezone' THEN
      v_tz := COALESCE(NULLIF(v_loc->>'timezone', ''), v_tz);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  BEGIN
    v_requested_route_run_id := NULLIF(p_context->>'route_run_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_requested_route_run_id := NULL;
  END;

  IF v_requested_route_run_id IS NOT NULL THEN
    SELECT rr.id
      INTO v_route_run_id
      FROM public.route_runs rr
     WHERE rr.id = v_requested_route_run_id
       AND rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NULL THEN
    SELECT rr.id
      INTO v_route_run_id
      FROM public.route_runs rr
     WHERE rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
       AND (
         rr.status IN ('in_progress', 'completed', 'planned', 'active')
         OR rr.planned_date = (now() AT TIME ZONE v_tz)::date
         OR rr.created_at::date = (now() AT TIME ZONE v_tz)::date
       )
     ORDER BY
       CASE rr.status
         WHEN 'in_progress' THEN 0
         WHEN 'active' THEN 1
         WHEN 'planned' THEN 2
         WHEN 'completed' THEN 3
         ELSE 4
       END,
       rr.updated_at DESC,
       rr.created_at DESC
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NOT NULL THEN
    SELECT CASE WHEN count(*) = 1 THEN min(collected_amount) END,
           CASE WHEN count(*) = 1 THEN min(currency) END,
           count(*),
           COALESCE(jsonb_agg(to_jsonb(totals) ORDER BY currency)
             FILTER (WHERE collected_amount IS NOT NULL), '[]'::jsonb),
           bool_or(currency IS NULL)
      INTO v_route_expected, v_expected_currency, v_route_currency_count,
           v_route_cash_totals, v_has_unrecorded
    FROM public.fieldops_cash_drop_route_totals_v1(v_org, v_route_run_id) AS totals;

    IF v_has_unrecorded THEN
      v_expected_sar := 0;
    ELSIF v_route_expected > 0 THEN
      v_expected_sar := round(v_route_expected)::int;
    END IF;
  END IF;

  -- With no route currencies, use the same configured currency as the signer.
  IF v_route_currency_count = 0 THEN
    SELECT upper(btrim(policy.value->>'iso_code')) INTO v_expected_currency
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', v_org)
    ) AS policy;
  END IF;

  SELECT jsonb_build_object(
           'decision_log_id', dl.id,
           'state', dl.decision_outcome,
           'currency', COALESCE(dl.decision_inputs->>'currency', 'SAR'),
           'expected_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'expected_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'expected_sar')::numeric)::int
             ELSE 0
           END,
           'actual_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'actual_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'actual_sar')::numeric)::int
             ELSE 0
           END,
           'variance_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'variance_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'variance_sar')::numeric)::int
             ELSE 0
           END,
           'supervisor_name', NULLIF(dl.decision_inputs->>'supervisor_name', ''),
           'photo_id', NULLIF(dl.decision_inputs->>'photo_id', ''),
           'photo_artifact_registered', photo.id IS NOT NULL,
           'photo_storage_key', photo.storage_key,
           'submitted_at', dl.timestamp
         )
    INTO v_latest_drop
    FROM public.decision_log dl
    LEFT JOIN LATERAL (
      SELECT a.id, a.storage_key
        FROM public.artifacts a
       WHERE a.organization_id = dl.organization_id
         AND a.storage_bucket = 'fieldops-evidence'
         AND a.id = CASE
           WHEN COALESCE(dl.decision_inputs->>'photo_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
             THEN (dl.decision_inputs->>'photo_id')::uuid
           ELSE NULL
         END
       LIMIT 1
    ) photo ON TRUE
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_cash_drop'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   ORDER BY dl.timestamp DESC, dl.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'expected_sar', v_expected_sar,
    'expected_currency', CASE WHEN v_expected_currency ~ '^[A-Z]{3}$' THEN v_expected_currency END,
    'route_cash_totals', v_route_cash_totals,
    'safe_location', v_safe,
    'latest_drop', v_latest_drop
  );
END;
$$;

COMMIT;
