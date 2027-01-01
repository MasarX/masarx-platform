-- Pin the organization/account pair even when the ledger deduplicates without inserting.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.record_bank_statement_event_v1(
  p_input JSONB
)
RETURNS TABLE (
  finance_event_id UUID,
  created BOOLEAN,
  decision_log_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);

  v_org_id UUID := NULL;
  v_requested_id UUID;
  v_bank_account_id UUID;
  v_resolved_key TEXT;
  v_bank_account_key TEXT := NULL;

  v_event_type TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'event_type', 'bank_statement')), ''));
  v_direction TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'direction', '')), ''));
  v_amount NUMERIC := NULL;
  v_currency TEXT := NULLIF(btrim(COALESCE(v_input->>'currency', '')), '');
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_occurred_at TIMESTAMPTZ := now();

  v_metadata JSONB := COALESCE(v_input->'metadata', '{}'::jsonb);
  v_decision_id UUID := NULL;
  v_prior RECORD;
BEGIN
  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN v_org_id := NULLIF(v_input->>'organization_id', '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  BEGIN
    v_requested_id := NULLIF(v_input->>'bank_account_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Invalid bank_account_id' USING ERRCODE = '23514';
  END;
  v_bank_account_key := lower(NULLIF(btrim(COALESCE(v_input->>'bank_account_key', '')), ''));
  BEGIN v_amount := NULLIF(v_input->>'amount', '')::numeric; EXCEPTION WHEN others THEN v_amount := NULL; END;
  BEGIN v_occurred_at := COALESCE(NULLIF(v_input->>'occurred_at', '')::timestamptz, now()); EXCEPTION WHEN others THEN v_occurred_at := now(); END;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 missing organization_id' USING ERRCODE = '23514';
  END IF;
  IF v_event_type IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 missing event_type' USING ERRCODE = '23514';
  END IF;
  IF v_direction IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 missing direction' USING ERRCODE = '23514';
  END IF;
  IF v_amount IS NULL OR v_amount < 0 THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 invalid amount' USING ERRCODE = '23514';
  END IF;
  IF v_currency IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 missing currency' USING ERRCODE = '23514';
  END IF;
  IF v_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 missing idempotency_key' USING ERRCODE = '23514';
  END IF;

  IF v_requested_id IS NULL AND v_bank_account_key IS NULL THEN
    RAISE EXCEPTION 'record_bank_statement_event_v1 requires bank_account_id or bank_account_key' USING ERRCODE = '23514';
  END IF;

  -- SHARE also protects key and active-state changes. A UUID alone can refer to
  -- a historical account. Key resolution and Console ingestion require an active one.
  SELECT ba.id, ba.key INTO v_bank_account_id, v_resolved_key
    FROM public.bank_accounts ba
   WHERE ba.organization_id = v_org_id
     AND (v_requested_id IS NULL OR ba.id = v_requested_id)
     AND (v_bank_account_key IS NULL OR (ba.key = v_bank_account_key AND ba.is_active))
     FOR SHARE;

  IF NOT FOUND THEN
    IF v_requested_id IS NOT NULL THEN
      RAISE EXCEPTION 'Bank account not found in statement organization' USING ERRCODE = '23503';
    END IF;
    RAISE EXCEPTION 'Active bank account key not found in statement organization' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(v_metadata) <> 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;
  IF (v_metadata->>'bank_account_id' IS NOT NULL
      AND lower(v_metadata->>'bank_account_id') <> v_bank_account_id::text)
     OR (v_metadata->>'bank_account_key' IS NOT NULL
      AND lower(btrim(v_metadata->>'bank_account_key')) <> v_resolved_key) THEN
    RAISE EXCEPTION 'Conflicting bank account metadata' USING ERRCODE = '23514';
  END IF;
  v_metadata := v_metadata || jsonb_build_object(
    'bank_account_id', v_bank_account_id, 'bank_account_key', v_resolved_key
  );

  SELECT d.finance_event_id INTO finance_event_id
    FROM public.finance_event_dedupe d
   WHERE d.organization_id = v_org_id AND d.idempotency_key = v_idempotency_key
     FOR SHARE;

  IF NOT FOUND THEN
    -- A concurrent writer (including a direct ledger caller) can still win
    -- the unique key. Roll back only our tentative audit in that case.
    BEGIN
      v_decision_id := public.log_decision(
        p_organization_id := v_org_id,
        p_decision_category := 'finance',
        p_resource_type := 'bank_account',
        p_resource_id := v_bank_account_id,
        p_decision_point := 'bank_statement_ingest',
        p_decision_outcome := 'recorded',
        p_performed_by_system := 'record_bank_statement_event_v1',
        p_correlation_id := public.current_correlation_id(),
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'event_type', v_event_type,
          'direction', v_direction,
          'amount', v_amount,
          'currency', v_currency,
          'occurred_at', v_occurred_at,
          'idempotency_key', v_idempotency_key
        )),
        p_decision_reason := NULL,
        p_settings_resolution_id := NULL
      );

      SELECT r.finance_event_id, r.created
        INTO STRICT finance_event_id, created
        FROM public.record_finance_event_v1(
          jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org_id,
            'event_type', v_event_type,
            'direction', v_direction,
            'amount', v_amount,
            'currency', v_currency,
            'account_type', 'bank_account',
            'account_id', v_bank_account_id,
            'subject_type', 'bank_account',
            'subject_id', v_bank_account_id,
            'decision_log_id', v_decision_id,
            'settings_resolution_id', NULL,
            'idempotency_key', v_idempotency_key,
            'metadata', v_metadata,
            'occurred_at', v_occurred_at
          ))
        ) AS r;

      IF created THEN
        decision_log_id := v_decision_id;
        RETURN NEXT;
        RETURN;
      END IF;
      RAISE SQLSTATE 'MX001' USING MESSAGE = 'Concurrent finance event replay';
    EXCEPTION WHEN SQLSTATE 'MX001' THEN
      IF created IS DISTINCT FROM FALSE THEN RAISE; END IF;
    END;
  END IF;

  -- A dedupe UUID alone is not evidence of the original statement's identity.
  -- Require an unambiguous ledger receipt and return its original decision.
  BEGIN
    SELECT e.account_type, e.account_id, e.subject_type, e.subject_id,
           e.event_type, e.idempotency_key, e.decision_log_id
      INTO STRICT v_prior
      FROM public.finance_events e
     WHERE e.organization_id = v_org_id AND e.id = finance_event_id;
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'Missing or ambiguous bank statement receipt' USING ERRCODE = '23505';
  END;
  IF v_prior.account_type IS DISTINCT FROM 'bank_account' OR v_prior.account_id IS DISTINCT FROM v_bank_account_id
     OR v_prior.subject_type IS DISTINCT FROM 'bank_account' OR v_prior.subject_id IS DISTINCT FROM v_bank_account_id
     OR v_prior.idempotency_key IS DISTINCT FROM v_idempotency_key OR v_prior.event_type IS DISTINCT FROM v_event_type
     OR v_prior.decision_log_id IS NULL THEN
    RAISE EXCEPTION 'Idempotency key does not identify this bank statement account' USING ERRCODE = '23505';
  END IF;
  decision_log_id := v_prior.decision_log_id;
  created := FALSE;
  RETURN NEXT;
END;
$function$;

COMMENT ON FUNCTION public.record_bank_statement_event_v1(JSONB) IS
  'Service-only bank statement ingestion. Lock the tenant account and return the original ledger and decision IDs on same-account replay.';

REVOKE ALL ON FUNCTION public.record_bank_statement_event_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_bank_statement_event_v1(JSONB) TO service_role;

-- Preserve both caller identifiers through the Console boundary. Resolving
-- either one and overwriting the other would hide conflicts from the service.
CREATE OR REPLACE FUNCTION public.ui_record_bank_statement_event_v1(
  p_args JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_org_id UUID := public.current_user_org_id();
  v_requested_org_id UUID := NULL;
  v_bank_account_id UUID := NULL;
  v_bank_account_key TEXT := lower(NULLIF(btrim(COALESCE(v_args->>'bank_account_key', '')), ''));
  v_resolved_bank_account_id UUID := NULL;
  v_resolved_bank_account_key TEXT := NULL;
  v_metadata JSONB := COALESCE(v_args->'metadata', '{}'::jsonb);
  v_payload JSONB;
  v_result RECORD;
BEGIN
  IF jsonb_typeof(v_args) <> 'object' THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 expects JSON object input'
      USING ERRCODE = '23514';
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 requires authenticated organization scope'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_requested_org_id := NULLIF(v_args->>'organization_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Invalid organization_id' USING ERRCODE = '23514';
  END;

  IF v_requested_org_id IS NOT NULL AND v_requested_org_id IS DISTINCT FROM v_org_id THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 cannot ingest statement lines for another organization'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_capability_v1('finance.write', 'tenant', v_org_id) THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 requires finance.write capability'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_bank_account_id := NULLIF(v_args->>'bank_account_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Invalid bank_account_id' USING ERRCODE = '23514';
  END;

  SELECT ba.id, ba.key
    INTO v_resolved_bank_account_id, v_resolved_bank_account_key
    FROM public.bank_accounts ba
   WHERE ba.organization_id = v_org_id
     AND ba.is_active IS TRUE
     AND (v_bank_account_id IS NOT NULL OR v_bank_account_key IS NOT NULL)
     AND (v_bank_account_id IS NULL OR ba.id = v_bank_account_id)
     AND (v_bank_account_key IS NULL OR ba.key = v_bank_account_key);

  IF v_resolved_bank_account_id IS NULL THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 requires an active bank account in the caller organization'
      USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(v_metadata) <> 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  v_payload :=
    v_args
    || jsonb_build_object(
      'organization_id', v_org_id,
      'bank_account_id', v_resolved_bank_account_id,
      'bank_account_key', v_resolved_bank_account_key,
      'metadata',
        v_metadata || jsonb_strip_nulls(jsonb_build_object(
          'ingested_via', 'console_v2_bank_recon',
          'ingested_by_user_id', auth.uid()
        ))
    );

  SELECT finance_event_id, created, decision_log_id
    INTO v_result
    FROM public.record_bank_statement_event_v1(v_payload)
   LIMIT 1;

  IF v_result.finance_event_id IS NULL THEN
    RAISE EXCEPTION 'ui_record_bank_statement_event_v1 did not return a finance_event_id'
      USING ERRCODE = '23514';
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'finance_event_id', v_result.finance_event_id,
    'created', COALESCE(v_result.created, FALSE),
    'decision_log_id', v_result.decision_log_id,
    'correlation_id', public.current_correlation_id(),
    'settings_resolution_id', NULL
  );
END;
$function$;

COMMENT ON FUNCTION public.ui_record_bank_statement_event_v1(JSONB) IS
  'Browser-safe Console V2 bank statement ingestion wrapper. Requires finance.write, scopes to current_user_org_id, validates active bank account ownership, then delegates to service-only record_bank_statement_event_v1.';

REVOKE ALL ON FUNCTION public.ui_record_bank_statement_event_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ui_record_bank_statement_event_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.ui_record_bank_statement_event_v1(JSONB) TO authenticated, service_role;

COMMIT;
