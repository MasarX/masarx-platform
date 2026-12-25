-- A reversed settlement can be read without finance access.
--
-- Reversing puts the work and the contract back to "completed", which looks like work nobody settled yet.
-- The only other trace in a list was the settlement batch, and people who read marketplace contracts without
-- finance access get no batches. Work packages and contracts now carry settlement_reversed_at, set by
-- marketplace_settlement_reverse_v1 and shown in both lists, in the contract room and in the api views.
--
-- Who may reverse: the partner, who gives the money back, or platform staff after deciding a dispute. The
-- company that pays cannot take its payment back alone, also not with a dispute: either side may close a
-- dispute, so a closed one does not prove that anybody agreed.
--
-- What is reversed: the amount and currency of the two posted ledger entries. The offer may say something else
-- by now, so without both entries nothing is reversed.
--
-- Nobody reads a row they could not read before. Grants: unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.marketplace_work_packages ADD COLUMN settlement_reversed_at timestamptz;
ALTER TABLE public.marketplace_contracts ADD COLUMN settlement_reversed_at timestamptz;
COMMENT ON COLUMN public.marketplace_work_packages.settlement_reversed_at IS
  'When the settlement of this work was taken back. Empty when it never was.';
COMMENT ON COLUMN public.marketplace_contracts.settlement_reversed_at IS
  'When the settlement of this contract was taken back. Empty when it never was.';

CREATE OR REPLACE FUNCTION public.marketplace_settlement_reverse_v1(p_work_package_id uuid, p_reason text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_request public.marketplace_requests%ROWTYPE;
  v_amount NUMERIC := NULL;
  v_currency TEXT;
  v_requester_finance UUID;
  v_supplier_finance UUID;
  v_requester_finance_at TIMESTAMPTZ;
  v_supplier_finance_at TIMESTAMPTZ;
  v_requester_batch UUID;
  v_supplier_batch UUID;
  v_party UUID;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF v_org_id IS NULL AND NOT v_is_platform THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_contracts', 'write') THEN
    RAISE EXCEPTION 'marketplace_contracts.write capability required' USING ERRCODE = '42501';
  END IF;

  IF v_is_platform THEN
    PERFORM public.assert_capability_v1('marketplace_contracts.write', 'platform');
  ELSE
    PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT wp.request_id
       FROM public.marketplace_work_packages wp
      WHERE wp.id = p_work_package_id
        AND (v_is_platform OR wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
   )
   FOR UPDATE;

  SELECT *
    INTO v_wp
    FROM public.marketplace_work_packages wp
   WHERE wp.id = p_work_package_id
     AND (
       v_is_platform
       OR wp.requester_organization_id = v_org_id
       OR wp.supplier_organization_id = v_org_id
     )
   FOR UPDATE;

  IF v_wp.id IS NULL THEN
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  IF v_contract.id IS NULL OR (
    NOT v_is_platform
    AND v_org_id IS DISTINCT FROM v_contract.requester_organization_id
    AND v_org_id IS DISTINCT FROM v_contract.supplier_organization_id
  ) THEN
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_request FROM public.marketplace_requests WHERE id = v_wp.request_id FOR UPDATE;

  IF NOT v_is_platform AND v_org_id IS DISTINCT FROM v_contract.supplier_organization_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reversal_not_yours'));
  END IF;

  IF v_wp.status <> 'settled' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_settled'));
  END IF;

  SELECT e.amount, e.currency
    INTO v_amount, v_currency
    FROM public.finance_events e
    JOIN public.finance_events other
      ON other.organization_id = v_contract.supplier_organization_id
     AND other.subject_type = 'marketplace_contract'
     AND other.subject_id = v_contract.id
     AND other.idempotency_key = format('marketplace:%s:supplier:settlement', v_wp.id)
     AND other.amount = e.amount
     AND other.currency = e.currency
   WHERE e.organization_id = v_contract.requester_organization_id
     AND e.subject_type = 'marketplace_contract'
     AND e.subject_id = v_contract.id
     AND e.idempotency_key = format('marketplace:%s:requester:settlement', v_wp.id)
   LIMIT 1;

  -- NaN and Infinity sort above every number, so the upper bound refuses them too.
  IF v_amount IS NULL OR NOT (v_amount > 0 AND v_amount < 1000000000000) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_entries_missing'));
  END IF;

  SELECT finance_event_id, occurred_at
    INTO v_requester_finance, v_requester_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.requester_organization_id,
      p_event_type := 'marketplace_payable_reversal',
      p_direction := 'credit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'reason', v_reason,
        'role', 'requester'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:requester:settlement_reversal', v_wp.id)
    );

  SELECT finance_event_id, occurred_at
    INTO v_supplier_finance, v_supplier_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.supplier_organization_id,
      p_event_type := 'marketplace_receivable_reversal',
      p_direction := 'debit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'reason', v_reason,
        'role', 'supplier'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:supplier:settlement_reversal', v_wp.id)
    );

  v_requester_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.requester_organization_id,
    p_kind := 'billing',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_requester_finance,
    p_finance_occurred_at := v_requester_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'credit',
      'reason', v_reason
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:requester:settlement_reversal:billing_batch', v_wp.id)
  );

  v_supplier_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.supplier_organization_id,
    p_kind := 'payout',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_supplier_finance,
    p_finance_occurred_at := v_supplier_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'debit',
      'reason', v_reason
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:supplier:settlement_reversal:payout_batch', v_wp.id)
  );

  UPDATE public.marketplace_work_packages
     SET status = 'completed',
         settlement_reversed_at = now(),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'requester_finance_event_id', v_requester_finance,
             'supplier_finance_event_id', v_supplier_finance,
             'requester_settlement_batch_id', v_requester_batch,
             'supplier_settlement_batch_id', v_supplier_batch,
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_contracts
     SET status = 'completed',
         settlement_reversed_at = now(),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_contract.id;

  UPDATE public.marketplace_requests
     SET status = 'completed',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_request.id;

  -- Each company reads only its own events, so both get one.
  FOREACH v_party IN ARRAY ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id] LOOP
    PERFORM public.marketplace_append_event_v1(
      v_party,
      'marketplace_work_package',
      v_wp.id,
      'settlement.reversed',
      jsonb_build_object(
        'requester_finance_event_id', v_requester_finance,
        'supplier_finance_event_id', v_supplier_finance
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', 'completed',
    'requester_finance_event_id', v_requester_finance,
    'supplier_finance_event_id', v_supplier_finance,
    'requester_settlement_batch_id', v_requester_batch,
    'supplier_settlement_batch_id', v_supplier_batch
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_settlement_reverse_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_settlement_reverse_v1(uuid, text, jsonb) TO authenticated, service_role;

-- Settlements reversed before this column existed. The posted batch is the proof, not the metadata.
UPDATE public.marketplace_work_packages wp
   SET settlement_reversed_at = batch.created_at
  FROM public.settlement_batches batch
 WHERE batch.organization_id = wp.requester_organization_id
   AND batch.scope_type = 'marketplace_contract'
   AND batch.subject_id = wp.contract_id
   AND batch.status = 'posted'
   AND batch.idempotency_key = format('marketplace:%s:requester:settlement_reversal:billing_batch', wp.id);
UPDATE public.marketplace_contracts c
   SET settlement_reversed_at = wp.settlement_reversed_at
  FROM public.marketplace_work_packages wp
 WHERE wp.contract_id = c.id
   AND wp.settlement_reversed_at IS NOT NULL;

CREATE OR REPLACE VIEW api.marketplace_contracts WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  award_id,
  request_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  status,
  ownership_mode_key,
  settlement_mode_key,
  terms,
  metadata,
  activated_at,
  completed_at,
  cancelled_at,
  pending_change,
  settlement_reversed_at
FROM public.marketplace_contracts;

CREATE OR REPLACE VIEW api.marketplace_work_packages WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  contract_id,
  award_id,
  request_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  materializer_key,
  status,
  materialization_state,
  summary,
  execution_ref,
  metadata,
  materialized_at,
  completed_at,
  cancelled_at,
  settlement_reversed_at
FROM public.marketplace_work_packages;

DO $registry$
DECLARE
  v_setting record;
  v_resources jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND ((s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL) OR s.scope_type = 'tenant')
    ORDER BY s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_agg(CASE
             WHEN r.value->>'key' IN ('marketplace_work_packages', 'marketplace_contracts')
              AND NOT r.value->'select' ? 'settlement_reversed_at'
               THEN jsonb_set(r.value, '{select}', (r.value->'select') || '["settlement_reversed_at"]'::jsonb)
             ELSE r.value
           END ORDER BY r.ordinality)
      INTO v_resources
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY r;

    IF v_resources IS DISTINCT FROM v_setting.value->'resources' THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_setting.value, '{resources}', v_resources),
        'migration:20261225190520_marketplace_settlement_reversed_read_v1.sql', v_setting.schema_version,
        'Show when a marketplace settlement was reversed');
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

COMMIT;
