-- Send every driver withdrawal to finance, and pay it from one ledger.
--
-- Source of truth: finance_events with account_type 'driver_wallet' ("Driver earnings backed only by canonical
-- finance events"). The V2 app read account_type 'driver', which is the driver's cash account: COD cash the
-- driver is holding for the company. A driver could ask to withdraw COD money. V2 now reads driver_wallet.
-- Requests: tasks of type wallet_withdrawal_request, from either app, hold the money until finance refuses or
-- pays them. V2 requests that were only written to decision_log become such tasks here, so none is lost.
--
-- Effective grants: EXECUTE to authenticated and service_role on the three new api functions and their public
-- functions (list: finance.read; decide and adjust: finance.write; own tenant only; never on your own wallet).
-- The state helper is internal. The four replaced functions keep their grants, stated again below.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- The task type names finance as its queue, but the general task policy sent these tasks to "default".
DO $catalog$
DECLARE
  v_setting record;
  v_next jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'task_type_catalog'
    ORDER BY s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_set(v_setting.value, '{task_types}', jsonb_agg(CASE
        WHEN item->>'key' = 'wallet_withdrawal_request'
          AND NULLIF(item#>>'{metadata,assignment_defaults,queue_key}', '') IS NULL
        THEN item || jsonb_build_object('metadata', COALESCE(item->'metadata', '{}'::jsonb) || jsonb_build_object(
          'assignment_defaults', COALESCE(item#>'{metadata,assignment_defaults}', '{}'::jsonb)
            || jsonb_build_object('queue_key', COALESCE(NULLIF(item->>'default_queue_key', ''), 'finance'))))
        ELSE item END ORDER BY ordinal))
      INTO v_next
    FROM jsonb_array_elements(v_setting.value->'task_types') WITH ORDINALITY AS items(item, ordinal);
    IF v_next IS NOT NULL AND v_next IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1('task_type_catalog', v_setting.scope_type, v_setting.scope_id, v_next,
        'migration:20261226190110_driver_wallet_withdrawals_v1.sql', v_setting.schema_version,
        'Send driver withdrawal requests to the finance queue');
    END IF;
  END LOOP;
END;
$catalog$;

CREATE FUNCTION public.driver_withdrawal_state_v1(p_task public.tasks)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO public, pg_temp
AS $function$
  SELECT CASE
    WHEN NULLIF(p_task.metadata->>'payout_finance_event_id', '') IS NOT NULL THEN 'paid'
    WHEN p_task.canceled_at IS NOT NULL OR p_task.status IN ('rejected', 'canceled', 'cancelled') THEN 'rejected'
    WHEN p_task.metadata->>'withdrawal_decision' = 'approved' THEN 'approved'
    ELSE 'requested'
  END;
$function$;
REVOKE ALL ON FUNCTION public.driver_withdrawal_state_v1(public.tasks) FROM PUBLIC, anon, authenticated, service_role;

-- Same as before; a refused or cancelled request no longer holds money.
CREATE OR REPLACE FUNCTION public.compute_driver_wallet_summary_v1(p_organization_id uuid, p_driver_user_id uuid, p_currency text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security TO on
AS $function$
DECLARE
  currency_code TEXT:=upper(NULLIF(btrim(COALESCE(p_currency,'')),''));
  balance_amount NUMERIC:=0;
  remitted_amount NUMERIC:=0;
  reserved_amount NUMERIC:=0;
BEGIN
  IF p_organization_id IS NULL OR p_driver_user_id IS NULL
    OR currency_code IS NULL OR currency_code !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'driver_wallet_invalid_scope' USING ERRCODE='22023';
  END IF;
  SELECT COALESCE(sum(CASE direction WHEN 'in' THEN amount ELSE -amount END),0),
    COALESCE(sum(amount) FILTER(WHERE direction='out' AND event_type='payout'),0)
  INTO balance_amount,remitted_amount
  FROM public.finance_events
  WHERE organization_id=p_organization_id AND account_type='driver_wallet'
    AND account_id=p_driver_user_id AND upper(currency)=currency_code;

  SELECT COALESCE(sum((t.metadata->>'requested_amount')::numeric),0)
  INTO reserved_amount
  FROM public.tasks t JOIN public.task_types tt ON tt.id=t.task_type_id
  WHERE t.organization_id=p_organization_id AND tt.key='wallet_withdrawal_request'
    AND t.resource_type='user' AND t.resource_id=p_driver_user_id
    AND upper(t.metadata->>'currency')=currency_code
    AND public.driver_withdrawal_state_v1(t) IN ('requested','approved')
    AND COALESCE(t.metadata->>'requested_amount','') ~ '^[0-9]+([.][0-9]+)?$';

  RETURN jsonb_build_object(
    'organization_id',p_organization_id,'driver_user_id',p_driver_user_id,
    'currency',currency_code,'balance',balance_amount::text,
    'remitted_payout',remitted_amount::text,
    'reserved_withdrawal',reserved_amount::text,
    'available',GREATEST(balance_amount-reserved_amount,0)::text);
END;
$function$;
REVOKE ALL ON FUNCTION public.compute_driver_wallet_summary_v1(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_driver_wallet_summary_v1(uuid, uuid, text) TO service_role;

-- V2 shows whole riyals. Round down, so the app never offers more than the wallet holds.
CREATE OR REPLACE FUNCTION public.compute_fieldops_wallet_summary_v1(p_organization_id uuid, p_user_id uuid, p_currency text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_currency TEXT := COALESCE(upper(NULLIF(btrim(p_currency), '')), public.shipment_create_currency_v1(p_organization_id));
  v_wallet JSONB;
  v_week_to_date NUMERIC := 0;
  v_breakdown JSONB := '[]'::jsonb;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'ledger_balance_sar', 0,
      'pending_withdrawal_sar', 0,
      'available_sar', 0,
      'week_to_date_sar', 0,
      'breakdown', '[]'::jsonb
    );
  END IF;
  v_wallet := public.compute_driver_wallet_summary_v1(p_organization_id, p_user_id, v_currency);

  SELECT COALESCE(sum(fe.amount), 0)
    INTO v_week_to_date
    FROM public.finance_events fe
   WHERE fe.organization_id = p_organization_id
     AND fe.account_type = 'driver_wallet'
     AND fe.account_id = p_user_id
     AND fe.direction = 'in'
     AND upper(fe.currency) = v_currency
     AND fe.occurred_at >= date_trunc('week', now());

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', 'finance-' || row.event_type,
               'label', initcap(replace(row.event_type, '_', ' ')),
               'meta', row.event_count::text || CASE WHEN row.event_count = 1 THEN ' event' ELSE ' events' END,
               'sar', round(row.amount_sar)::int
             )
             ORDER BY row.event_type
           ),
           '[]'::jsonb
         )
    INTO v_breakdown
    FROM (
      SELECT
        fe.event_type,
        count(*) AS event_count,
        sum(CASE fe.direction WHEN 'in' THEN fe.amount ELSE -fe.amount END) AS amount_sar
      FROM public.finance_events fe
      WHERE fe.organization_id = p_organization_id
        AND fe.account_type = 'driver_wallet'
        AND fe.account_id = p_user_id
        AND upper(fe.currency) = v_currency
        AND fe.occurred_at >= date_trunc('day', now())
      GROUP BY fe.event_type
    ) row;

  RETURN jsonb_build_object(
    'currency', v_currency,
    'ledger_balance_sar', trunc((v_wallet->>'balance')::numeric)::int,
    'pending_withdrawal_sar', round((v_wallet->>'reserved_withdrawal')::numeric)::int,
    'available_sar', trunc((v_wallet->>'available')::numeric)::int,
    'week_to_date_sar', trunc(v_week_to_date)::int,
    'breakdown', v_breakdown
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.compute_fieldops_wallet_summary_v1(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_fieldops_wallet_summary_v1(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.request_fieldops_wallet_withdraw_v1(p_amount_sar integer, p_idempotency_key uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_existing UUID;
  v_existing_inputs JSONB;
  v_existing_request_id UUID;
  v_decision_id UUID;
  v_request_id UUID := gen_random_uuid();
  v_currency TEXT;
  v_available_sar INT := 0;
  v_task_id UUID;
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

  v_currency := public.shipment_create_currency_v1(v_org);
  -- The same lock as ui_request_driver_wallet_withdrawal_v1 and the finance decision: one wallet, one writer.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_user_id::text || ':' || v_currency, 0));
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

  v_available_sar := COALESCE((public.compute_fieldops_wallet_summary_v1(v_org, v_user_id, v_currency)->>'available_sar')::int, 0);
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
                               'currency',             v_currency,
                               'available_sar_before', v_available_sar,
                               'actor_user_id',        v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  v_task_id := public.create_task_as_service_v1(jsonb_build_object(
    'task_type_key', 'wallet_withdrawal_request',
    'resource_type', 'user', 'resource_id', v_user_id,
    'idempotency_key', 'fieldops:wallet-withdrawal:' || v_user_id || ':' || p_idempotency_key,
    'actor_system', 'fieldops_mobile_v2',
    'context', jsonb_build_object('organization_id', v_org),
    'metadata', jsonb_build_object(
      'requested_amount', p_amount_sar, 'currency', v_currency, 'requested_by_user_id', v_user_id,
      'request_only', TRUE, 'request_id', v_request_id, 'decision_log_id', v_decision_id)));
  -- The key may already belong to a request from the other wallet screen.
  IF NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = v_task_id
      AND t.metadata->>'decision_log_id' = v_decision_id::text) THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 idempotency conflict' USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'requested',
    'request_id', v_request_id,
    'task_id', v_task_id,
    'available_sar_before', v_available_sar
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.request_fieldops_wallet_withdraw_v1(integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_fieldops_wallet_withdraw_v1(integer, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_wallet_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_wallet_summary JSONB;
  v_latest_withdrawal JSONB := NULL;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_wallet_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'wallet', jsonb_build_object(
        'balance_sar', 0,
        'week_to_date_sar', 0,
        'posts_to_bank_label', 'Posts to bank Monday'
      ),
      'week', '[]'::jsonb,
      'breakdown', '[]'::jsonb,
      'latest_withdrawal', NULL
    );
  END IF;

  v_wallet_summary := public.compute_fieldops_wallet_summary_v1(v_org, v_user_id);

  -- The finance task holds the outcome; the decision log only holds the first answer.
  SELECT jsonb_strip_nulls(jsonb_build_object(
           'decision_log_id', COALESCE(t.metadata->>'decision_log_id', (
             SELECT te.decision_log_id::text FROM public.task_events te
             WHERE te.task_id = t.id AND te.decision_log_id IS NOT NULL
             ORDER BY te.task_version LIMIT 1)),
           'request_id', COALESCE(t.metadata->>'request_id', t.id::text),
           'state', public.driver_withdrawal_state_v1(t),
           'amount_sar', round((t.metadata->>'requested_amount')::numeric)::int,
           'currency', upper(t.metadata->>'currency'),
           'requested_at', t.created_at,
           'reason', CASE WHEN public.driver_withdrawal_state_v1(t) = 'rejected' THEN t.status_reason END,
           'payment_reference', t.metadata->>'payment_reference'
         ))
    INTO v_latest_withdrawal
    FROM public.tasks t
    JOIN public.task_types tt ON tt.id = t.task_type_id
   WHERE t.organization_id = v_org
     AND tt.key = 'wallet_withdrawal_request'
     AND t.resource_type = 'user'
     AND t.resource_id = v_user_id
     AND upper(t.metadata->>'currency') = v_wallet_summary->>'currency'
     AND COALESCE(t.metadata->>'requested_amount', '') ~ '^[0-9]+([.][0-9]+)?$'
   ORDER BY t.created_at DESC, t.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'wallet', jsonb_build_object(
      'currency', v_wallet_summary->>'currency',
      'balance_sar', COALESCE((v_wallet_summary->>'available_sar')::int, 0),
      'week_to_date_sar', COALESCE((v_wallet_summary->>'week_to_date_sar')::int, 0),
      'posts_to_bank_label', 'Posts to bank Monday'
    ),
    'week', '[]'::jsonb,
    'breakdown', COALESCE(v_wallet_summary->'breakdown', '[]'::jsonb),
    'latest_withdrawal', v_latest_withdrawal
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_wallet_v1(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_wallet_v1(text, jsonb) TO authenticated, service_role;

-- Anyone with tasks.complete, the driver included, could close or cancel these tasks through the shared task
-- actions, and a task made or edited with a decision in its metadata would count as approved or paid. Only the finance
-- decision below may finish one, record a decision, or change the driver, the amount or the currency.
CREATE FUNCTION public.guard_driver_withdrawal_task_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_final constant text[] := ARRAY['completed', 'rejected', 'canceled', 'cancelled'];
  v_decision constant text[] := ARRAY['withdrawal_decision', 'withdrawal_decided_at', 'withdrawal_decided_by',
    'payment_reference', 'payout_finance_event_id'];
  v_decided boolean := COALESCE(NEW.metadata ?| v_decision, false) OR NEW.status = ANY(v_final) OR NEW.canceled_at IS NOT NULL;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_decided := (NEW.status IS DISTINCT FROM OLD.status AND (NEW.status = ANY(v_final) OR OLD.status = ANY(v_final)))
      OR (NEW.task_type_id, NEW.organization_id, NEW.resource_type, NEW.resource_id, NEW.canceled_at)
        IS DISTINCT FROM (OLD.task_type_id, OLD.organization_id, OLD.resource_type, OLD.resource_id, OLD.canceled_at)
      OR EXISTS (SELECT 1 FROM unnest(v_decision || ARRAY['requested_amount', 'currency']) k
        WHERE NEW.metadata->k IS DISTINCT FROM OLD.metadata->k);
  END IF;
  IF v_decided
     AND COALESCE(current_setting('app.driver_withdrawal_task_id', true), '') IS DISTINCT FROM NEW.id::text
     AND EXISTS (SELECT 1 FROM public.task_types tt WHERE tt.key = 'wallet_withdrawal_request'
       AND (tt.id = NEW.task_type_id OR (TG_OP = 'UPDATE' AND tt.id = OLD.task_type_id))) THEN
    RAISE EXCEPTION 'driver_withdrawal_finance_decision_required' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_driver_withdrawal_task_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_tasks_guard_driver_withdrawal_v1
  BEFORE INSERT OR UPDATE OF status, task_type_id, organization_id, resource_type, resource_id, canceled_at, metadata
  ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.guard_driver_withdrawal_task_v1();

-- Open requests first with the driver's current wallet, then the newest finished ones.
CREATE FUNCTION public.ui_list_driver_withdrawals_v1(p_limit integer DEFAULT 500)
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
    RAISE EXCEPTION 'driver_withdrawal_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.read', 'tenant', v_org);

  WITH requests AS (
    SELECT t.*, public.driver_withdrawal_state_v1(t) AS state
    FROM public.tasks t
    WHERE t.organization_id = v_org
      AND t.task_type_id = (SELECT tt.id FROM public.task_types tt
        WHERE tt.organization_id = v_org AND tt.key = 'wallet_withdrawal_request')
  ), page AS (
    SELECT * FROM requests
    ORDER BY (state IN ('requested', 'approved')) DESC, created_at DESC, id DESC
    LIMIT v_limit
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM requests),
    'items', COALESCE(jsonb_agg(jsonb_build_object(
      'id', page.id,
      'driver_user_id', page.resource_id,
      'driver_name', COALESCE(NULLIF(btrim(u.full_name), ''), u.email),
      'driver_code', dp.driver_code,
      'amount', page.metadata->>'requested_amount',
      'currency', upper(page.metadata->>'currency'),
      'state', page.state,
      'requested_at', page.created_at,
      'decided_at', page.metadata->>'withdrawal_decided_at',
      'reason', page.status_reason,
      'payment_reference', page.metadata->>'payment_reference',
      'wallet_balance', wallet.summary->>'balance',
      'is_own', page.resource_id = auth.uid()
    ) ORDER BY (page.state IN ('requested', 'approved')) DESC, page.created_at DESC, page.id DESC), '[]'::jsonb))
  INTO v_result
  FROM page
  LEFT JOIN public.users u ON u.id = page.resource_id AND u.organization_id = v_org
  LEFT JOIN LATERAL (SELECT d.driver_code FROM public.driver_profiles d
    WHERE d.user_id = page.resource_id AND d.organization_id = v_org LIMIT 1) dp ON TRUE
  LEFT JOIN LATERAL (SELECT public.compute_driver_wallet_summary_v1(v_org, page.resource_id, page.metadata->>'currency') AS summary
    WHERE page.state IN ('requested', 'approved') AND page.metadata->>'currency' ~ '^[A-Za-z]{3}$') wallet ON TRUE;
  RETURN v_result;
END;
$function$;

CREATE FUNCTION public.decide_driver_withdrawal_v1(
  p_task_id uuid, p_decision text, p_reason text, p_payment_reference text, p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor constant uuid := auth.uid();
  v_org constant uuid := public.current_user_org_id();
  v_reason constant text := NULLIF(btrim(p_reason), '');
  v_reference constant text := NULLIF(btrim(p_payment_reference), '');
  v_key constant text := NULLIF(btrim(p_idempotency_key), '');
  v_task public.tasks%ROWTYPE;
  v_event record;
  v_state text;
  v_status text;
  v_amount numeric;
  v_currency text;
  v_balance numeric;
  v_promised numeric;
  v_decision_id uuid;
  v_finance_event_id uuid;
  v_inputs jsonb;
BEGIN
  IF v_actor IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_withdrawal_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.write', 'tenant', v_org);
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'refuse', 'mark_paid') THEN
    RAISE EXCEPTION 'driver_withdrawal_decision_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'driver_withdrawal_idempotency_key_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_decision = 'refuse' AND (v_reason IS NULL OR length(v_reason) > 500) THEN
    RAISE EXCEPTION 'driver_withdrawal_reason_required' USING ERRCODE = '22023';
  END IF;
  IF p_decision = 'mark_paid' AND (v_reference IS NULL OR length(v_reference) > 120) THEN
    RAISE EXCEPTION 'driver_withdrawal_payment_reference_required' USING ERRCODE = '22023';
  END IF;

  SELECT t.* INTO v_task FROM public.tasks t JOIN public.task_types tt ON tt.id = t.task_type_id
  WHERE t.id = p_task_id AND t.organization_id = v_org AND tt.key = 'wallet_withdrawal_request';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'driver_withdrawal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_task.resource_id = v_actor THEN
    RAISE EXCEPTION 'driver_withdrawal_own_request' USING ERRCODE = '42501';
  END IF;
  v_currency := upper(v_task.metadata->>'currency');
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_task.resource_id::text || ':' || v_currency, 0));
  SELECT * INTO v_task FROM public.tasks t WHERE t.id = p_task_id FOR UPDATE;

  v_inputs := jsonb_strip_nulls(jsonb_build_object('withdrawal_decision', p_decision, 'reason', v_reason,
    'payment_reference', v_reference));
  SELECT te.id, te.payload INTO v_event FROM public.task_events te
  WHERE te.task_id = v_task.id AND te.idempotency_key = 'driver-withdrawal:' || v_key;
  IF FOUND THEN
    IF NOT v_event.payload @> v_inputs THEN
      RAISE EXCEPTION 'driver_withdrawal_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object('status', 'existing', 'task_id', v_task.id, 'state', public.driver_withdrawal_state_v1(v_task));
  END IF;

  v_state := public.driver_withdrawal_state_v1(v_task);
  IF NOT ((p_decision = 'approve' AND v_state = 'requested')
      OR (p_decision = 'refuse' AND v_state IN ('requested', 'approved'))
      OR (p_decision = 'mark_paid' AND v_state = 'approved')) THEN
    RAISE EXCEPTION 'driver_withdrawal_state_changed' USING ERRCODE = '55000', DETAIL = v_state;
  END IF;

  v_amount := (v_task.metadata->>'requested_amount')::numeric;
  IF p_decision <> 'refuse' THEN
    v_balance := (public.compute_driver_wallet_summary_v1(v_org, v_task.resource_id, v_currency)->>'balance')::numeric;
    -- Money already promised to other approved requests is not free.
    SELECT COALESCE(sum((t.metadata->>'requested_amount')::numeric), 0) INTO v_promised
    FROM public.tasks t
    WHERE t.organization_id = v_org AND t.task_type_id = v_task.task_type_id AND t.id <> v_task.id
      AND t.resource_id = v_task.resource_id AND upper(t.metadata->>'currency') = v_currency
      AND public.driver_withdrawal_state_v1(t) = 'approved';
    IF v_amount > (v_balance - CASE WHEN p_decision = 'approve' THEN v_promised ELSE 0 END) THEN
      RAISE EXCEPTION 'driver_wallet_insufficient_available_balance' USING ERRCODE = '23514';
    END IF;
  END IF;

  v_status := CASE p_decision WHEN 'approve' THEN 'in_progress' WHEN 'refuse' THEN 'rejected' ELSE 'completed' END;
  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'finance',
    p_resource_type := 'task',
    p_resource_id := v_task.id,
    p_decision_point := 'driver_withdrawal',
    p_decision_outcome := CASE p_decision WHEN 'approve' THEN 'approved' WHEN 'refuse' THEN 'rejected' ELSE 'paid' END,
    p_performed_by_system := 'decide_driver_withdrawal_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := v_inputs || jsonb_build_object('actor_user_id', v_actor, 'driver_user_id', v_task.resource_id,
      'amount', v_amount, 'currency', v_currency, 'from_state', v_state),
    p_decision_reason := v_reason,
    p_settings_resolution_id := NULL);

  IF p_decision = 'mark_paid' THEN
    SELECT f.finance_event_id INTO v_finance_event_id FROM public.record_finance_event_v1(jsonb_build_object(
      'organization_id', v_org, 'event_type', 'payout', 'direction', 'out', 'amount', v_amount, 'currency', v_currency,
      'account_type', 'driver_wallet', 'account_id', v_task.resource_id, 'subject_type', 'task', 'subject_id', v_task.id,
      'decision_log_id', v_decision_id, 'idempotency_key', 'driver-withdrawal:' || v_task.id || ':payout',
      'metadata', jsonb_build_object('payment_reference', v_reference, 'actor_user_id', v_actor))) f;
  END IF;

  PERFORM set_config('app.driver_withdrawal_task_id', v_task.id::text, true);
  UPDATE public.tasks SET
    status = v_status,
    status_reason = CASE WHEN p_decision = 'refuse' THEN v_reason END,
    started_at = COALESCE(started_at, now()),
    completed_at = CASE WHEN p_decision = 'mark_paid' THEN now() END,
    canceled_at = CASE WHEN p_decision = 'refuse' THEN now() END,
    version = version + 1,
    metadata = metadata || jsonb_strip_nulls(jsonb_build_object(
      'withdrawal_decision', CASE p_decision WHEN 'approve' THEN 'approved' WHEN 'refuse' THEN 'rejected' ELSE 'paid' END,
      'withdrawal_decided_at', now(), 'withdrawal_decided_by', v_actor,
      'payment_reference', v_reference, 'payout_finance_event_id', v_finance_event_id))
  WHERE id = v_task.id;
  PERFORM set_config('app.driver_withdrawal_task_id', '', true);

  INSERT INTO public.task_events(task_id, organization_id, event_type, from_status, to_status, actor_user_id,
    payload, idempotency_key, task_version, decision_log_id)
  VALUES (v_task.id, v_org, 'status_changed', v_task.status, v_status, v_actor,
    v_inputs || jsonb_build_object('amount', v_amount, 'currency', v_currency),
    'driver-withdrawal:' || v_key, v_task.version + 1, v_decision_id);

  SELECT * INTO v_task FROM public.tasks t WHERE t.id = p_task_id;
  RETURN jsonb_build_object('status', 'recorded', 'task_id', v_task.id, 'state', public.driver_withdrawal_state_v1(v_task));
END;
$function$;

-- Nothing else credits a driver wallet yet. Finance records earnings or a deduction, with a reason.
CREATE FUNCTION public.adjust_driver_wallet_v1(
  p_driver_user_id uuid, p_direction text, p_amount numeric, p_currency text, p_reason text, p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor constant uuid := auth.uid();
  v_org constant uuid := public.current_user_org_id();
  v_reason constant text := NULLIF(btrim(p_reason), '');
  v_currency constant text := upper(NULLIF(btrim(p_currency), ''));
  v_key constant text := NULLIF(btrim(p_idempotency_key), '');
  v_event_key text;
  v_existing public.finance_events%ROWTYPE;
  v_decision_id uuid;
  v_event_id uuid;
BEGIN
  IF v_actor IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_wallet_adjustment_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.write', 'tenant', v_org);
  IF p_driver_user_id = v_actor THEN
    RAISE EXCEPTION 'driver_wallet_adjustment_own_wallet' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.driver_profiles d WHERE d.user_id = p_driver_user_id AND d.organization_id = v_org) THEN
    RAISE EXCEPTION 'driver_wallet_driver_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF p_direction IS NULL OR p_direction NOT IN ('in', 'out') OR p_amount IS NULL OR p_amount <= 0
     OR p_amount > 1000000 OR p_amount <> round(p_amount, 3) THEN
    RAISE EXCEPTION 'driver_wallet_invalid_amount' USING ERRCODE = '22023';
  END IF;
  IF v_currency IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.resolve_settings_row_from_policy_context_v1(
      'currency_precision_policy', jsonb_build_object('organization_id', v_org)) policy
    WHERE policy.value #>> ARRAY['currencies', v_currency, 'code'] = v_currency
  ) THEN
    RAISE EXCEPTION 'driver_wallet_invalid_currency' USING ERRCODE = '22023';
  END IF;
  IF v_reason IS NULL OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'driver_wallet_reason_required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'driver_wallet_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || p_driver_user_id::text || ':' || v_currency, 0));
  v_event_key := 'driver-wallet-adjustment:' || v_actor || ':' || v_key;
  SELECT fe.* INTO v_existing FROM public.finance_events fe
  WHERE fe.organization_id = v_org AND fe.idempotency_key = v_event_key;
  IF FOUND THEN
    IF (v_existing.account_id, v_existing.direction, v_existing.amount, v_existing.currency, v_existing.metadata->>'reason')
       IS DISTINCT FROM (p_driver_user_id, p_direction, p_amount, v_currency, v_reason) THEN
      RAISE EXCEPTION 'driver_wallet_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object('status', 'existing', 'finance_event_id', v_existing.id,
      'wallet', public.compute_driver_wallet_summary_v1(v_org, p_driver_user_id, v_currency));
  END IF;
  IF p_direction = 'out' AND p_amount >
     (public.compute_driver_wallet_summary_v1(v_org, p_driver_user_id, v_currency)->>'available')::numeric THEN
    RAISE EXCEPTION 'driver_wallet_insufficient_available_balance' USING ERRCODE = '23514';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'finance',
    p_resource_type := 'user',
    p_resource_id := p_driver_user_id,
    p_decision_point := 'driver_wallet_adjustment',
    p_decision_outcome := 'recorded',
    p_performed_by_system := 'adjust_driver_wallet_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_build_object('actor_user_id', v_actor, 'direction', p_direction, 'amount', p_amount,
      'currency', v_currency),
    p_decision_reason := v_reason,
    p_settings_resolution_id := NULL);
  SELECT f.finance_event_id INTO v_event_id FROM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', v_org, 'event_type', 'adjustment', 'direction', p_direction, 'amount', p_amount,
    'currency', v_currency, 'account_type', 'driver_wallet', 'account_id', p_driver_user_id,
    'subject_type', 'user', 'subject_id', p_driver_user_id, 'decision_log_id', v_decision_id,
    'idempotency_key', v_event_key,
    'metadata', jsonb_build_object('reason', v_reason, 'actor_user_id', v_actor))) f;
  RETURN jsonb_build_object('status', 'recorded', 'finance_event_id', v_event_id,
    'wallet', public.compute_driver_wallet_summary_v1(v_org, p_driver_user_id, v_currency));
END;
$function$;

CREATE FUNCTION api.ui_list_driver_withdrawals_v1(p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_list_driver_withdrawals_v1(p_limit); $function$;
CREATE FUNCTION api.decide_driver_withdrawal_v1(p_task_id uuid, p_decision text, p_idempotency_key text,
  p_reason text DEFAULT NULL, p_payment_reference text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.decide_driver_withdrawal_v1(p_task_id, p_decision, p_reason, p_payment_reference, p_idempotency_key); $function$;
CREATE FUNCTION api.adjust_driver_wallet_v1(p_driver_user_id uuid, p_direction text, p_amount numeric,
  p_currency text, p_reason text, p_idempotency_key text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.adjust_driver_wallet_v1(p_driver_user_id, p_direction, p_amount, p_currency, p_reason, p_idempotency_key); $function$;

REVOKE ALL ON FUNCTION public.ui_list_driver_withdrawals_v1(integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.decide_driver_withdrawal_v1(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.adjust_driver_wallet_v1(uuid, text, numeric, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_list_driver_withdrawals_v1(integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.decide_driver_withdrawal_v1(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.adjust_driver_wallet_v1(uuid, text, numeric, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_list_driver_withdrawals_v1(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_driver_withdrawal_v1(uuid, text, text, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.adjust_driver_wallet_v1(uuid, text, numeric, text, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_list_driver_withdrawals_v1(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.decide_driver_withdrawal_v1(uuid, text, text, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.adjust_driver_wallet_v1(uuid, text, numeric, text, text, text) TO authenticated, service_role;

-- Give finance every V2 request that so far only exists in the decision log. The task key is the one
-- request_fieldops_wallet_withdraw_v1 uses, so a retry from the phone finds the same request.
CREATE FUNCTION public.backfill_driver_withdrawal_tasks_v1()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_log record;
  v_task_id uuid;
  v_count integer := 0;
BEGIN
  FOR v_log IN
    SELECT dl.id, dl.organization_id, dl.resource_id, dl.correlation_id, dl."timestamp" AS requested_at,
      (dl.decision_inputs->>'actor_user_id')::uuid AS driver_user_id, dl.decision_inputs->>'amount_sar' AS amount,
      upper(COALESCE(NULLIF(btrim(dl.decision_inputs->>'currency'), ''), 'SAR')) AS currency
    FROM public.decision_log dl
    JOIN public.organizations o ON o.id = dl.organization_id
    WHERE dl.decision_category = 'fieldops_wallet_withdraw'
      AND dl.performed_by_system = 'fieldops_mobile_v2'
      AND dl.decision_outcome = 'requested'
      AND dl.decision_inputs->>'actor_user_id' ~ '^[0-9a-fA-F-]{36}$'
      AND dl.decision_inputs->>'amount_sar' ~ '^[0-9]+([.][0-9]+)?$'
      AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.organization_id = dl.organization_id
        AND t.metadata->>'decision_log_id' = dl.id::text)
    ORDER BY dl."timestamp", dl.id
  LOOP
    PERFORM set_config('app.actor_user_id', v_log.driver_user_id::text, true);
    v_task_id := public.create_task_as_service_v1(jsonb_build_object(
      'task_type_key', 'wallet_withdrawal_request',
      'resource_type', 'user', 'resource_id', v_log.driver_user_id,
      'idempotency_key', 'fieldops:wallet-withdrawal:' || v_log.driver_user_id || ':' || COALESCE(v_log.correlation_id, v_log.id),
      'actor_system', 'migration:20261226190110_driver_wallet_withdrawals_v1.sql',
      'context', jsonb_build_object('organization_id', v_log.organization_id),
      'metadata', jsonb_build_object(
        'requested_amount', v_log.amount::numeric, 'currency', v_log.currency, 'requested_by_user_id', v_log.driver_user_id,
        'request_only', TRUE, 'request_id', v_log.resource_id, 'decision_log_id', v_log.id)));
    UPDATE public.tasks SET created_at = v_log.requested_at WHERE id = v_task_id;
    v_count := v_count + 1;
  END LOOP;
  PERFORM set_config('app.actor_user_id', '', true);
  RETURN v_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.backfill_driver_withdrawal_tasks_v1() FROM PUBLIC, anon, authenticated, service_role;
SELECT public.backfill_driver_withdrawal_tasks_v1();

COMMIT;
