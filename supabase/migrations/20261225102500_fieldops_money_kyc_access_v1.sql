-- Scope FieldOps money and identity writes to the authenticated actor.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- Existing money-driver workflows include withdrawals and required onboarding.
-- Carry the grants into active copies of that role while leaving policy denials intact.
DO $money_driver_policy$
DECLARE
  v_policy RECORD;
BEGIN
  FOR v_policy IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, jsonb_set(sv.value, '{roles}', revised.roles) AS value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(
        CASE WHEN role @> '{"key":"fieldops_money_driver","capability_keys":["tasks.complete","wallet.read","cash_drop.write"]}'::jsonb
          THEN jsonb_set(role, '{capability_keys}', (role->'capability_keys') || to_jsonb(ARRAY(
            SELECT capability
            FROM unnest(ARRAY['finance.withdrawal.request', 'kyc.write']) AS grants(capability)
            WHERE NOT (role->'capability_keys' ? capability)
          )))
          ELSE role
        END ORDER BY position
      ) AS roles
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS items(role, position)
    ) revised
    WHERE s.category = 'access_control_policy'
      AND sv.approved_at IS NOT NULL
      AND sv.effective_until IS NULL
      AND jsonb_typeof(sv.value->'roles') = 'array'
      AND revised.roles IS NOT NULL
      AND revised.roles IS DISTINCT FROM (sv.value->'roles')
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'access_control_policy', v_policy.scope_type, v_policy.scope_id, v_policy.value,
      'migration:20261225102500_fieldops_money_kyc_access_v1.sql', v_policy.schema_version,
      'Grant money drivers withdrawal requests and self KYC'
    );
  END LOOP;
END;
$money_driver_policy$;

-- All cash photo references use the same registration and Storage ownership checks.
CREATE FUNCTION public.fieldops_owned_cash_drop_photo_v1(
  p_organization_id UUID,
  p_actor_user_id UUID,
  p_photo_id UUID
)
RETURNS TABLE (id UUID, storage_key TEXT, route_run_id TEXT)
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
AS $$
  SELECT a.id, a.storage_key, a.metadata->>'route_run_id'
  FROM public.artifacts a
  JOIN storage.objects o ON o.bucket_id = a.storage_bucket AND o.name = a.storage_key
  WHERE a.id = p_photo_id
    AND a.organization_id = p_organization_id
    AND a.created_by_user_id = p_actor_user_id
    AND o.owner = p_actor_user_id
    AND a.storage_bucket = 'fieldops-evidence'
    AND a.storage_key LIKE (p_organization_id::text || '/cash-drop/%')
    AND a.source_system = 'fieldops_mobile_v2'
    AND a.metadata->>'artifact_kind' = 'cash_drop_envelope';
$$;

REVOKE ALL ON FUNCTION public.fieldops_owned_cash_drop_photo_v1(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sign_fieldops_cash_drop_v1(
  p_expected_sar INT,
  p_actual_sar INT,
  p_supervisor_name TEXT,
  p_photo_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id  UUID := auth.uid();
  v_org      UUID;
  v_existing UUID;
  v_existing_inputs JSONB;
  v_decision_id UUID;
  v_variance INT;
  v_supervisor TEXT := NULLIF(btrim(COALESCE(p_supervisor_name, '')), '');
  v_photo_storage_key TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_capability_v1('cash_drop.write') THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 requires cash_drop.write permission' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_expected_sar IS NULL OR p_expected_sar < 0 THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1: expected_sar must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF p_actual_sar IS NULL OR p_actual_sar < 0 THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1: actual_sar must be >= 0' USING ERRCODE = '22023';
  END IF;

  v_variance := p_actual_sar - p_expected_sar;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_cash_drop:' || p_idempotency_key::text, 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_cash_drop', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_existing;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 receipt unavailable' USING ERRCODE = '42501';
    END IF;
    IF v_existing_inputs->>'expected_sar' IS DISTINCT FROM p_expected_sar::text
       OR v_existing_inputs->>'actual_sar' IS DISTINCT FROM p_actual_sar::text
       OR v_existing_inputs->>'supervisor_name' IS DISTINCT FROM v_supervisor
       OR v_existing_inputs->>'photo_id' IS DISTINCT FROM p_photo_id::text
       OR v_existing_inputs->>'currency' IS NOT NULL
       OR v_existing_inputs->>'route_run_id' IS NOT NULL THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 idempotency conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'variance_sar', v_variance
    );
  END IF;

  IF v_variance <> 0 AND (v_supervisor IS NULL OR p_photo_id IS NULL) THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v1: variance % requires supervisor_name + photo_id', v_variance
      USING ERRCODE = '22023';
  END IF;

  IF p_photo_id IS NOT NULL THEN
    SELECT photo.storage_key INTO v_photo_storage_key
    FROM public.fieldops_owned_cash_drop_photo_v1(v_org, v_user_id, p_photo_id) photo;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v1 requires current-tenant registered cash-drop photo artifact'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_cash_drop',
    p_resource_type       := 'cash_drop',
    p_resource_id         := p_idempotency_key,
    p_decision_point      := 'sign_cash_drop',
    p_decision_outcome    := CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'expected_sar',     p_expected_sar,
                               'actual_sar',       p_actual_sar,
                               'variance_sar',     v_variance,
                               'supervisor_name',  v_supervisor,
                               'photo_id',         p_photo_id,
                               'photo_storage_key', v_photo_storage_key,
                               'actor_user_id',    v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    'variance_sar', v_variance
  );
END;
$$;

COMMENT ON FUNCTION public.sign_fieldops_cash_drop_v1(INT, INT, TEXT, UUID, UUID) IS
  'Mobile V2 COD cash-drop sign write. Requires cash_drop.write and caller-owned attached evidence. Retries match the original actor and amounts.';

REVOKE ALL ON FUNCTION public.sign_fieldops_cash_drop_v1(INT, INT, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sign_fieldops_cash_drop_v1(INT, INT, TEXT, UUID, UUID) TO authenticated, service_role;

-- Keep the tenant, claim, route and retry checks from
-- 20261225100500_fieldops_eod_cash_drop_write_access_v1.sql. This version adds the
-- access policy check and Storage ownership of the photo.
CREATE OR REPLACE FUNCTION public.sign_fieldops_cash_drop_v2(
  p_expected_amount INT,
  p_actual_amount INT,
  p_currency TEXT,
  p_route_run_id UUID,
  p_supervisor_name TEXT,
  p_photo_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_currency TEXT := upper(btrim(p_currency));
  v_has_unrecorded BOOLEAN;
  v_currency_matches BOOLEAN;
  v_decision_id UUID;
  v_existing_inputs JSONB;
  v_variance INT;
  v_supervisor TEXT := NULLIF(btrim(p_supervisor_name), '');
  v_photo_storage_key TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF public.user_has_permission_v1('cash_drop.write', v_org) IS NOT TRUE
     OR public.user_has_capability_v1('cash_drop.write') IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL OR p_expected_amount IS NULL OR p_actual_amount IS NULL
     OR p_expected_amount < 0 OR p_actual_amount < 0 THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires a key and non-negative amounts' USING ERRCODE = '22023';
  END IF;

  IF p_route_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.route_runs rr
    WHERE rr.id = p_route_run_id
      AND rr.organization_id = v_org
      AND rr.driver_user_id = v_user_id
      AND (
        rr.branch_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.branches b
          WHERE b.id = rr.branch_id
            AND b.organization_id = v_org
        )
      )
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_unavailable' USING ERRCODE = '42501';
  END IF;

  v_variance := p_actual_amount - p_expected_amount;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_cash_drop:' || p_idempotency_key::text, 0));
  v_decision_id := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_cash_drop', p_idempotency_key);
  IF v_decision_id IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_decision_id;

    IF v_existing_inputs IS NULL
       OR v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'cash_drop_idempotency_actor_mismatch' USING ERRCODE = '42501';
    END IF;

    IF v_existing_inputs->>'currency' IS DISTINCT FROM v_currency
       OR v_existing_inputs->>'route_run_id' IS DISTINCT FROM p_route_run_id::text
       OR v_existing_inputs->>'expected_sar' IS DISTINCT FROM p_expected_amount::text
       OR v_existing_inputs->>'actual_sar' IS DISTINCT FROM p_actual_amount::text
       OR v_existing_inputs->>'supervisor_name' IS DISTINCT FROM v_supervisor
       OR v_existing_inputs->>'photo_id' IS DISTINCT FROM p_photo_id::text THEN
      RAISE EXCEPTION 'cash_drop_idempotency_conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_decision_id, 'ok', TRUE, 'state', 'replayed',
      'currency', v_currency, 'variance_amount', v_variance
    );
  END IF;

  -- A later assignment cannot invalidate a committed handover without a route.
  IF p_route_run_id IS NULL AND EXISTS (
    SELECT 1 FROM public.route_runs rr
    WHERE rr.organization_id = v_org AND rr.driver_user_id = v_user_id
      AND rr.status IN ('in_progress', 'active', 'planned')
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_required' USING ERRCODE = '22023';
  END IF;

  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' OR NOT EXISTS (
    SELECT 1
    FROM public.resolve_settings_row_from_policy_context_v1(
      'currency_precision_policy', jsonb_build_object('organization_id', v_org)
    ) AS policy
    WHERE policy.value #>> ARRAY['currencies', v_currency, 'code'] = v_currency
  ) THEN
    RAISE EXCEPTION 'cash_drop_currency_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT bool_or(totals.currency IS NULL), bool_or(totals.currency = v_currency)
    INTO v_has_unrecorded, v_currency_matches
  FROM public.fieldops_cash_drop_route_totals_v1(v_org, p_route_run_id) totals;

  IF v_has_unrecorded THEN
    RAISE EXCEPTION 'cash_drop_currency_not_recorded' USING ERRCODE = '22023';
  END IF;
  IF v_currency_matches IS NULL THEN
    SELECT upper(btrim(policy.value->>'iso_code')) = v_currency INTO v_currency_matches
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', v_org)
    ) AS policy;
  END IF;
  IF v_currency_matches IS NOT TRUE THEN
    RAISE EXCEPTION 'cash_drop_currency_mismatch' USING ERRCODE = '22023';
  END IF;

  IF v_variance <> 0 AND (v_supervisor IS NULL OR p_photo_id IS NULL) THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2: variance % requires supervisor_name + photo_id', v_variance
      USING ERRCODE = '22023';
  END IF;

  IF p_photo_id IS NOT NULL THEN
    SELECT photo.storage_key INTO v_photo_storage_key
    FROM public.fieldops_owned_cash_drop_photo_v1(v_org, v_user_id, p_photo_id) photo
    WHERE photo.route_run_id IS NOT DISTINCT FROM p_route_run_id::text;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires current-tenant registered cash-drop photo artifact for this route'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_cash_drop',
    p_resource_type := 'cash_drop',
    p_resource_id := p_idempotency_key,
    p_decision_point := 'sign_cash_drop',
    p_decision_outcome := CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    -- Existing readers use the legacy keys. The row's currency gives their unit.
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'expected_sar', p_expected_amount,
      'actual_sar', p_actual_amount,
      'variance_sar', v_variance,
      'currency', v_currency,
      'route_run_id', p_route_run_id,
      'supervisor_name', v_supervisor,
      'photo_id', p_photo_id,
      'photo_storage_key', v_photo_storage_key,
      'actor_user_id', v_user_id
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    'currency', v_currency,
    'variance_amount', v_variance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.request_fieldops_wallet_withdraw_v1(
  p_amount_sar INT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_existing UUID;
  v_existing_inputs JSONB;
  v_existing_request_id UUID;
  v_decision_id UUID;
  v_request_id UUID := gen_random_uuid();
  v_wallet_summary JSONB;
  v_available_sar INT := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_capability_v1('finance.withdrawal.request') THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires finance.withdrawal.request permission' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_amount_sar IS NULL OR p_amount_sar <= 0 THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1: amount_sar must be > 0' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('fieldops_wallet_withdraw:' || v_org::text || ':' || v_user_id::text));

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_wallet_withdraw:' || p_idempotency_key::text, 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_wallet_withdraw', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs, dl.resource_id INTO v_existing_inputs, v_existing_request_id
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_existing;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 receipt unavailable' USING ERRCODE = '42501';
    END IF;
    IF v_existing_inputs->>'amount_sar' IS DISTINCT FROM p_amount_sar::text THEN
      RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 idempotency conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'request_id', v_existing_request_id
    );
  END IF;

  v_wallet_summary := public.compute_fieldops_wallet_summary_v1(v_org, v_user_id, 'SAR');
  v_available_sar := COALESCE((v_wallet_summary->>'available_sar')::int, 0);

  IF p_amount_sar > v_available_sar THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1: amount_sar % exceeds available balance %', p_amount_sar, v_available_sar
      USING ERRCODE = '22023';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_wallet_withdraw',
    p_resource_type       := 'wallet_withdraw',
    p_resource_id         := v_request_id,
    p_decision_point      := 'request_withdraw',
    p_decision_outcome    := 'requested',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'amount_sar',           p_amount_sar,
                               'available_sar_before', v_available_sar,
                               'actor_user_id',        v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'requested',
    'request_id', v_request_id,
    'available_sar_before', v_available_sar
  );
END;
$$;

COMMENT ON FUNCTION public.request_fieldops_wallet_withdraw_v1(INT, UUID) IS
  'Mobile V2 driver wallet-withdraw request write. Validates amount > 0 and <= finance_events-backed available balance, idempotent on p_idempotency_key, returns request readback identifiers.';

REVOKE ALL ON FUNCTION public.request_fieldops_wallet_withdraw_v1(INT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_fieldops_wallet_withdraw_v1(INT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_kyc_doc_v1(
  p_doc_key TEXT,
  p_storage_path TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_key         TEXT := NULLIF(btrim(COALESCE(p_doc_key, '')), '');
  v_path        TEXT := NULLIF(btrim(COALESCE(p_storage_path, '')), '');
  v_existing UUID;
  v_existing_inputs JSONB;
  v_decision_id UUID;
  v_doc_id      UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_capability_v1('kyc.write') THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 requires kyc.write permission' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR v_key NOT IN ('idDoc', 'licenseDoc', 'iqamaDoc') THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1: invalid doc_key %', p_doc_key USING ERRCODE = '22023';
  END IF;
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 requires storage_path' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_kyc_doc:' || p_idempotency_key::text, 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_kyc_doc', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_existing;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 receipt unavailable' USING ERRCODE = '42501';
    END IF;
    IF v_existing_inputs->>'doc_key' IS DISTINCT FROM v_key
       OR v_existing_inputs->>'storage_path' IS DISTINCT FROM v_path THEN
      RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 idempotency conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'doc_key', v_key
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.artifacts a
    WHERE a.organization_id = v_org
      AND a.created_by_user_id = v_user_id
      AND a.storage_bucket = 'fieldops-evidence'
      AND a.storage_key = v_path
      AND a.source_system = 'fieldops_mobile_v2'
      AND a.metadata->>'artifact_kind' = 'identity'
      AND a.metadata->>'doc_key' = v_key
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_doc_v1 evidence unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_self_kyc_object_v1('fieldops-evidence', v_path);

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_kyc_doc',
    p_resource_type       := 'fieldops_v2_kyc_doc',
    p_resource_id         := v_doc_id,
    p_decision_point      := 'submit_kyc_doc',
    p_decision_outcome    := 'uploaded',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'doc_key',       v_key,
                               'storage_path',  v_path,
                               'actor_user_id', v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_kyc_docs (
    id, organization_id, user_id, doc_key, storage_path, status, decision_log_id, metadata
  ) VALUES (
    v_doc_id, v_org, v_user_id, v_key, v_path, 'uploaded', v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'uploaded',
    'doc_id', v_doc_id,
    'doc_key', v_key
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_kyc_doc_v1(TEXT, TEXT, UUID) IS
  'Mobile V2 KYC document upload write. Requires kyc.write and the caller''s registered evidence for the selected document.';

REVOKE ALL ON FUNCTION public.submit_fieldops_kyc_doc_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_kyc_doc_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_kyc_vehicle_v1(
  p_plate TEXT,
  p_vin TEXT,
  p_year TEXT,
  p_model TEXT,
  p_istimara_path TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_plate       TEXT := NULLIF(btrim(COALESCE(p_plate, '')), '');
  v_vin         TEXT := NULLIF(btrim(COALESCE(p_vin, '')), '');
  v_year        TEXT := NULLIF(btrim(COALESCE(p_year, '')), '');
  v_model       TEXT := NULLIF(btrim(COALESCE(p_model, '')), '');
  v_path        TEXT := NULLIF(btrim(COALESCE(p_istimara_path, '')), '');
  v_existing UUID;
  v_existing_inputs JSONB;
  v_decision_id UUID;
  v_vehicle_id  UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_capability_v1('kyc.write') THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires kyc.write permission' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_plate IS NULL OR length(v_plate) < 5 THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1: plate must be at least 5 chars' USING ERRCODE = '22023';
  END IF;
  IF v_vin IS NULL OR length(v_vin) < 8 THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1: vin must be at least 8 chars' USING ERRCODE = '22023';
  END IF;
  IF v_year IS NULL OR v_year !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1: year must be 4 digits' USING ERRCODE = '22023';
  END IF;
  IF v_model IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires model' USING ERRCODE = '22023';
  END IF;
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 requires istimara_path' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_kyc_vehicle:' || p_idempotency_key::text, 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_kyc_vehicle', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_existing;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 receipt unavailable' USING ERRCODE = '42501';
    END IF;
    IF v_existing_inputs->>'plate' IS DISTINCT FROM v_plate
       OR v_existing_inputs->>'vin' IS DISTINCT FROM v_vin
       OR v_existing_inputs->>'year' IS DISTINCT FROM v_year
       OR v_existing_inputs->>'model' IS DISTINCT FROM v_model
       OR v_existing_inputs->>'istimara_path' IS DISTINCT FROM v_path THEN
      RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 idempotency conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'plate', v_plate
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.artifacts a
    WHERE a.organization_id = v_org
      AND a.created_by_user_id = v_user_id
      AND a.storage_bucket = 'fieldops-evidence'
      AND a.storage_key = v_path
      AND a.source_system = 'fieldops_mobile_v2'
      AND a.metadata->>'artifact_kind' = 'identity'
      AND a.metadata->>'document_type' = 'istimara'
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_kyc_vehicle_v1 evidence unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_self_kyc_object_v1('fieldops-evidence', v_path);

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_kyc_vehicle',
    p_resource_type       := 'fieldops_v2_vehicle',
    p_resource_id         := v_vehicle_id,
    p_decision_point      := 'submit_kyc_vehicle',
    p_decision_outcome    := 'submitted',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'plate',          v_plate,
                               'vin',            v_vin,
                               'year',           v_year,
                               'model',          v_model,
                               'istimara_path',  v_path,
                               'actor_user_id',  v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_vehicles (
    id, organization_id, user_id, plate, vin, year, model,
    istimara_storage_path, status, decision_log_id, metadata
  ) VALUES (
    v_vehicle_id, v_org, v_user_id, v_plate, v_vin, v_year, v_model,
    v_path, 'submitted', v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'submitted',
    'vehicle_id', v_vehicle_id,
    'plate', v_plate
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_kyc_vehicle_v1(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) IS
  'Mobile V2 vehicle registration write. Requires kyc.write and the caller''s registered vehicle evidence.';

REVOKE ALL ON FUNCTION public.submit_fieldops_kyc_vehicle_v1(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_kyc_vehicle_v1(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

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
           'photo_id', photo.id,
           'photo_artifact_registered', photo.id IS NOT NULL,
           'photo_storage_key', photo.storage_key,
           'submitted_at', dl.timestamp
         )
    INTO v_latest_drop
    FROM public.decision_log dl
    LEFT JOIN LATERAL public.fieldops_owned_cash_drop_photo_v1(
      v_org,
      v_user_id,
      CASE
        WHEN COALESCE(dl.decision_inputs->>'photo_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (dl.decision_inputs->>'photo_id')::uuid
      END
    ) photo
      -- Older owned photos can omit route metadata. A recorded route must match
      -- the routed receipt, while the original signer has no route parameter.
      ON photo.route_run_id IS NULL
      OR dl.decision_inputs->>'currency' IS NULL
      OR photo.route_run_id = dl.decision_inputs->>'route_run_id'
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

REVOKE ALL ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) TO authenticated, service_role;

-- Keep the verifier behind the authenticated sign-in wrapper.
REVOKE ALL ON FUNCTION public.verify_fieldops_otp_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

COMMIT;
