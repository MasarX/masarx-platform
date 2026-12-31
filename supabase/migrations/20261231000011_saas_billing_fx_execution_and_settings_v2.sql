-- BILL-17. Revalidate scheduled currency conversions at execution and keep
-- billing settings writes on the active v2 contract.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.saas_normalize_billing_policy_v2(p_policy JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_current JSONB := COALESCE(public.resolve_settings('saas_billing_policy', 'global', NULL), '{}'::jsonb);
  v_policy JSONB;
BEGIN
  IF jsonb_typeof(p_policy) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'saas_billing_policy_invalid' USING ERRCODE = '22023';
  END IF;
  -- Preserve omitted v2 fields for v1 clients. Explicit rates replace the entire
  -- map so removing a currency pair actually revokes its authorization.
  v_policy := public.jsonb_deep_merge(v_current, p_policy);
  IF p_policy #> '{fx_policy,rates}' IS NOT NULL THEN
    v_policy := jsonb_set(v_policy, '{fx_policy,rates}', p_policy #> '{fx_policy,rates}');
  END IF;

  IF jsonb_typeof(v_policy->'tax_rate') IS DISTINCT FROM 'number'
     OR (v_policy->>'tax_rate')::numeric < 0 OR (v_policy->>'tax_rate')::numeric > 1
     OR jsonb_typeof(v_policy->'payment_terms_days') IS DISTINCT FROM 'number'
     OR (v_policy->>'payment_terms_days')::numeric <> trunc((v_policy->>'payment_terms_days')::numeric)
     OR (v_policy->>'payment_terms_days')::integer NOT BETWEEN 0 AND 120
     OR jsonb_typeof(v_policy->'grace_days') IS DISTINCT FROM 'number'
     OR (v_policy->>'grace_days')::numeric <> trunc((v_policy->>'grace_days')::numeric)
     OR (v_policy->>'grace_days')::integer NOT BETWEEN 0 AND 120
     OR jsonb_typeof(v_policy->'invoice_prefix') IS DISTINCT FROM 'string'
     OR v_policy->>'invoice_prefix' !~ '^[A-Z0-9]{1,10}$'
     OR jsonb_typeof(v_policy->'seller') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_policy->'bank_transfer') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_policy->'fx_policy') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_policy->'fx_policy'->'mode') IS DISTINCT FROM 'string'
     OR v_policy->'fx_policy'->>'mode' NOT IN ('same_currency', 'explicit_rates')
     OR jsonb_typeof(v_policy->'fx_policy'->'rates') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'saas_billing_policy_invalid' USING ERRCODE = '22023';
  END IF;

  IF v_policy - ARRAY['tax_rate', 'payment_terms_days', 'grace_days', 'invoice_prefix', 'seller', 'bank_transfer', 'fx_policy'] <> '{}'::jsonb
     OR (v_policy->'seller') - ARRAY['legal_name', 'vat_number', 'address', 'email'] <> '{}'::jsonb
     OR (v_policy->'bank_transfer') - ARRAY['bank_name', 'account_name', 'iban'] <> '{}'::jsonb
     OR (v_policy->'fx_policy') - ARRAY['mode', 'rates'] <> '{}'::jsonb
     OR EXISTS (SELECT FROM jsonb_each(v_policy->'seller') WHERE jsonb_typeof(value) <> 'string')
     OR EXISTS (SELECT FROM jsonb_each(v_policy->'bank_transfer') WHERE jsonb_typeof(value) <> 'string')
     OR EXISTS (SELECT FROM jsonb_each(v_policy #> '{fx_policy,rates}')
                WHERE CASE WHEN jsonb_typeof(value) = 'number' THEN value::numeric <= 0 ELSE TRUE END) THEN
    RAISE EXCEPTION 'saas_billing_policy_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN v_policy;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RAISE EXCEPTION 'saas_billing_policy_invalid' USING ERRCODE = '22023';
END;
$function$;

REVOKE ALL ON FUNCTION public.saas_normalize_billing_policy_v2(JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.saas_billing_run_v1(p_now TIMESTAMPTZ DEFAULT now())
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_sub public.saas_subscriptions%ROWTYPE;
  v_org UUID;
  v_plan UUID;
  v_interval TEXT;
  v_price NUMERIC;
  v_anchor TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_run_key TEXT;
  v_receipt public.saas_billing_run_receipts%ROWTYPE;
  v_attempt INTEGER;
  v_current_currency TEXT;
  v_target_currency TEXT;
  v_fx_rate NUMERIC;
  v_policy JSONB;
  v_renewed INTEGER := 0;
  v_ended INTEGER := 0;
  v_failed INTEGER := 0;
  v_dead_letter INTEGER := 0;
  v_max_attempts CONSTANT INTEGER := 5;
BEGIN
  v_policy := public.resolve_settings('saas_billing_policy', 'global', NULL);
  FOR v_sub IN SELECT * FROM public.saas_subscriptions
    WHERE canceled_at IS NULL AND current_period_end <= p_now
    ORDER BY current_period_end FOR UPDATE SKIP LOCKED
  LOOP
    v_run_key := format('subscription:%s:%s', v_sub.organization_id,
      to_char(v_sub.current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
    INSERT INTO public.saas_billing_run_receipts (run_key, organization_id, subscription_period_end, status)
    VALUES (v_run_key, v_sub.organization_id, v_sub.current_period_end, 'processing')
    ON CONFLICT (run_key) DO NOTHING;
    SELECT * INTO v_receipt FROM public.saas_billing_run_receipts WHERE run_key = v_run_key FOR UPDATE;
    IF v_receipt.status = 'succeeded' OR v_receipt.status = 'dead_letter'
       OR (v_receipt.status = 'retry' AND v_receipt.next_attempt_at > p_now) THEN
      IF v_receipt.status = 'dead_letter' THEN v_dead_letter := v_dead_letter + 1; END IF;
      CONTINUE;
    END IF;
    v_attempt := v_receipt.attempt_count + 1;
    UPDATE public.saas_billing_run_receipts
    SET status = 'processing', attempt_count = v_attempt, started_at = p_now,
        updated_at = p_now, last_error_code = NULL, last_error_detail = NULL
    WHERE id = v_receipt.id;
    BEGIN
      IF v_sub.cancel_at_period_end OR v_sub.status = 'suspended' THEN
        UPDATE public.saas_subscriptions SET status = 'canceled', canceled_at = p_now,
          cancel_at_period_end = FALSE, scheduled_plan_version_id = NULL, scheduled_interval = NULL,
          version = version + 1 WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.canceled', v_sub.plan_version_id,
          jsonb_build_object('reason', CASE WHEN v_sub.cancel_at_period_end THEN v_sub.cancel_reason ELSE 'unpaid' END));
        v_ended := v_ended + 1;
      ELSE
        v_plan := COALESCE(v_sub.scheduled_plan_version_id, v_sub.plan_version_id);
        v_interval := COALESCE(v_sub.scheduled_interval, v_sub.billing_interval);
        SELECT v.currency INTO v_current_currency FROM public.saas_plan_versions v WHERE v.id = v_sub.plan_version_id;
        SELECT v.currency INTO v_target_currency FROM public.saas_plan_versions v WHERE v.id = v_plan;
        v_fx_rate := public.saas_fx_rate_v1(v_current_currency, v_target_currency, v_policy);
        IF v_fx_rate IS NULL OR v_fx_rate <= 0 THEN
          RAISE EXCEPTION 'saas_fx_currency_mismatch' USING ERRCODE = '22023';
        END IF;
        v_price := CASE WHEN v_sub.scheduled_plan_version_id IS NULL AND v_sub.custom_price IS NOT NULL
          THEN v_sub.custom_price ELSE public.saas_price_v1(v_plan, v_interval) END;
        IF v_price IS NULL THEN RAISE EXCEPTION 'saas_billing_price_missing' USING ERRCODE = '22023'; END IF;
        v_anchor := CASE WHEN v_interval = v_sub.billing_interval THEN v_sub.period_anchor ELSE v_sub.current_period_end END;
        v_end := public.saas_period_end_v1(v_anchor, v_interval, v_sub.current_period_end);
        UPDATE public.saas_subscriptions SET plan_version_id = v_plan, billing_interval = v_interval,
          custom_price = CASE WHEN v_sub.scheduled_plan_version_id IS NULL THEN custom_price END,
          status = CASE WHEN status = 'trialing' THEN 'active' ELSE status END, period_anchor = v_anchor,
          current_period_start = v_sub.current_period_end, current_period_end = v_end,
          scheduled_plan_version_id = NULL, scheduled_interval = NULL, version = version + 1
        WHERE organization_id = v_sub.organization_id;
        PERFORM public.saas_log_event_v1(v_sub.organization_id, 'subscription.renewed', v_plan,
          jsonb_build_object('interval', v_interval, 'ends_at', v_end, 'plan_changed', v_plan <> v_sub.plan_version_id));
        PERFORM public.saas_issue_invoice_v1(v_sub.organization_id, v_plan, 'subscription', v_price,
          v_sub.current_period_end, v_end, p_now);
        v_renewed := v_renewed + 1;
      END IF;
      UPDATE public.saas_billing_run_receipts
      SET status = 'succeeded', completed_at = p_now, next_attempt_at = NULL, updated_at = p_now
      WHERE id = v_receipt.id;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.saas_billing_run_receipts
      SET status = CASE WHEN v_attempt >= v_max_attempts THEN 'dead_letter' ELSE 'retry' END,
          next_attempt_at = CASE WHEN v_attempt >= v_max_attempts THEN NULL
            ELSE p_now + make_interval(mins => LEAST(60, 5 * power(2, v_attempt - 1)::integer)) END,
          last_error_code = SQLSTATE, last_error_detail = left(SQLERRM, 500), updated_at = p_now,
          completed_at = CASE WHEN v_attempt >= v_max_attempts THEN p_now ELSE NULL END
      WHERE id = v_receipt.id;
      v_failed := v_failed + 1;
      IF v_attempt >= v_max_attempts THEN v_dead_letter := v_dead_letter + 1; END IF;
    END;
  END LOOP;
  FOR v_org IN SELECT organization_id FROM public.saas_invoices
    WHERE status = 'open' AND due_at < p_now GROUP BY organization_id
  LOOP
    PERFORM public.saas_refresh_standing_v1(v_org, p_now);
  END LOOP;
  RETURN jsonb_build_object('renewed', v_renewed, 'ended', v_ended, 'failed', v_failed,
    'dead_letter', v_dead_letter);
END;
$function$;

CREATE OR REPLACE FUNCTION api.saas_save_billing_settings_v1(p_policy JSONB, p_enforced BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor TEXT := 'saas_save_billing_settings_v1:' || auth.uid();
  v_row RECORD;
  v_normalized JSONB;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  v_normalized := public.saas_normalize_billing_policy_v2(p_policy);
  IF v_normalized IS DISTINCT FROM public.resolve_settings('saas_billing_policy', 'global', NULL) THEN
    PERFORM public.upsert_settings_value_v1('saas_billing_policy', 'global', NULL, v_normalized, v_actor, 2, 'Billing settings changed');
  END IF;
  FOR v_row IN SELECT scope_type, scope_id, cached_value FROM public.settings
    WHERE category = 'saas_entitlements_policy'
      AND (cached_value->>'enforcement_mode' = 'hard_fail') IS DISTINCT FROM p_enforced
  LOOP
    PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', v_row.scope_type, v_row.scope_id,
      v_row.cached_value || jsonb_build_object('enforcement_mode', CASE WHEN p_enforced THEN 'hard_fail' ELSE 'log_only' END),
      v_actor, 1, 'Plan limit blocking changed');
  END LOOP;
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.saas_billing_run_v1(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) TO authenticated;

COMMIT;
